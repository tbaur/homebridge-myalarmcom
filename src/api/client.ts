/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Typed client for the Alarm.com JSON:API surface.
 *
 * Every attempt passes through pacing and then the circuit breaker. Retry wraps
 * the whole thing, so a retried attempt is re-paced and re-checked against the
 * breaker rather than bypassing them — which is what stops retry amplifying a
 * problem. Session establishment sits outside all three: it has its own floor,
 * and counting a login as request latency made the reported percentiles
 * meaningless.
 */

import {
  AlarmComError,
  ApiParseError,
  CircuitBreakerError,
  CommandNotSentError,
  createApiError,
  ForbiddenError,
  LoginThrottledError,
  parseRetryAfterMs,
  RequestPacingError,
  SessionExpiredError,
  SessionRedirectedError,
  SystemUnavailableError,
  TwoFactorRequiredError,
} from '../errors'
import {
  CSRF_HEADER_NAME,
  HOME_REFERER,
  IDENTITIES_URL,
  JSON_API_ACCEPT,
  MAX_IDS_PER_REQUEST,
  PARTITION_COMMAND_TIMEOUT_MS,
  PARTITIONS_URL,
  REQUEST_CONTENT_TYPE,
  SENSORS_URL,
  SYSTEM_URL,
  WEBSOCKET_TOKEN_URL,
} from '../settings'
import type {
  CollectionResponse,
  EventStreamToken,
  EventStreamTokenRequest,
  PartitionAction,
  PartitionAttributes,
  Resource,
  SensorAttributes,
} from '../types/alarm'
import type { Logger } from '../utils/logger'
import { withRetry } from '../utils/retry'
import { sanitizeError, sanitizeUrl } from '../utils/sanitizers'
import type { Session } from './auth'
import { CircuitBreaker, CircuitState } from './circuit-breaker'
import { httpRequest } from './http'
import { RateLimiter } from './rate-limiter'
import type { SessionManager } from './session-manager'

/** One timed API call outcome for diagnostics. */
export interface ApiRequestMetric {
  durationMs: number
  isOk: boolean
  /** False when the call never reached the network (breaker open, rate limited). */
  wasNetworked: boolean
}

/**
 * Modifiers that may accompany an arming command.
 *
 * Only the two HomeKit can actually express. `noEntryDelay` and `silentArming`
 * were also declared here and read into the request body, but nothing could ever
 * set them — HomeKit has no vocabulary for either, so the plugin would have been
 * choosing them on the user's behalf. They are still sent as `false`, because
 * that is what the observed protocol expects, but they are no longer pretended
 * to be options.
 */
export interface PartitionCommandOptions {
  nightArming?: boolean
  forceBypass?: boolean
}

/** Device identifiers discovered from a system. */
export interface SystemDevices {
  partitionIds: string[]
  sensorIds: string[]
}

/** Health of the resilience layers, as reported by {@link AlarmComClient.getStatus}. */
export interface ClientStatus {
  circuitBreaker: { state: CircuitState }
  rateLimiter: { remaining: number }
  hasSession: boolean
}

export interface AlarmComClientOptions {
  sessionManager: SessionManager
  log: Logger
  circuitBreaker?: CircuitBreaker
  rateLimiter?: RateLimiter
  /** Called after every request attempt, for diagnostics. */
  metrics?: (sample: ApiRequestMetric) => void
  /** Called when the circuit breaker opens. */
  onCircuitOpen?: () => void
  /** Called when pacing refuses a request because the wait would be too long. */
  onThrottle?: () => void
  /** Called when a transient failure is about to be retried. */
  onRetry?: () => void
  /** Cancels in-flight requests and pending waits when the platform shuts down. */
  signal?: AbortSignal
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  /** Correlation tag, so every line about one request can be tied together. */
  tag?: string
  /**
   * Ceiling for each attempt's HTTP exchange, overriding
   * {@link DEFAULT_REQUEST_TIMEOUT_MS}. A sign-in or pacing wait before the
   * exchange is not included.
   *
   * Arming commands set a longer one, because Alarm.com holds them open until
   * the panel answers. A WebSocket refresh sets a shorter one, because it has
   * to finish before its token runs out.
   */
  timeoutMs?: number
  /**
   * Attempts in all, overriding `MAX_API_RETRY_ATTEMPTS`.
   *
   * Set by a caller that retries on its own schedule and has a deadline of
   * its own, where generic retries would only use up the time it has.
   */
  maxAttempts?: number
  /**
   * Cancels this call specifically, in addition to shutdown.
   *
   * Used by the poll cycle, whose own deadline has to be able to stop the work
   * it started rather than merely stop waiting for it.
   */
  signal?: AbortSignal
  /** Called just before the request goes out, after sign-in and pacing. */
  onSend?: () => void
}

