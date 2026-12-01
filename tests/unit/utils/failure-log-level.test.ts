/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 */

import {
  ApiResponseError,
  AuthenticationError,
  CircuitBreakerError,
  ConfigurationError,
  CredentialsRejectedError,
  ForbiddenError,
  NetworkError,
  TwoFactorRequiredError,
} from '../../../src/errors'
import { failureLogLevel, failureSignature } from '../../../src/utils/failure-log-level'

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
