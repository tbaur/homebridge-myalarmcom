/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Owns the lifetime of the Alarm.com session.
 *
 * Everything here exists to minimise how often the plugin logs in. Signing in
 * is the single request Alarm.com polices hardest, and a lockout costs the user
 * their alarm system's app access, not merely this integration. So a session is
 * held as long as it works, refreshed with a cheap keep-alive rather than a new
 * login, and re-established no more often than a hard floor allows.
 *
 * `authIntervalMinutes` therefore means "how long a session may go unverified
 * before a fresh login", not "how long before the session is thrown away". The
 * keep-alive is what does the verifying; without it counting, the keep-alive
 * would have no effect on login frequency at all, which is the entire reason it
 * exists.
 *
 * It is not the gap between sign-ins. That is the fixed floor below, so a
 * session Alarm.com drops soon after a sign-in is replaced within minutes
 * rather than leaving the plugin unable to read or arm for up to a day.
 */

import {
  AccountLockedError,
  ApiResponseError,
  AuthenticationError,
  CredentialsRejectedError,
  ForbiddenError,
  LoginThrottledError,
  RateLimitError,
  TwoFactorRequiredError,
} from '../errors'
import {
  MAX_AUTH_INTERVAL_MIN,
  MAX_LOGIN_FLOOR_WAIT_MS,
  MIN_AUTH_INTERVAL_MIN,
  MS_PER_MINUTE,
  MS_PER_SECOND,
} from '../settings'
import type { Logger } from '../utils/logger'
import { sleep } from '../utils/retry'
import { sanitizeError } from '../utils/sanitizers'
import { authenticate, keepAlive, type Credentials, type Session } from './auth'

export interface SessionManagerOptions {
  credentials: Credentials
  /** How long a session may go unverified before a fresh login, in minutes. */
  authIntervalMinutes: number
  log: Logger
  /** Called after a successful sign-in, for diagnostics. */
  onSessionEstablished?: () => void
  /** Cancels in-flight authentication when the platform shuts down. */
  signal?: AbortSignal
}

/**
 * Consecutive keep-alive transport failures before the session is discarded.
 *
 * A single network blip is inconclusive; repeated failures mean the cookies
 * are almost certainly dead and the next caller should re-authenticate.
 */
const KEEPALIVE_FAILURE_LIMIT = 3

/**
 * Gap after the first failed sign-in, before another is attempted.
 *
 * Short, so one dropped packet does not leave HomeKit stale for long. Each
 * further failure doubles it, up to {@link MAX_FAILED_LOGIN_FLOOR_MS}, and a
 * successful sign-in resets it. A flat gap let a sign-in-only outage, such as
 * the login page timing out, post credentials every few seconds for as long
 * as it lasted, and nothing else paces sign-in: it bypasses both the rate
 * limiter and the circuit breaker.
 */
const FAILED_LOGIN_FLOOR_MS = 3 * MS_PER_SECOND

/**
 * Least gap between sign-ins after a success or a failure that needs a person.
 *
 * Not the configured `authIntervalMinutes`. Using that let one session
 * Alarm.com dropped early block every read, command and stream reconnect for
 * as long as the interval, which can be a day. The gap after a success does
 * grow toward that setting, but only while sessions keep dying before a
 * keep-alive confirms them (see {@link SessionManager}'s `#unconfirmedSessions`).
 */
const LOGIN_FLOOR_MS = MIN_AUTH_INTERVAL_MIN * MS_PER_MINUTE

/**
 * Longest gap after a sign-in that ended in neither a session nor a refusal.
 *
 * The password was sent, so each of these can count as a failed sign-in. The
 * gap starts at {@link LOGIN_FLOOR_MS} and doubles, because a flat ten minutes
 * was 120 of them a day, and Alarm.com locks accounts for far fewer.
 */
const MAX_UNCLEAR_LOGIN_GAP_MS = 6 * 60 * MS_PER_MINUTE

/** Longest the growing gap after failures gets on its own: the same floor. */
const MAX_FAILED_LOGIN_FLOOR_MS = LOGIN_FLOOR_MS

