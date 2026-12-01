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
 */

import {
  AuthenticationError,
  CredentialsRejectedError,
  LoginThrottledError,
  TwoFactorRequiredError,
} from '../errors'
import { MAX_LOGIN_FLOOR_WAIT_MS, MS_PER_MINUTE, MS_PER_SECOND } from '../settings'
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
 * Minimum gap after a *failed* sign-in before another is attempted.
 *
 * Much shorter than the full re-authentication floor, because a transient
 * failure should not lock the plugin out for the whole interval — but long
 * enough that a retry loop cannot turn one API call into a burst of logins.
 * Deliberately below the initial-discovery backoff so startup still paces
 * itself on that instead.
 */
const FAILED_LOGIN_FLOOR_MS = 3 * MS_PER_SECOND

const TWO_FACTOR_GUIDANCE = 'Alarm.com requires two-factor verification. Copy a fresh "twoFactorAuthenticationId" '
  + 'cookie from a browser where you ticked "remember/trust this device", put it in the plugin config, then restart Homebridge.'

const PASSWORD_GUIDANCE = 'Alarm.com rejected the configured username or password. Fix them, then restart Homebridge.'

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
  #lastLoginAttempt = 0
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
   * A short remainder is simply waited out. A long one is refused: the floor
   * can be up to a day, and sleeping through it inside `getSession()` blocks
   * the poll cycle and any HomeKit arm/disarm queued behind it, with the
   * caller's in-flight guard held the whole time.
   *
   * @throws {AuthenticationError} The last sign-in failed in a way that needs a person.
   * @throws {LoginThrottledError} The remaining wait is too long to hold inline.
   */
  async #awaitLoginFloor(): Promise<void> {
    if (this.#lastLoginAttempt === 0) {
      return
    }

    const remainingMs = this.#sessionLifetimeMs - (Date.now() - this.#lastLoginAttempt)
    if (remainingMs <= 0) {
      return
    }

    // Re-raise the real diagnosis rather than reporting a throttle, so the
    // user keeps seeing why.
    if (this.#permanentFailure) {
      throw this.#permanentFailure
    }

    if (remainingMs > MAX_LOGIN_FLOOR_WAIT_MS) {
      throw new LoginThrottledError(remainingMs)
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

    // The floor applies after a successful sign-in or a permanent credential
    // rejection. Transient failures intentionally leave it alone so a boot-time
    // network blip can be retried on the discovery backoff instead.
    await this.#awaitLoginFloor()

    this.#log.debug('Signing in to Alarm.com')

    try {
      this.#session = await authenticate(this.#credentials, this.#log, this.#signal)
      this.#lastLoginAttempt = Date.now()
      this.#sessionVerifiedAt = Date.now()
      this.#keepAliveFailures = 0
      this.#permanentFailure = null
      this.#log.debug('Alarm.com session established')
      this.#onSessionEstablished?.()
      return this.#session
    } catch (error) {
      this.#session = null
      this.#sessionVerifiedAt = 0
      this.#keepAliveFailures = 0

      // Even a transient failure stamps a short floor. Without it, nothing
      // paced re-login at runtime: a retryable failure let the next caller try
      // again immediately, and since sign-in bypasses the request rate limiter
      // that meant up to six login attempts per API call. Only the circuit
      // breaker bounded it, which is thin cover for the one operation Alarm.com
      // polices hardest. Startup is unaffected — the discovery backoff paces
      // that path, and this floor is shorter than its first retry.
      this.#lastLoginAttempt = Date.now() - (this.#sessionLifetimeMs - FAILED_LOGIN_FLOOR_MS)

      if (error instanceof TwoFactorRequiredError) {
        this.#recordRejection(error, TWO_FACTOR_GUIDANCE)
      } else if (error instanceof CredentialsRejectedError) {
        this.#recordRejection(error, PASSWORD_GUIDANCE)
      } else if (error instanceof AuthenticationError) {
        // Not a refusal of the credentials, so it is tried again after the
        // full floor rather than stopping for good.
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
    this.#session = null
    this.#sessionVerifiedAt = 0
    this.#keepAliveFailures = 0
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

  #recordPermanentFailure(error: AuthenticationError): void {
    this.#lastLoginAttempt = Date.now()
    this.#permanentFailure = error
    this.#log.error(error.message)
  }

  /**
   * Refresh the session without a full login.
   *
   * A success re-stamps the freshness clock, which is the whole point: without
   * that, the next login lands on the auth interval regardless of how healthy
   * the session is, and the keep-alive spends a request every few minutes
   * without ever preventing the operation it exists to prevent.
   *
   * @returns Whether a live session is still held afterwards.
   */
  async touch(): Promise<boolean> {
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
          this.#session = null
          this.#sessionVerifiedAt = 0
          this.#keepAliveFailures = 0
        }
        return false
      }

      if (this.#session === session) {
        this.#sessionVerifiedAt = Date.now()
        this.#keepAliveFailures = 0
      }
      return true
    } catch (error) {
      // Transport errors are inconclusive once; repeated failures against the
      // same session mean the cookies are almost certainly dead.
      if (this.#session !== session) {
        return false
      }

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
        this.#session = null
        this.#sessionVerifiedAt = 0
        this.#keepAliveFailures = 0
      }
      return false
    }
  }

  /** Discard the current session so the next call re-authenticates. */
  invalidate(): void {
    this.#session = null
    this.#sessionVerifiedAt = 0
    this.#keepAliveFailures = 0
  }

  /** Whether a session is currently held. Does not trigger a login. */
  get hasSession(): boolean {
    return this.#session !== null
  }
}
