/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import {
  ApiParseError,
  ApiResponseError,
  AuthenticationError,
  CircuitBreakerError,
  ConfigurationError,
  CredentialsRejectedError,
  createApiError,
  ForbiddenError,
  NetworkError,
  SessionRedirectedError,
  TimeoutError,
  TwoFactorRequiredError,
} from '../../../src/errors'
import { failureLogLevel, failureSignature, shortFailureReason } from '../../../src/utils/failure-log-level'

describe('failureLogLevel', () => {
  it('keeps open-circuit failures at debug so polls do not ERROR-spam', () => {
    expect(failureLogLevel(new CircuitBreakerError(30_000))).toBe('debug')
  })

  it('keeps 403s at debug; the circuit breaker surfaces sustained denials', () => {
    expect(
      failureLogLevel(new ForbiddenError('Alarm.com returned 403 for https://www.alarm.com/web/api/devices/partitions')),
    ).toBe('debug')
  })

  it('keeps ordinary retryable failures at debug', () => {
    expect(failureLogLevel(new NetworkError('socket hang up'))).toBe('debug')
  })

  it('surfaces permanent credential and configuration failures at error', () => {
    expect(failureLogLevel(new AuthenticationError())).toBe('error')
    expect(failureLogLevel(new ConfigurationError('no system'))).toBe('error')
  })

  it('surfaces unknown failures at error', () => {
    expect(failureLogLevel(new Error('boom'))).toBe('error')
  })
})

describe('failureSignature', () => {
  // The message names a random request tag and a duration, so it differs every time.
  it('matches two HTTP errors with the same status whatever their messages say', () => {
    const first = new ApiResponseError(404, 'Alarm.com returned 404 for /web/api/devices/sensors [0a1b2c, 210ms]')
    const second = new ApiResponseError(404, 'Alarm.com returned 404 for /web/api/devices/sensors [3d4e5f, 180ms]')

    expect(failureSignature(first)).toBe(failureSignature(second))
  })

  it('tells apart HTTP errors with different statuses', () => {
    expect(failureSignature(new ApiResponseError(404, 'x'))).not.toBe(failureSignature(new ApiResponseError(400, 'x')))
  })

  // Both carry the code AUTH_ERROR; only the class tells a missing cookie from a refused password.
  it('tells apart errors that share a code', () => {
    expect(failureSignature(new AuthenticationError('no session cookie')))
      .not.toBe(failureSignature(new CredentialsRejectedError('rejected')))
  })

  it('tells apart a rejected password from a rejected two-factor cookie', () => {
    expect(failureSignature(new CredentialsRejectedError('rejected')))
      .not.toBe(failureSignature(new TwoFactorRequiredError('two-factor')))
  })

  it('keys an unexpected error on its message', () => {
    expect(failureSignature(new TypeError('a'))).toBe(failureSignature(new TypeError('a')))
    expect(failureSignature(new TypeError('a'))).not.toBe(failureSignature(new TypeError('b')))
  })
})

describe('shortFailureReason', () => {
  const URL_DETAIL = 'for https://www.alarm.com/web/api/example [abc123, 297ms]'

  it.each([
    ['an open circuit breaker', new CircuitBreakerError(30_000), 'Alarm.com requests failing'],
    ['a 401', createApiError(401, `Alarm.com returned 401 ${URL_DETAIL}`), 'Alarm.com returned 401'],
    ['a 403', createApiError(403, `Alarm.com returned 403 ${URL_DETAIL}`), 'Alarm.com returned 403'],
    ['a 429', createApiError(429, `Alarm.com returned 429 ${URL_DETAIL}`), 'Alarm.com returned 429'],
    ['a 503', new ApiResponseError(503, `Alarm.com returned 503 ${URL_DETAIL}`), 'Alarm.com returned 503'],
    ['a timeout', new TimeoutError('Request to https://www.alarm.com/x timed out after 10000ms'), 'request timed out'],
    ['a network failure', new NetworkError('Request to https://www.alarm.com/x failed: ECONNRESET'), 'network error'],
    ['a redirect', new SessionRedirectedError('Alarm.com redirected https://www.alarm.com/x to /login [abc123, 50ms]'), 'Alarm.com redirected the request'],
    ['an unreadable answer', new ApiParseError('Alarm.com sent an empty answer for https://www.alarm.com/x'), 'Alarm.com sent an answer this plugin cannot read'],
  ])('names %s without its URL or request tag', (_label, error, expected) => {
    expect(shortFailureReason(error)).toBe(expected)
  })

  it('falls back to the sanitized message for anything else', () => {
    expect(shortFailureReason(new Error('still no token'))).toBe('still no token')
  })
})