/**
 * Longest a `Retry-After` from Alarm.com is honoured on sign-in.
 *
 * Far above the growing gap on purpose. Any wait over a few seconds is refused
 * rather than slept, so a long one blocks nothing, and signing in again before
 * the server's own deadline is exactly what it asked us not to do.
 */
const MAX_REQUESTED_LOGIN_WAIT_MS = MAX_AUTH_INTERVAL_MIN * MS_PER_MINUTE

const TWO_FACTOR_GUIDANCE = 'Alarm.com requires two-factor verification. Copy a fresh "twoFactorAuthenticationId" '
  + 'cookie from a browser where you ticked "remember/trust this device", put it in the plugin config, then restart Homebridge.'

const PASSWORD_GUIDANCE = 'Alarm.com rejected the configured username or password. Fix them, then restart Homebridge.'

const LOCKED_GUIDANCE = 'Alarm.com has locked the account. Unlock it, check the configured username and password, then restart Homebridge.'

/** How {@link SessionManager.touch} reads the keep-alive's answer. */
export interface TouchOptions {
  /**
   * Read a 403 from the keep-alive as "the session is gone".
   *
   * Set by a read that was itself refused with a 403. On its own, a 403 from
   * the keep-alive says nothing about the session. When a read and the
   * keep-alive are both refused, the plugin has seen the session stay refused
   * until it was replaced, and the first request on the new one succeed.
   * Keeping it meant every read failed until the session aged past
   * `authIntervalMinutes`. While the login floor forbids a sign-in, the
   * session is kept all the same.
   */
  shouldTreatRefusalAsGone?: boolean
}

/** Whether a failed keep-alive was Alarm.com answering, rather than no answer at all. */
function isAnswerAboutSomethingElse(error: unknown): boolean {
  return error instanceof ApiResponseError
    || error instanceof RateLimitError
    || error instanceof ForbiddenError
}

/** Establishes, reuses, and refreshes the Alarm.com session. */
export class SessionManager {
  readonly #credentials: Credentials
  readonly #sessionLifetimeMs: number
  readonly #log: Logger
  readonly #onSessionEstablished: (() => void) | undefined
  readonly #signal: AbortSignal | undefined

  #session: Session | null = null
  /** When the held session was last known good: a login or a keep-alive. */
  #sessionVerifiedAt = 0
  /** Earliest time another sign-in may be attempted, in epoch ms. */
  #loginNotBefore = 0
  /** Sign-ins since the last success that ended in neither a session nor a refusal. */
  #unclearSignIns = 0
  /** Failed sign-ins since the last success, for the growing gap. */
  #failedSignIns = 0
  /** Whether a keep-alive has confirmed the current session at least once. */
  #isSessionConfirmed = false
  /** Whether any sign-in has succeeded in this process. */
  #hasSignedIn = false
  /** When the last successful sign-in happened. */
  #signedInAt = 0
  /**
   * Sessions in a row that ended before any keep-alive confirmed them.
   *
   * One early drop gets the plain floor, so the plugin recovers in minutes.
   * A run of them doubles the gap each time, up to `authIntervalMinutes`, so a
   * user who set a long interval to sign in rarely still gets that ceiling
   * when Alarm.com keeps dropping sessions. A confirmed session resets it.
   */
  #unconfirmedSessions = 0
  /**
   * Why the last sign-in failed, until one succeeds.
   *
   * Carried as the cause of a throttle, so a log line about waiting still says
   * what went wrong rather than only that the plugin is waiting.
   */
  #lastSignInError: Error | undefined = undefined
  /**
   * Alarm.com refused the password or the two-factor cookie.
   *
   * Once set, the plugin never signs in again in this process. Waiting does
   * not fix either problem, and repeated attempts against a refused sign-in are
   * what lock an Alarm.com account, which also locks the owner out of the
   * Alarm.com app. A restart re-reads the configuration and clears it.
   */
  #rejection: AuthenticationError | null = null
  /**
   * A sign-in failure that needs a human but is not a refusal of the
   * credentials, such as a sign-in that returned no anti-CSRF cookie.
   *
   * Held so the floor re-reports the real problem instead of masking it as a
   * generic throttle. Tried again once the floor has passed.
   */
  #permanentFailure: AuthenticationError | null = null
  /** In-flight login, so concurrent callers share one attempt. */
  #pendingLogin: Promise<Session> | null = null
  /** Consecutive keep-alive transport failures against the current session. */
  #keepAliveFailures = 0

