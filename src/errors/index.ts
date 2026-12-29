/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Structured error hierarchy for predictable error handling.
 */

import { MS_PER_SECOND } from '../settings'

/**
 * Every machine-readable error code the plugin can produce.
 *
 * A closed union rather than `string` so a comparison against a code that no
 * longer exists is a compile error instead of a branch that silently stops
 * matching.
 */
export type ErrorCode =
  | 'CONFIG_ERROR'
  | 'AUTH_ERROR'
  | 'TWO_FACTOR_REQUIRED'
  | 'LOGIN_FORM_ERROR'
  | 'LOGIN_THROTTLED'
  | 'SESSION_EXPIRED'
  | 'FORBIDDEN_ERROR'
  | 'READ_ONLY_PARTITION'
  | 'SYSTEM_UNAVAILABLE'
  | 'NETWORK_ERROR'
  | 'TIMEOUT_ERROR'
  | 'RATE_LIMIT_ERROR'
  | 'REQUEST_PACING'
  | 'API_RESPONSE_ERROR'
  | 'API_PARSE_ERROR'
  | 'CIRCUIT_OPEN'
  | 'OPERATION_ABORTED'
  | 'COMMAND_NOT_SENT'
  | 'CONNECTION_NO_ANSWER'
  | 'SESSION_REDIRECTED'

/**
 * Base class for all plugin errors.
 *
 * Carries a stable machine-readable `code` and an `isRetryable` hint so callers
 * can make retry decisions without string-matching messages — which matters
 * here because Alarm.com's own error text is inconsistent and unversioned.
 *
 * `isRetryable` means "this may clear on its own, so a later attempt is
 * worthwhile". It does *not* mean "safe for {@link withRetry} to hammer": some
 * retryable failures have a dedicated recovery path instead, and the client
 * excludes those explicitly rather than reinterpreting this flag.
 */
export abstract class AlarmComError extends Error {
  abstract readonly code: ErrorCode
  abstract readonly isRetryable: boolean

  constructor(message: string, options?: { cause?: Error }) {
    super(message, options)
    this.name = this.constructor.name
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor)
    }
  }
}

/** Configuration is missing or invalid; not recoverable without user action. */
export class ConfigurationError extends AlarmComError {
  readonly code = 'CONFIG_ERROR'
  readonly isRetryable = false
}

/**
 * Sign-in failed in a way that needs a person to look.
 *
 * The refusals, {@link CredentialsRejectedError} and
 * {@link TwoFactorRequiredError}, stop sign-in for good. Used directly, as for a
 * sign-in that returned no anti-CSRF cookie, it is tried again after the floor.
 */
export class AuthenticationError extends AlarmComError {
  readonly code: ErrorCode = 'AUTH_ERROR'
  readonly isRetryable = false

  constructor(message = 'Authentication failed', options?: { cause?: Error }) {
    super(message, options)
  }
}

/**
 * Alarm.com refused the username or password.
 *
 * Kept apart from {@link AuthenticationError} because the session manager
 * stops signing in for good on this one, and must not on a sign-in that failed
 * for some other reason.
 */
export class CredentialsRejectedError extends AuthenticationError {}

/** Alarm.com has locked the account, so the username and password may be right. */
export class AccountLockedError extends CredentialsRejectedError {
  constructor(message = 'Alarm.com has locked the account after too many failed sign-ins') {
    super(message)
  }
}

/**
 * Alarm.com demanded two-factor verification for this session.
 *
 * Surfaces as `409` with a `TwoFactorAuthenticationRequired` body. The user's
 * `twoFactorAuthenticationId` cookie is missing, expired, or was issued to a
 * different account. Never retried: repeated login attempts against a 2FA
 * challenge are exactly what gets an Alarm.com account locked.
 */
export class TwoFactorRequiredError extends AuthenticationError {
  override readonly code: ErrorCode = 'TWO_FACTOR_REQUIRED'

  constructor(
    message = 'Alarm.com requires two-factor verification; the configured twoFactorAuthenticationId cookie is missing or no longer valid',
    options?: { cause?: Error },
  ) {
    super(message, options)
  }
}

/**
 * The login page did not yield the hidden WebForms fields needed to post.
 *
 * Alarm.com has no API contract, so a redesign of its login page breaks
 * authentication here first. Distinguished from a credential rejection because
 * the remedy is a plugin update, not a password change.
 */
export class LoginFormError extends AlarmComError {
  readonly code = 'LOGIN_FORM_ERROR'
  readonly isRetryable = false

  constructor(
    message = 'Could not parse the Alarm.com login form; the site layout may have changed',
    options?: { cause?: Error },
  ) {
    super(message, options)
  }
}

/**
 * The session cookies are no longer accepted and a fresh login is needed.
 *
 * Retryable, but only through the session manager, which enforces the
 * re-authentication floor rather than logging in on demand.
 */