/**
 * Assemble transport options, omitting anything the transport defaults itself.
 *
 * Extracted from the caller rather than inlined: these are all "leave the key
 * out when it is absent" cases, and spreading them at the call site charged the
 * request method for branches that carry no logic.
 */
function toTransportOptions(
  headers: Record<string, string>,
  options: RequestOptions,
  fallbackSignal: AbortSignal | undefined,
): Parameters<typeof httpRequest>[1] {
  const { method = 'GET', body, signal = fallbackSignal, timeoutMs } = options

  return {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

/** Width of a correlation tag: short enough to scan, wide enough not to collide. */
const REQUEST_TAG_HEX_DIGITS = 6

/**
 * A short tag identifying one logical request.
 *
 * Alarm.com is polled every interval and each poll is several requests, so a
 * log can hold thousands of near-identical lines a day. Without a tag there is
 * no way to tell which retry, which session recovery, and which failure belong
 * to the same request. Six hex characters is plenty to disambiguate within one
 * log; it is not an identifier anything depends on.
 */
function nextRequestTag(): string {
  const value = Math.floor(Math.random() * 16 ** REQUEST_TAG_HEX_DIGITS)
  return value.toString(16).padStart(REQUEST_TAG_HEX_DIGITS, '0')
}

/** Split a list into chunks no larger than the API will accept. */
function chunkIds(ids: readonly string[], size = MAX_IDS_PER_REQUEST): string[][] {
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += size) {
    chunks.push(ids.slice(index, index + size))
  }
  return chunks
}

/** Build a batched collection URL with `ids[]` parameters. */
function buildBatchUrl(baseUrl: string, ids: readonly string[]): string {
  const params = ids.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&')
  return `${baseUrl}?${params}`
}

/** Whether a JSON:API linkage carries a usable resource id. */
function isUsableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Whether a parsed value is an object, not null, an array or a primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value has what every reader of a resource relies on: an id and attributes. */
function isResource<T>(value: unknown): value is Resource<T> {
  return isRecord(value) && isUsableId(value.id) && isRecord(value.attributes)
}

/**
 * The resources in a collection answer.
 *
 * A body of `null`, or a `data` that is not a list, used to throw a TypeError.
 * That is not an Alarm.com error, so startup treated it as a defect in the
 * plugin and stopped for good. An entry without an id or attributes is left
 * out, so it counts as a device Alarm.com did not describe.
 */
function readCollection<T>(response: unknown, url: string): Resource<T>[] {
  if (!isRecord(response)) {
    throw new ApiParseError(`Alarm.com sent an empty or unreadable answer for ${sanitizeUrl(url)}`)
  }
  const data = response.data
  if (data === undefined || data === null) {
    return []
  }
  if (!Array.isArray(data)) {
    throw new ApiParseError(`Alarm.com sent device details in a form this plugin cannot read for ${sanitizeUrl(url)}`)
  }
  return data.filter((entry): entry is Resource<T> => isResource<T>(entry))
}

/**
 * Where a redirect pointed, without its query string, which can carry a
 * return address or other request detail. The host is named only when it is
 * not the one the request went to.
 */
function redirectTarget(location: string | null, requestUrl: string): string {
  if (location === null || location === '') {
    return 'nowhere named'
  }
  try {
    const target = new URL(location, requestUrl)
    const origin = target.origin === new URL(requestUrl).origin ? '' : target.origin
    return `${origin}${target.pathname}`
  } catch {
    return 'an unreadable location'
  }
}

/**
 * The ways a lapsed session announces itself. Safe to replay a *read* on.
 *
 * A redirect and a 403 only may mean that. The keep-alive decides, in
 * {@link AlarmComClient} `#hasSessionEnded`.
 */
function isLapsedSession(error: unknown): boolean {
  return error instanceof SessionExpiredError
    || error instanceof SessionRedirectedError
    || error instanceof ApiParseError
    || error instanceof ForbiddenError
}

/**
 * The only failure a non-idempotent write may be replayed on.
 *
 * A 401 means the request was rejected outright, so a replay sends the command
 * for the first time. Nothing else qualifies, a redirect included: it does not
 * say the command was refused before it was acted on.
 */
function isRejectedOutright(error: unknown): boolean {
  return error instanceof SessionExpiredError
}

/**
 * The ids in a system's list of partitions or sensors, or null if the list
 * cannot be read whole.
 *
 * A list that is missing, is neither a list nor a single linkage, or holds an
 * entry without a usable id is a partial answer. Reading it as fewer devices removed the ones left out
 * from HomeKit, with every room, name and automation bound to them, and a
 * `null` entry threw a TypeError that stopped startup for good. Ids are checked
 * rather than trusted: an id of `undefined` once became the query parameter
 * `ids[]=undefined` and a handler keyed on the string `"undefined"`.
 */
function readRelationshipIds(system: unknown, name: string): string[] | null {
  const relationships = isRecord(system) ? system.relationships : undefined
  const relationship = isRecord(relationships) ? relationships[name] : undefined
  const data = isRecord(relationship) ? relationship.data : undefined
  // A single linkage in place of a list is accepted; JSON:API allows it.
  const entries: unknown[] | null = Array.isArray(data) ? data : isRecord(data) ? [data] : null
  if (entries === null) {
    return null
  }

  const ids = entries.map((entry) => (isRecord(entry) ? entry.id : undefined))
  return ids.every(isUsableId) ? ids : null
}

/** Reads and commands Alarm.com devices. */
export class AlarmComClient {
  readonly #sessionManager: SessionManager
  readonly #log: Logger
  readonly #breaker: CircuitBreaker
  readonly #limiter: RateLimiter
  readonly #metrics: ((sample: ApiRequestMetric) => void) | undefined
  readonly #onThrottle: (() => void) | undefined
  readonly #onRetry: (() => void) | undefined
  readonly #signal: AbortSignal | undefined
  /** Whether the current outage has already been announced. */
  #hasReportedCircuitOpen = false
  /**
   * Errors that came from signing in rather than from the request.
   *
   * The session manager paces sign-in with its own growing gap, so the
   * generic retry must not try again on top of it. Doing so turned every
   * failed request into three sign-in attempts.
   */
  readonly #signInFailures = new WeakSet<object>()
  /**
   * The session each failed request was sent with.
   *
   * Recovery discards only that session. A request that set out before a
   * re-login can fail on the old session after the new one is in place, and
   * discarding the new one forced another sign-in inside the login floor,
   * which refused it: every read, command and stream reconnect then failed
   * until the floor passed.
   */
  readonly #sessionOf = new WeakMap<object, Session>()

  constructor(options: AlarmComClientOptions) {
    this.#sessionManager = options.sessionManager
    this.#log = options.log
    this.#metrics = options.metrics
    this.#onThrottle = options.onThrottle
    this.#onRetry = options.onRetry
    this.#signal = options.signal
    this.#breaker = options.circuitBreaker ?? new CircuitBreaker()
    this.#breaker.attachOnStateChange((from, to) => {
      // Once per outage, not once per probe cycle. The breaker re-opens after
      // every failed half-open probe, so counting each as a trip reported 1,440
      // of them for a single day-long outage.
      const isNewOutage = to === CircuitState.OPEN && !this.#hasReportedCircuitOpen
      this.#logCircuitTransition(from, to)
      if (isNewOutage) {
        options.onCircuitOpen?.()
      }
    })
    this.#limiter = options.rateLimiter ?? new RateLimiter()
  }

  /**
   * Surface circuit-breaker transitions, saying what they mean first.
   *
   * Only the edges into and out of "unavailable" are loud. During an outage the
   * breaker necessarily flaps OPEN -> HALF_OPEN -> OPEN once per poll cycle as
   * the cooldown elapses and the probe fails, which at the default interval was
   * 2,880 lines a day — arriving at warn level, in the log an operator is
   * scrolling to understand the outage, burying the one line that explains it.
   */
  #logCircuitTransition(from: CircuitState, to: CircuitState): void {
    // Each line is written out whole so the docs test can find the text people search for.
    if (to === CircuitState.OPEN && !this.#hasReportedCircuitOpen) {
      this.#hasReportedCircuitOpen = true
      this.#log.warn(`Alarm.com requests failing (Circuit Breaker ${from} -> ${to})`)
      return
    }

    if (to === CircuitState.CLOSED && this.#hasReportedCircuitOpen) {
      this.#hasReportedCircuitOpen = false
      this.#log.info(`Alarm.com requests successful (Circuit Breaker ${from} -> ${to})`)
      return
    }

    this.#log.debug(`Circuit Breaker ${from} -> ${to}`)
  }

  /**
   * Issue one authenticated request and parse the JSON:API response.
   *
   * Takes the session rather than resolving it, so establishing one — which can
   * wait on the login floor, and is two requests of its own — is neither timed
   * as request latency nor charged against the pacing budget for this call.
   */
  async #send<T>(session: Session, url: string, options: RequestOptions = {}): Promise<T> {
    const { method = 'GET', body, tag = nextRequestTag() } = options

    const headers: Record<string, string> = {
      Accept: JSON_API_ACCEPT,
      Cookie: session.cookieHeader,
      [CSRF_HEADER_NAME]: session.ajaxKey,
      Referer: HOME_REFERER,
    }

    if (body !== undefined) {
      headers['Content-Type'] = REQUEST_CONTENT_TYPE
    }

    options.onSend?.()
    const startedAt = Date.now()
    const response = await httpRequest(url, toTransportOptions(headers, options, this.#signal))
    const durationMs = Date.now() - startedAt

    if (response.status >= 300 && response.status < 400) {
      throw new SessionRedirectedError(
        `Alarm.com redirected ${sanitizeUrl(url)} to ${redirectTarget(response.headers.get('location'), url)} `
          + `[${tag}, ${durationMs}ms]`,
      )
    }

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
      throw createApiError(
        response.status,
        `Alarm.com returned ${response.status} for ${sanitizeUrl(url)} [${tag}, ${durationMs}ms]`,
        {
          body: response.text,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
      )
    }

    this.#log.debug(`${method} ${sanitizeUrl(url)} -> ${response.status} [${tag}, ${durationMs}ms]`)

    try {
      return JSON.parse(response.text) as T
    } catch (error) {
      // Alarm.com serves an HTML login page rather than a JSON error when a
      // session lapses, so an unparseable body usually means "sign in again".
      throw new ApiParseError(
        `Alarm.com returned a non-JSON response for ${sanitizeUrl(url)} [${tag}]; the session may have expired`,
        error instanceof Error ? { cause: error } : undefined,
      )
    }
  }

  /**
   * One guarded attempt: timed, paced, and behind the circuit breaker.
   *
   * The session is resolved first and outside all three, so a login's own two
   * requests and any login-floor wait are not attributed to this call.
   */
  #guardedAttempt<T>(url: string, options: RequestOptions): () => Promise<T> {
    const signal = options.signal ?? this.#signal

    return async () => {
      let session: Session
      try {
        session = await this.#sessionManager.getSession()
      } catch (error) {
        if (typeof error === 'object' && error !== null) {
          this.#signInFailures.add(error)
        }
        throw error
      }

      try {
        return await this.#timedAttempt(() =>
          this.#limiter.execute(
            () => this.#breaker.execute(() => this.#send<T>(session, url, options)),
            signal,
          ))
      } catch (error) {
        if (typeof error === 'object' && error !== null) {
          this.#sessionOf.set(error, session)
        }
        // Signed in, but the API refuses the trust cookie. Signing in again
        // would get the same answer, so the session manager stops for good.
        if (error instanceof TwoFactorRequiredError) {
          this.#sessionManager.stopSigningIn(error)
        }
        throw error
      }
    }
  }

  /**
   * Run an attempt, recovering from a lapsed session exactly once.
   *
   * Beyond one recovery it propagates, because repeatedly re-authenticating
   * against a service that keeps rejecting us is how accounts get locked.
   *
   * A lapsed session announces itself four ways: a 401, a redirect, an HTTP
   * 200 carrying the HTML login page, which fails to parse, and a 403 that the
   * keep-alive also gets. Treating only the 401 as expiry meant the others kept
   * reusing dead cookies until the auth interval elapsed, turning a
   * one-request recovery into minutes of failing polls. A redirect and a 403
   * are checked with the keep-alive first, because Alarm.com also sends both
   * for reasons that have nothing to do with the session.
   *
   * @param isReplayable Which failures may be retried. A read may replay on
   *   any of them. A *write* may only replay on the 401: an `ApiParseError` is
   *   thrown after `response.ok`, so it means the panel very likely accepted the
   *   command and Alarm.com answered with an interstitial — replaying it sends a
   *   second arm.
   */
  async #withSessionRecovery<T>(
    attempt: () => Promise<T>,
    context: string,
    isReplayable: (error: unknown) => boolean = isLapsedSession,
  ): Promise<T> {
    try {
      return await attempt()
    } catch (error) {
      // A sign-in that failed is paced by the session manager, not recovered
      // here: replaying it meant a second sign-in inside the same request.
      const isSignInFailure = typeof error === 'object' && error !== null && this.#signInFailures.has(error)
      if (isReplayable(error) && !isSignInFailure) {
        if (!(await this.#hasSessionEnded(error))) {
          throw error
        }
        this.#log.debug(
          `session rejected ${context} (${sanitizeError(error)}): re-authenticating once before giving up`,
        )
        this.#sessionManager.invalidate(
          typeof error === 'object' && error !== null ? this.#sessionOf.get(error) : undefined,
        )
        return attempt()
      }
      throw error
    }
  }

  /**
   * Whether a failure is worth another generic attempt.
   *
   * Narrower than {@link AlarmComError.isRetryable}, which answers "may this
   * clear on its own?". Four exclusions, each for its own reason:
   *
   * - Session lapses have their own one-shot recovery above, and must not also
   *   be retried three times.
   * - An open circuit must fail fast rather than burn paced attempts against a
   *   service already known to be unavailable.
   * - A login throttle carries a wait of minutes, or as long as Alarm.com
   *   asked. Retrying sleeps it inline, which is exactly what the session manager's
   *   inline-wait cap exists to prevent; the next poll is the right place to
   *   try again.
   * - A failed sign-in is paced by the session manager's own backoff.
   */
  #isWorthRetrying(error: unknown): boolean {
    if (
      isLapsedSession(error)
      || error instanceof CircuitBreakerError
      || error instanceof LoginThrottledError
      || (typeof error === 'object' && error !== null && this.#signInFailures.has(error))
    ) {
      return false
    }
    return error instanceof AlarmComError && error.isRetryable
  }

  /**
   * Whether a failure that may mean a lapsed session really does.
   *
   * A 401 and the HTML login page say so on their own. A redirect is how
   * Alarm.com sends a client whose session has ended to its sign-in page, but
   * a maintenance page or a moved endpoint redirects too. Alarm.com has also
   * refused a session with a 403 on every read until the plugin signed in
   * again, and it hands out 403s that clear on their own. Signing in is the
   * request Alarm.com polices, and the keep-alive is not, so for those two the
   * keep-alive decides. After a 403, a 403 from the keep-alive counts as the
   * session being gone. Only a session the keep-alive found gone is replaced;
   * a live or unconfirmed one is kept, and the read fails as it would have.
   */
  async #hasSessionEnded(error: unknown): Promise<boolean> {
    const isRefusal = error instanceof ForbiddenError
    if (!isRefusal && !(error instanceof SessionRedirectedError)) {
      return true
    }
    // Another request already replaced the session this one was sent with,
    // so the read is repeated on the new one. Probing would test the new
    // session, vouch for it, and fail this read for no reason.
    const failed = typeof error === 'object' && error !== null ? this.#sessionOf.get(error) : undefined
    if (failed !== undefined && !this.#sessionManager.isCurrent(failed)) {
      return true
    }
    const isAlive = await this.#sessionManager.touch({ shouldTreatRefusalAsGone: isRefusal })
    return !isAlive && !this.#sessionManager.hasSession
  }

  /** Send a request under pacing, the circuit breaker, and retry. */
  async #request<T>(url: string, options: RequestOptions = {}): Promise<T> {
    const tag = options.tag ?? nextRequestTag()
    const signal = options.signal ?? this.#signal
    const attempt = this.#guardedAttempt<T>(url, { ...options, tag })

    return withRetry(
      () => this.#withSessionRecovery(attempt, `[${tag}]`),
      {
        isRetryable: (error) => this.#isWorthRetrying(error),
        onRetry: (attemptNumber, delayMs, error) => {
          this.#onRetry?.()
          this.#log.debug(
            `retrying ${sanitizeUrl(url)} [${tag}] (attempt ${attemptNumber}) in ${delayMs}ms after ${sanitizeError(error)}`,
          )
        },
        ...(signal ? { signal } : {}),
        ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
      },
    )
  }

  /**
   * Time one attempt and feed the outcome to diagnostics.
   *
   * Pre-flight rejections (open breaker, pacing refusal) are recorded as
   * non-networked so they do not skew latency percentiles.
   */
  async #timedAttempt<T>(operation: () => Promise<T>): Promise<T> {
    const started = Date.now()
    try {
      const result = await operation()
      this.#metrics?.({ durationMs: Date.now() - started, isOk: true, wasNetworked: true })
      return result
    } catch (error) {
      const isThrottle = error instanceof RequestPacingError
      const isBreaker = error instanceof CircuitBreakerError

      if (isThrottle) {
        this.#onThrottle?.()
      }

      this.#metrics?.({
        durationMs: Date.now() - started,
        isOk: false,
        wasNetworked: !isThrottle && !isBreaker,
      })
      throw error
    }
  }

  /** Resolve the system this account has selected. */
  async getSystemId(signal?: AbortSignal): Promise<string> {
    const response = await this.#request<CollectionResponse<unknown> | null>(
      IDENTITIES_URL,
      signal ? { signal } : {},
    )
    const identity = Array.isArray(response?.data) ? response.data[0] : undefined
    const selected = identity?.relationships?.selectedSystem?.data

    if (!selected || Array.isArray(selected) || !isUsableId(selected.id)) {
      // Distinct from ConfigurationError, which means the *user's* config is
      // wrong and only they can fix it. This is Alarm.com not reporting a
      // system, which is usually an account setup problem but is also what a
      // partial response looks like — so it is retried on a backoff instead of
      // permanently ending startup.
      throw new SystemUnavailableError(
        'Alarm.com did not report a selected system for this account',
      )
    }

    return selected.id
  }

  /** List the partition and sensor IDs belonging to a system. */
  async getSystemDevices(systemId: string, signal?: AbortSignal): Promise<SystemDevices> {
    const url = `${SYSTEM_URL}${encodeURIComponent(systemId)}`
    const response = await this.#request<unknown>(url, signal ? { signal } : {})

    // A system without a whole partition and sensor list is a partial answer,
    // not a system with no devices. Read as "no devices", it unregistered every
    // accessory, and with them every room, name and automation. An empty list
    // arrives as `data: []`, so a missing list is never the same thing.
    const system = isRecord(response) ? response.data : undefined
    const partitionIds = readRelationshipIds(system, 'partitions')
    const sensorIds = readRelationshipIds(system, 'sensors')
    if (partitionIds === null || sensorIds === null) {
      throw new SystemUnavailableError('Alarm.com returned the system without its whole device list')
    }

    return { partitionIds, sensorIds }
  }

  /**
   * Fetch a collection in batches the API will accept.
   *
   * @param onSend Called with a batch's ids each time its request goes out, a retry included.
   */
  async #getBatched<T>(
    baseUrl: string,
    ids: readonly string[],
    signal?: AbortSignal,
    onSend?: (ids: readonly string[]) => void,
  ): Promise<Resource<T>[]> {
    if (ids.length === 0) {
      return []
    }

    const results: Resource<T>[] = []

    // Sequential, not parallel: concurrent bursts are what the pacing exists to
    // prevent, and discovery is not latency-sensitive.
    for (const chunk of chunkIds(ids)) {
      const url = buildBatchUrl(baseUrl, chunk)
      const response = await this.#request<unknown>(url, {
        ...(signal ? { signal } : {}),
        ...(onSend ? { onSend: () => onSend(chunk) } : {}),
      })
      results.push(...readCollection<T>(response, url))
    }

    return results
  }

  /** Read the current state of the given sensors. */
  async getSensors(
    ids: readonly string[],
    signal?: AbortSignal,
    onSend?: (ids: readonly string[]) => void,
  ): Promise<Resource<SensorAttributes>[]> {
    return this.#getBatched<SensorAttributes>(SENSORS_URL, ids, signal, onSend)
  }

  /** Read the current state of the given partitions. */
  async getPartitions(
    ids: readonly string[],
    signal?: AbortSignal,
    onSend?: (ids: readonly string[]) => void,
  ): Promise<Resource<PartitionAttributes>[]> {
    return this.#getBatched<PartitionAttributes>(PARTITIONS_URL, ids, signal, onSend)
  }

  /**
   * Send an arming command to a partition.
   *
   * "Modifier" splits two ways here, so be exact. `noEntryDelay` and
   * `silentArming` are always sent as `false` on an arm, because the endpoint
   * expects the keys; only `nightArming` and `forceBypass` are omitted when
   * unset. A disarm carries none of them.
   *
   * `forceBypass: true` was measured as accepted on a panel that advertises
   * BYPASS_SENSORS but not FORCE_ARM, so an unadvertised modifier does not
   * necessarily break the command; whether to send it is the caller's decision.
   *
   * Not wrapped in {@link withRetry}: arming is not idempotent from the user's
   * point of view — a duplicate command can produce a second exit-delay
   * countdown. A lapsed session is still recovered once (invalidate + one
   * retry), matching read paths, so dead cookies do not fail a user command
   * that the next poll would have survived.
   */
  async commandPartition(
    partitionId: string,
    action: PartitionAction,
    options: PartitionCommandOptions = {},
  ): Promise<Resource<PartitionAttributes> | undefined> {
    const url = `${PARTITIONS_URL}/${encodeURIComponent(partitionId)}/${action}`
    const isDisarm = action === 'disarm'

    const body: Record<string, boolean> = { statePollOnly: false }

    if (!isDisarm) {
      // Always present and always false: the arming endpoint expects both keys,
      // and neither corresponds to anything a HomeKit client can ask for.
      body.noEntryDelay = false
      body.silentArming = false
      if (options.nightArming) {
        body.nightArming = true
      }
      if (options.forceBypass) {
        body.forceBypass = true
      }
    }

    const tag = nextRequestTag()
    this.#log.debug(`Sending "${action}" to partition ${partitionId} [${tag}]`)

    // Whether the last attempt got as far as sending. A failure before that
    // (sign-in, pacing, an open breaker) cannot have reached the panel, and
    // the caller tells the user so instead of "check whether it happened".
    let isSent = false
    const attempt = this.#guardedAttempt<unknown>(url, {
      method: 'POST',
      body,
      tag,
      timeoutMs: PARTITION_COMMAND_TIMEOUT_MS,
      onSend: () => {
        isSent = true
      },
    })

    try {
      const response = await this.#withSessionRecovery(
        () => {
          isSent = false
          return attempt()
        },
        `during command [${tag}]`,
        isRejectedOutright,
      )
      // A 200 that is not a document, or one that lists errors, cannot say
      // whether the panel acted. It is reported as unknown, like a reply that
      // is not JSON at all.
      if (!isRecord(response) || (Array.isArray(response.errors) && response.errors.length > 0)) {
        throw new ApiParseError(`Alarm.com accepted the command [${tag}], but its reply could not be read`)
      }
      return isResource<PartitionAttributes>(response.data) ? response.data : undefined
    } catch (error) {
      throw isSent ? error : new CommandNotSentError(error)
    }
  }

  /**
   * Obtain a short-lived token for the push event stream.
   *
   * This endpoint answers with a flat object rather than a JSON:API document,
   * unlike every other route on this surface.
   */
  async getEventStreamToken(request: EventStreamTokenRequest = {}): Promise<EventStreamToken> {
    const response = await this.#request<unknown>(WEBSOCKET_TOKEN_URL, request)
    const token = isRecord(response) ? response.value : undefined

    if (typeof token !== 'string' || token === '') {
      throw new ApiParseError('Alarm.com did not return an event stream token')
    }

    // The endpoint is nested under metaData, not alongside the token.
    const metaData = isRecord(response) ? response.metaData : undefined
    const endpoint = isRecord(metaData) && typeof metaData.endpoint === 'string' ? metaData.endpoint : undefined

    return endpoint
      ? { token, endpoint }
      : { token }
  }

  /** Diagnostics for the resilience layers. */
  getStatus(): ClientStatus {
    return {
      circuitBreaker: { state: this.#breaker.getStatus().state },
      rateLimiter: { remaining: this.#limiter.getStatus().remaining },
      hasSession: this.#sessionManager.hasSession,
    }
  }
}