  constructor(options: SessionManagerOptions) {
    this.#credentials = options.credentials
    this.#sessionLifetimeMs = options.authIntervalMinutes * MS_PER_MINUTE
    this.#log = options.log
    this.#onSessionEstablished = options.onSessionEstablished
    this.#signal = options.signal
  }

  /** Whether the current session has been verified recently enough to reuse. */
  #isFresh(): boolean {
    return Date.now() - this.#sessionVerifiedAt < this.#sessionLifetimeMs
  }

  /**
   * Return a usable session, logging in only if necessary.
   *
   * Concurrent callers during a login all await the same attempt rather than
   * each starting their own, which would be both wasteful and the exact
   * pattern that trips abuse detection.
   */
  async getSession(): Promise<Session> {
    if (this.#session && this.#isFresh()) {
      return this.#session
    }

    if (this.#pendingLogin) {
      return this.#pendingLogin
    }

    this.#pendingLogin = this.#login()

    try {
      return await this.#pendingLogin
    } finally {
      this.#pendingLogin = null
    }
  }

  /**
   * Enforce the minimum gap between logins.
   *
   * A short remainder is simply waited out. A long one is refused: sleeping
   * through minutes of it inside `getSession()` blocks the poll cycle and any
   * HomeKit arm or disarm queued behind it, with the caller's in-flight guard
   * held the whole time.
   *
   * @throws {AuthenticationError} The last sign-in failed in a way that needs a person.
   * @throws {LoginThrottledError} The remaining wait is too long to hold inline.
   */
  async #awaitLoginFloor(): Promise<void> {
    const remainingMs = this.#loginNotBefore - Date.now()
    if (remainingMs <= 0) {
      return
    }

    // Re-raise the real diagnosis rather than reporting a throttle, so the
    // user keeps seeing why.
    if (this.#permanentFailure) {
      throw this.#permanentFailure
    }

    if (remainingMs > MAX_LOGIN_FLOOR_WAIT_MS) {
      throw new LoginThrottledError(
        remainingMs,
        this.#lastSignInError ? { cause: this.#lastSignInError } : undefined,
      )
    }

    this.#log.debug(
      `deferring re-authentication for ${Math.round(remainingMs / MS_PER_SECOND)}s to stay within the login floor`,
    )
    // Held, like the rate limiter's pacing wait, because a caller is already
    // awaiting this. An unref'd timer lets a process with nothing else
    // scheduled exit mid-wait, stranding that promise unsettled — which looks
    // like a clean exit rather than a failure. Capped at five seconds by the
    // check above, so it cannot hold a process open for long.
    await sleep(remainingMs, this.#signal, { shouldHoldProcess: true })
  }

  async #login(): Promise<Session> {
    if (this.#rejection) {
      throw this.#rejection
    }

    // Every sign-in sets the earliest time for the next: the floor after a
    // success or a failure that needs a person, and a gap that grows with each
    // failure otherwise.
    await this.#awaitLoginFloor()

    this.#log.debug('Signing in to Alarm.com')

    try {
      this.#session = await authenticate(this.#credentials, this.#log, this.#signal)
      if (this.#hasSignedIn && !this.#isSessionConfirmed) {
        this.#unconfirmedSessions++
      }
      this.#hasSignedIn = true
      this.#signedInAt = Date.now()
      this.#isSessionConfirmed = false
      this.#loginNotBefore = Date.now() + this.#successfulLoginGapMs()
      this.#failedSignIns = 0
      this.#unclearSignIns = 0
      this.#lastSignInError = undefined
      this.#sessionVerifiedAt = Date.now()
      this.#keepAliveFailures = 0
      this.#permanentFailure = null
      this.#log.debug('Alarm.com session established')
      this.#onSessionEstablished?.()
      return this.#session
    } catch (error) {
      this.#dropSession()

      this.#failedSignIns++
      this.#lastSignInError = error instanceof Error ? error : undefined
      this.#loginNotBefore = Date.now() + this.#failedLoginGapMs(error)
      if (!(error instanceof AuthenticationError)) {
        // A newer, different failure: the floor must not re-raise an older
        // diagnosis that no longer applies.
        this.#permanentFailure = null
      }

      if (error instanceof TwoFactorRequiredError) {
        this.#recordRejection(error, TWO_FACTOR_GUIDANCE)
      } else if (error instanceof AccountLockedError) {
        this.#recordRejection(error, LOCKED_GUIDANCE)
      } else if (error instanceof CredentialsRejectedError) {
        this.#recordRejection(error, PASSWORD_GUIDANCE)
      } else if (error instanceof AuthenticationError) {
        // Not a refusal of the credentials, so it is tried again, ever more
        // slowly, rather than stopping for good.
        this.#recordPermanentFailure(error)
      }

      throw error
    }
  }

  /**
   * Stop signing in for good after an API request was refused for two-factor.
   *
   * With a trust cookie Alarm.com does not honour, the sign-in itself can
   * succeed while every route past `identities` answers 409 (see
   * docs/PROTOCOL.md). Signing in again with the same cookie cannot fix that,
   * and every attempt counts against the account.
   */
  stopSigningIn(error: TwoFactorRequiredError): void {
    this.#dropSession()
    this.#recordRejection(error, TWO_FACTOR_GUIDANCE)
  }

  /** Stop signing in, and say why once. */
  #recordRejection(error: AuthenticationError, guidance: string): void {
    if (this.#rejection) {
      return
    }
    this.#rejection = error
    this.#log.error(
      `${guidance} The plugin will not sign in again until then, because repeated attempts can lock the account.`,
    )
  }

  /** How long to wait after a successful sign-in before another is allowed. */
  #successfulLoginGapMs(): number {
    return Math.min(
      LOGIN_FLOOR_MS * 2 ** this.#unconfirmedSessions,
      Math.max(LOGIN_FLOOR_MS, this.#sessionLifetimeMs),
    )
  }

  /**
   * How long to wait after a failed sign-in.
   *
   * Grows with each consecutive failure. A `Retry-After` from Alarm.com wins
   * when it asks for longer.
   */
  #failedLoginGapMs(error: unknown): number {
    const backoffMs = Math.min(
      FAILED_LOGIN_FLOOR_MS * 2 ** (this.#failedSignIns - 1),
      MAX_FAILED_LOGIN_FLOOR_MS,
    )
    const requestedMs = error instanceof RateLimitError ? error.retryAfterMs ?? 0 : 0
    return Math.max(backoffMs, Math.min(requestedMs, MAX_REQUESTED_LOGIN_WAIT_MS))
  }

  #recordPermanentFailure(error: AuthenticationError): void {
    const waitMs = Math.min(LOGIN_FLOOR_MS * 2 ** this.#unclearSignIns, MAX_UNCLEAR_LOGIN_GAP_MS)
    this.#loginNotBefore = Date.now() + waitMs
    this.#unclearSignIns++
    this.#permanentFailure = error
    this.#log.error(`${error.message} Trying again in ${waitMs / MS_PER_MINUTE} minutes, or when Homebridge restarts.`)
  }

  /**
   * Refresh the session without a full login.
   *
   * A success re-stamps the freshness clock, which is the whole point: without
   * that, the next login lands on the auth interval regardless of how healthy
   * the session is, and the keep-alive spends a request every few minutes
   * without ever preventing the operation it exists to prevent.
   *
   * @param options How to read the answer. A 403 is inconclusive unless
   *   {@link TouchOptions.shouldTreatRefusalAsGone} is set.
   * @returns Whether a live session is still held afterwards.
   */
  async touch(options: TouchOptions = {}): Promise<boolean> {
    const session = this.#session
    if (!session) {
      return false
    }

    try {
      const isAlive = await keepAlive(session, this.#signal)
      if (!isAlive) {
        this.#log.debug('keep-alive reported the session is no longer valid')
        // Only clear if this is still the session we probed. A concurrent
        // invalidate()+re-login can install a newer session while keep-alive
        // was in flight; wiping that would force another policed login.
        if (this.#session === session) {
          this.#dropSession()
        }
        return false
      }

      if (this.#session === session) {
        this.#sessionVerifiedAt = Date.now()
        this.#keepAliveFailures = 0
        if (!this.#isSessionConfirmed) {
          // Healthy after all: if this session dies later, recover on the
          // plain floor rather than the longer gap set when it began.
          this.#isSessionConfirmed = true
          this.#unconfirmedSessions = 0
          this.#loginNotBefore = Math.min(this.#loginNotBefore, this.#signedInAt + LOGIN_FLOOR_MS)
        }
      }
      return true
    } catch (error) {
      // A failure against a session that has since been replaced says
      // nothing about the new one.
      if (this.#session === session) {
        this.#noteFailedKeepAlive(error, options)
      }
      return false
    }
  }

  /** Note a keep-alive that failed against the session still held. */
  #noteFailedKeepAlive(error: unknown, options: TouchOptions): void {
    // A read on this session was refused too, so the session is what
    // Alarm.com is refusing. It is kept while no sign-in could replace it:
    // without a session, every read would fail until the floor passed, even
    // if the refusal cleared on its own a minute later.
    if (options.shouldTreatRefusalAsGone && error instanceof ForbiddenError) {
      if (this.#canSignInSoon()) {
        this.#log.debug(`keep-alive refused as well (${sanitizeError(error)}): discarding the session`)
        this.#dropSession()
      } else {
        this.#log.debug(
          `keep-alive refused as well (${sanitizeError(error)}), but signing in again is not allowed yet: keeping the session`,
        )
      }
      return
    }

    // Alarm.com answered, but not about the session: a refusal, a throttle
    // or a server error. Nothing shows the cookies are dead, so this neither
    // confirms them nor counts against them; the session's own age still
    // limits how long it is used without a confirmation.
    if (isAnswerAboutSomethingElse(error)) {
      this.#log.debug(`keep-alive inconclusive: ${sanitizeError(error)}`)
      return
    }

    // A dropped connection is inconclusive once; repeated failures against
    // the same session mean the cookies are almost certainly dead.
    this.#keepAliveFailures++
    // sanitizeError, not String: it walks the cause chain, and the actionable
    // half of a wrapped NetworkError is the ECONNREFUSED underneath it.
    this.#log.debug(
      `keep-alive failed (${this.#keepAliveFailures}/${KEEPALIVE_FAILURE_LIMIT}): ${sanitizeError(error)}`,
    )

    if (this.#keepAliveFailures >= KEEPALIVE_FAILURE_LIMIT) {
      this.#log.warn(
        'Alarm.com keep-alive failed repeatedly; discarding the session so the next request re-authenticates',
      )
      this.#dropSession()
    }
  }

  /**
   * Discard the session so the next call re-authenticates.
   *
   * @param failed The session a request was refused with. When a newer one has
   *   already replaced it, nothing is discarded: that request simply set out
   *   before the re-login, and the same rule protects {@link touch}.
   */
  invalidate(failed?: Session): void {
    if (failed !== undefined && failed !== this.#session) {
      return
    }
    this.#dropSession()
  }

  /** Whether this is the session currently held. */
  isCurrent(session: Session): boolean {
    return session === this.#session
  }

  /** Whether a session is currently held. Does not trigger a login. */
  get hasSession(): boolean {
    return this.#session !== null
  }

  /** Whether a sign-in may go ahead now, or after a wait short enough to hold inline. */
  #canSignInSoon(): boolean {
    return this.#rejection === null && this.#loginNotBefore - Date.now() <= MAX_LOGIN_FLOOR_WAIT_MS
  }

  /** Forget the held session and everything known about it. */
  #dropSession(): void {
    this.#session = null
    this.#sessionVerifiedAt = 0
    this.#keepAliveFailures = 0
  }
}