export class SessionExpiredError extends AlarmComError {
  readonly code = 'SESSION_EXPIRED'
  readonly isRetryable = true
}

/**
 * An API request was answered with a redirect.
 *
 * That is how Alarm.com sends a client whose session has ended to its sign-in
 * page, and the session keep-alive already reads it that way. On a read, the
 * keep-alive is asked; if it finds the session gone, the plugin signs in again
 * and repeats the read, as on a 401. A command is not repeated: where the
 * redirect pointed is not known, so it is not proof that the command was not
 * carried out.
 */
export class SessionRedirectedError extends AlarmComError {
  readonly code = 'SESSION_REDIRECTED'
  readonly isRetryable = true
}

/**
 * A sign-in was needed but the session manager is not allowing one yet.
 *
 * Signing in is the request Alarm.com polices hardest, so the session manager
 * spaces sign-ins: a fixed floor after a success, a gap that grows
 * after each failure, or as long as Alarm.com asked. Waiting that out inline
 * would block the poll cycle, and any HomeKit arm or disarm behind it, so the
 * caller is told when to come back instead. When the last sign-in failed, that
 * failure is the cause, so the log still says what went wrong.
 */
export class LoginThrottledError extends AlarmComError {
  readonly code = 'LOGIN_THROTTLED'
  readonly isRetryable = true
  /** Milliseconds remaining before a login would be permitted. */
  readonly retryAfterMs: number

  constructor(retryAfterMs: number, options?: { cause?: Error }) {
    super(
      `Re-authentication is deferred for another ${Math.round(retryAfterMs / MS_PER_SECOND)}s to stay within the Alarm.com login floor`,
      options,
    )
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Client-side pacing refused the request: the required wait was too long.
 *
 * Self-inflicted and self-healing, so it is neither a network failure nor an
 * Alarm.com error. It has its own type because the client has to tell it apart
 * from a real failure to keep latency percentiles and throttle counts honest,
 * and matching on the message text is exactly what this hierarchy exists to
 * avoid.
 */
export class RequestPacingError extends AlarmComError {
  readonly code = 'REQUEST_PACING'
  readonly isRetryable = false
  constructor(requiredWaitMs: number, maxWaitMs: number, options?: { cause?: Error }) {
    super(
      `Request pacing would require waiting ${requiredWaitMs}ms, exceeding the ${maxWaitMs}ms limit`,
      options,
    )
  }
}

/** A wait or in-flight operation was cancelled, normally because of shutdown. */
export class OperationAbortedError extends AlarmComError {
  readonly code = 'OPERATION_ABORTED'
  readonly isRetryable = false

  constructor(message = 'Operation aborted', options?: { cause?: Error }) {
    super(message, options)
  }
}

/**
 * An arming command failed before it was sent, so the panel cannot have acted.
 *
 * Signing in, pacing, an open circuit breaker or a cancellation stopped it
 * first. Kept apart from a failure after sending, where the panel may well
 * have acted and the user must check before trying again. The cause says why.
 */
export class CommandNotSentError extends AlarmComError {
  readonly code = 'COMMAND_NOT_SENT'
  readonly isRetryable = false

  constructor(cause: unknown) {
    super('The command was not sent', cause instanceof Error ? { cause } : undefined)
  }
}

/**
 * Not permitted (403).
 *
 * Usually not about the session, so it is not retried. A read refused this
 * way asks the keep-alive, and signs in again once if the keep-alive is
 * refused as well: Alarm.com has refused a whole session like this until it
 * was replaced.
 */
export class ForbiddenError extends AlarmComError {
  readonly code = 'FORBIDDEN_ERROR'
  readonly isRetryable = false
}

/**
 * The account may read the panel but not change its arming state.
 *
 * Alarm.com exposes this as `hasPermissionToChangeState: false`, so it is
 * detectable before a command is sent rather than only after it fails.
 */
export class ReadOnlyPartitionError extends AlarmComError {
  readonly code = 'READ_ONLY_PARTITION'
  readonly isRetryable = false

  constructor(partitionName: string, options?: { cause?: Error }) {
    super(
      `The Alarm.com account used cannot change the arming state of "${partitionName}"`,
      options,
    )
  }
}

/**
 * Alarm.com did not report a usable system for this account.
 *
 * Usually an account provisioning problem, but the same shape arrives from a
 * truncated or partial response, so it is treated as something that may clear
 * rather than as a permanent end to startup. Deliberately not a
 * {@link ConfigurationError}: that means the *user's* config is wrong, and
 * telling someone to fix a setting they do not have is worse than saying
 * nothing.
 */
export class SystemUnavailableError extends AlarmComError {
  readonly code = 'SYSTEM_UNAVAILABLE'
  readonly isRetryable = true
}

/** Network-level failure (DNS, connection reset, etc.). Safe to retry. */
export class NetworkError extends AlarmComError {
  readonly code = 'NETWORK_ERROR'
  readonly isRetryable = true
}

/**
 * A server left a new connection unanswered.
 *
 * Nothing reached a server, so nothing sent with the connection was used, and
 * trying again soon adds no load to a server that is answering.
 */
export class ConnectionNoAnswerError extends AlarmComError {
  readonly code = 'CONNECTION_NO_ANSWER'
  readonly isRetryable = true
}

/** Request exceeded the configured timeout. Safe to retry. */
export class TimeoutError extends AlarmComError {
  readonly code = 'TIMEOUT_ERROR'
  readonly isRetryable = true
}

/** Rate limited by Alarm.com (429). Retryable with backoff. */
export class RateLimitError extends AlarmComError {
  readonly code = 'RATE_LIMIT_ERROR'
  readonly isRetryable = true
  /** Server-suggested wait from `Retry-After`, when present. */
  readonly retryAfterMs: number | undefined

  constructor(message: string, options?: { cause?: Error; retryAfterMs?: number }) {
    super(message, options?.cause ? { cause: options.cause } : undefined)
    this.retryAfterMs = options?.retryAfterMs
  }
}

/** Non-2xx response that isn't auth or rate limiting. Retryable only for 5xx. */
export class ApiResponseError extends AlarmComError {
  readonly code = 'API_RESPONSE_ERROR'
  readonly isRetryable: boolean
  /** The status Alarm.com returned, for the retry classification below. */
  readonly status: number

  constructor(status: number, message: string, options?: { cause?: Error }) {
    super(message, options)
    this.status = status
    this.isRetryable = status >= 500
  }
}

/**
 * Response body could not be parsed as expected.
 *
 * Usually an HTML login page or interstitial served where JSON was expected,
 * which is Alarm.com's habit when a session has gone stale. Retryable, because
 * a single bad payload should not permanently stop polling.
 */
export class ApiParseError extends AlarmComError {
  readonly code = 'API_PARSE_ERROR'
  readonly isRetryable = true
}

/**
 * Circuit breaker is open; Alarm.com is being treated as unavailable.
 * Not retryable: callers should fail fast until {@link CircuitBreakerError.retryAfterMs}
 * elapses rather than burning paced attempts against a known-open circuit.
 */
export class CircuitBreakerError extends AlarmComError {
  readonly code = 'CIRCUIT_OPEN'
  readonly isRetryable = false
  readonly resetTime: Date

  constructor(resetTimeMs: number, options?: { cause?: Error }) {
    const resetTime = new Date(Date.now() + resetTimeMs)
    super(`Circuit breaker is open. Service unavailable until ${resetTime.toISOString()}`, options)
    this.resetTime = resetTime
  }

  get retryAfterMs(): number {
    return Math.max(0, this.resetTime.getTime() - Date.now())
  }
}

/** Marker Alarm.com returns in a 409 body when it wants two-factor verification. */
const TWO_FACTOR_MARKER = 'twofactorauthenticationrequired'

/**
 * Parse an HTTP `Retry-After` value into a millisecond delay.
 *
 * Accepts either a delay in seconds or an HTTP-date. Invalid values are ignored
 * so callers fall back to computed backoff.
 *
 * Deliberately unbounded: this reports what the server said, nothing more. The
 * value is remote-controlled and an HTTP-date is subject to clock skew, so
 * callers must both floor it (a skewed date can parse to `0`) and cap it
 * (`Retry-After: 86400` is a day) before sleeping on it.
 */
export function parseRetryAfterMs(header: string | null | undefined): number | undefined {
  if (!header) {
    return undefined
  }

  const trimmed = header.trim()
  if (!trimmed) {
    return undefined
  }

  const asSeconds = Number(trimmed)
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * MS_PER_SECOND)
  }

  const asDate = Date.parse(trimmed)
  if (!Number.isNaN(asDate)) {
    return Math.max(0, asDate - Date.now())
  }

  return undefined
}

/**
 * Map an HTTP status and body to the appropriate error type.
 *
 * The body is inspected only for the 409 case, where the status alone does not
 * distinguish a two-factor challenge from an ordinary conflict.
 */
export function createApiError(
  status: number,
  message: string,
  options?: { body?: string; cause?: Error; retryAfterMs?: number },
): AlarmComError {
  const cause = options?.cause ? { cause: options.cause } : undefined

  if (status === 401) {
    return new SessionExpiredError(message, cause)
  }
  if (status === 409 && options?.body?.toLowerCase().includes(TWO_FACTOR_MARKER)) {
    return new TwoFactorRequiredError(message, cause)
  }
  if (status === 403) {
    return new ForbiddenError(message, cause)
  }
  if (status === 429) {
    return new RateLimitError(message, {
      ...cause,
      ...(options?.retryAfterMs === undefined ? {} : { retryAfterMs: options.retryAfterMs }),
    })
  }
  return new ApiResponseError(status, message, cause)
}
