/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Signing in is the request Alarm.com polices hardest, so every test here is
 * ultimately about how few logins the manager performs.
 */

import { SessionManager } from '../../../src/api/session-manager'
import { authenticate, keepAlive, type Session } from '../../../src/api/auth'
import {
  AccountLockedError,
  ApiResponseError,
  AuthenticationError,
  CredentialsRejectedError,
  ForbiddenError,
  LoginThrottledError,
  RateLimitError,
  TwoFactorRequiredError,
} from '../../../src/errors'
import { sleep } from '../../../src/utils/retry'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'

jest.mock('../../../src/api/auth')

jest.mock('../../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../../src/utils/retry')>('../../../src/utils/retry')
  return { ...actual, sleep: jest.fn() }
})

const mockedAuthenticate = jest.mocked(authenticate)
const mockedKeepAlive = jest.mocked(keepAlive)
const mockedSleep = jest.mocked(sleep)

const CREDENTIALS = {
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
}

function aSession(): Session {
  return { cookieHeader: 'afg=csrf-value', ajaxKey: 'csrf-value' }
}

describe('SessionManager', () => {
  let log: RecordingLogger

  function createManager(authIntervalMinutes = 10): SessionManager {
    return new SessionManager({ credentials: CREDENTIALS, authIntervalMinutes, log })
  }

  beforeEach(() => {
    jest.useFakeTimers()
    log = createRecordingLogger()
    mockedSleep.mockResolvedValue(undefined)
    mockedAuthenticate.mockImplementation(() => Promise.resolve(aSession()))
    mockedKeepAlive.mockResolvedValue(true)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('signs in on the first request for a session', async () => {
    const manager = createManager()

    const session = await manager.getSession()

    expect(session.ajaxKey).toBe('csrf-value')
    expect(mockedAuthenticate).toHaveBeenCalledWith(CREDENTIALS, log, undefined)
    expect(manager.hasSession).toBe(true)
  })

  it('reuses a session that is still within its lifetime', async () => {
    const manager = createManager()
    await manager.getSession()

    jest.advanceTimersByTime(5 * 60_000)
    await manager.getSession()

    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
  })

  it('signs in again once the session is older than its lifetime', async () => {
    const manager = createManager()
    await manager.getSession()

    jest.advanceTimersByTime(10 * 60_000 + 1)
    await manager.getSession()

    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
  })

  it('makes concurrent callers share a single sign-in', async () => {
    const manager = createManager()

    const sessions = await Promise.all([
      manager.getSession(),
      manager.getSession(),
      manager.getSession(),
    ])

    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    expect(new Set(sessions).size).toBe(1)
  })

  /**
   * The floor is minutes long, longer when Alarm.com asks. Sleeping through it
   * inside `getSession()` blocks the poll cycle, and any HomeKit arm or disarm
   * queued behind it, for that long, so a long remainder is refused instead.
   */
  it('refuses rather than blocks when the login floor has a long way to run', async () => {
    const manager = createManager()
    await manager.getSession()
    manager.invalidate()

    jest.advanceTimersByTime(60_000)

    const error = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(LoginThrottledError)
    expect((error as LoginThrottledError).retryAfterMs).toBe(10 * 60_000 - 60_000)
    expect((error as LoginThrottledError).isRetryable).toBe(true)
    expect(mockedSleep).not.toHaveBeenCalled()
    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
  })

  it('simply waits when only a moment of the floor is left', async () => {
    const manager = createManager()
    await manager.getSession()
    manager.invalidate()

    jest.advanceTimersByTime(10 * 60_000 - 2_000)
    await manager.getSession()

    expect(mockedSleep).toHaveBeenCalledTimes(1)
    // Held, not unref'd: a caller is awaiting this, and an unref'd timer lets a
    // bare process exit mid-wait and strand the promise. Same reasoning as the
    // rate limiter's pacing wait.
    expect(mockedSleep).toHaveBeenCalledWith(2_000, undefined, { shouldHoldProcess: true })
    expect(messagesAt(log, 'debug').join('\n')).toMatch(/deferring re-authentication for 2s/)
  })

  it('does not defer a sign-in once the floor has already elapsed', async () => {
    const manager = createManager()
    await manager.getSession()
    manager.invalidate()

    jest.advanceTimersByTime(10 * 60_000 + 1)
    await manager.getSession()

    expect(mockedSleep).not.toHaveBeenCalled()
  })

  it('forgets the session and rethrows when the credentials are rejected', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValue(new CredentialsRejectedError())

    await expect(manager.getSession()).rejects.toThrow(CredentialsRejectedError)
    expect(manager.hasSession).toBe(false)
    expect(messagesAt(log, 'error').join('\n')).toMatch(/Fix them, then restart Homebridge/)
  })

  it('says that the account is locked, not that the password is wrong', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValue(new AccountLockedError())

    await expect(manager.getSession()).rejects.toThrow(AccountLockedError)
    expect(messagesAt(log, 'error').join('\n')).toMatch(/has locked the account\. Unlock it/)
  })

  it('says plainly what to do about a two-factor challenge', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValue(new TwoFactorRequiredError())

    await expect(manager.getSession()).rejects.toThrow(TwoFactorRequiredError)
    expect(messagesAt(log, 'error').join('\n')).toMatch(/Copy a fresh "twoFactorAuthenticationId" cookie/)
  })

  /**
   * A refused password or two-factor cookie does not fix itself, and every
   * further attempt is one more failed sign-in against an account Alarm.com
   * locks for exactly that. Sign-in stops until a restart reads new config.
   */
  describe.each([
    ['password', () => new CredentialsRejectedError()],
    ['sign-in because the account is locked', () => new AccountLockedError()],
    ['two-factor cookie', () => new TwoFactorRequiredError()],
  ])('after Alarm.com refuses the %s', (_label, refusal) => {
    it('never signs in again, however long it waits', async () => {
      const manager = createManager()
      const error = refusal()
      mockedAuthenticate
        .mockRejectedValueOnce(error)
        .mockResolvedValue(aSession())

      await expect(manager.getSession()).rejects.toBe(error)
      jest.advanceTimersByTime(7 * 24 * 60 * 60_000)

      await expect(manager.getSession()).rejects.toBe(error)
      await expect(manager.getSession()).rejects.toBe(error)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    })

    it('says so once, not on every refused call', async () => {
      const manager = createManager()
      mockedAuthenticate.mockRejectedValue(refusal())

      await expect(manager.getSession()).rejects.toBeDefined()
      await expect(manager.getSession()).rejects.toBeDefined()

      expect(messagesAt(log, 'error')).toHaveLength(1)
      expect(messagesAt(log, 'error')[0]).toMatch(/will not sign in again until then/)
    })
  })

  it('does not editorialise about a transient failure', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValue(new Error('socket hang up'))

    await expect(manager.getSession()).rejects.toThrow('socket hang up')
    expect(log.error).not.toHaveBeenCalled()
  })

  /**
   * A transient failure gets a short floor rather than none.
   *
   * With no floor at all, a retryable sign-in failure let the very next caller
   * try again with nothing pacing it — and because sign-in bypasses the request
   * rate limiter, one API call could become six login attempts. The floor is
   * kept short so a boot-time blip still recovers on the next poll rather than
   * waiting out the whole re-authentication interval.
   */
  it('paces a retry briefly after a transient sign-in failure, then allows it', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValueOnce(new Error('socket hang up'))

    await expect(manager.getSession()).rejects.toThrow('socket hang up')
    await expect(manager.getSession()).resolves.toBeDefined()

    expect(mockedSleep).toHaveBeenCalledTimes(1)
    expect(mockedSleep).toHaveBeenCalledWith(3_000, undefined, { shouldHoldProcess: true })
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
  })

  /**
   * The short failure floor must not become the long one. A transient failure
   * that waited out the full re-authentication interval would leave HomeKit
   * stale for ten minutes over a dropped packet.
   */
  it('does not apply the full re-authentication floor to a transient failure', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValueOnce(new Error('socket hang up'))

    await expect(manager.getSession()).rejects.toThrow('socket hang up')
    jest.advanceTimersByTime(3_001)
    await expect(manager.getSession()).resolves.toBeDefined()

    expect(mockedSleep).not.toHaveBeenCalled()
  })

  /**
   * The configured interval is how long a session may go unconfirmed, not the
   * gap between sign-ins. Using it as the gap let one session Alarm.com dropped
   * soon after a sign-in block every read and command for up to a day.
   */
  it('signs in again ten minutes after a success, however long the configured interval', async () => {
    const manager = createManager(1_440)
    await manager.getSession()
    manager.invalidate()

    jest.advanceTimersByTime(10 * 60_000 - 60_000)
    const early = await manager.getSession().then(() => null, (thrown: unknown) => thrown)
    expect((early as LoginThrottledError).retryAfterMs).toBe(60_000)

    jest.advanceTimersByTime(60_000)
    await expect(manager.getSession()).resolves.toBeDefined()
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
  })

  it('still reuses a session for the whole configured interval', async () => {
    const manager = createManager(1_440)
    await manager.getSession()

    jest.advanceTimersByTime(1_439 * 60_000)
    await manager.getSession()

    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
  })

  it('waits the ten-minute floor after a sign-in failure that needs a person, however long the interval', async () => {
    const manager = createManager(1_440)
    mockedAuthenticate.mockRejectedValueOnce(new AuthenticationError('no anti-CSRF cookie'))

    await expect(manager.getSession()).rejects.toThrow('no anti-CSRF cookie')
    jest.advanceTimersByTime(10 * 60_000 + 1)

    await expect(manager.getSession()).resolves.toBeDefined()
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
  })

  /**
   * One early drop gets the plain floor. A run of sessions that die before any
   * keep-alive confirms them doubles the gap, up to the configured interval,
   * so a long setting still limits sign-ins when Alarm.com keeps dropping them.
   */
  describe('when sessions keep dying before a keep-alive confirms them', () => {
    /** Sign in, lose the session unconfirmed, and return the wait before the next sign-in. */
    async function gapAfterAnUnconfirmedSession(manager: SessionManager): Promise<number> {
      await manager.getSession()
      manager.invalidate()
      const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)
      const gap = (throttled as LoginThrottledError).retryAfterMs
      jest.advanceTimersByTime(gap)
      return gap
    }

    it('doubles the gap each time, up to the configured interval', async () => {
      const manager = createManager(60)
      const gaps: number[] = []
      for (let session = 0; session < 5; session++) {
        gaps.push(await gapAfterAnUnconfirmedSession(manager))
      }

      expect(gaps).toEqual([600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000])
    })

    it('goes back to the floor once a keep-alive confirms a session', async () => {
      const manager = createManager(60)
      await gapAfterAnUnconfirmedSession(manager)
      await gapAfterAnUnconfirmedSession(manager)

      await manager.getSession()
      await expect(manager.touch()).resolves.toBe(true)
      manager.invalidate()
      const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

      expect((throttled as LoginThrottledError).retryAfterMs).toBe(600_000)
    })

    it('stays at the floor with the default interval', async () => {
      const manager = createManager()
      const gaps: number[] = []
      for (let session = 0; session < 3; session++) {
        gaps.push(await gapAfterAnUnconfirmedSession(manager))
      }

      expect(gaps).toEqual([600_000, 600_000, 600_000])
    })
  })

  /**
   * Nothing else paces sign-in: it bypasses the rate limiter and the circuit
   * breaker. A flat gap let a sign-in-only outage post credentials every few
   * seconds for as long as it lasted, so the gap grows with each failure.
   */
  describe('after repeated failed sign-ins', () => {
    /** Fail one sign-in, then return the wait the manager asks for, or null if it allows another at once. */
    async function failOnceThenReadGap(manager: SessionManager): Promise<number | null> {
      await expect(manager.getSession()).rejects.toThrow('socket hang up')
      const next = await manager.getSession().then(() => null, (thrown: unknown) => thrown)
      return next instanceof LoginThrottledError ? next.retryAfterMs : null
    }

    it('doubles the gap after each consecutive failure', async () => {
      const manager = createManager()
      mockedAuthenticate.mockRejectedValue(new Error('socket hang up'))

      // 3s and 6s: the first is short enough to wait out inline.
      await expect(manager.getSession()).rejects.toThrow('socket hang up')
      await expect(manager.getSession()).rejects.toThrow('socket hang up')
      expect(mockedSleep).toHaveBeenCalledWith(3_000, undefined, { shouldHoldProcess: true })

      const gaps: number[] = []
      for (let attempt = 0; attempt < 3; attempt++) {
        const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)
        expect(throttled).toBeInstanceOf(LoginThrottledError)
        const gap = (throttled as LoginThrottledError).retryAfterMs
        gaps.push(gap)
        jest.advanceTimersByTime(gap)
        await expect(manager.getSession()).rejects.toThrow('socket hang up')
      }

      expect(gaps).toEqual([6_000, 12_000, 24_000])
    })

    it('never waits longer than the ten-minute re-authentication floor', async () => {
      const manager = createManager(60)
      mockedAuthenticate.mockRejectedValue(new Error('socket hang up'))

      for (let attempt = 0; attempt < 12; attempt++) {
        await expect(manager.getSession()).rejects.toThrow('socket hang up')
        jest.advanceTimersByTime(10 * 60_000)
      }

      expect(await failOnceThenReadGap(manager)).toBe(10 * 60_000)
    })

    it('starts short again after a successful sign-in', async () => {
      const manager = createManager()
      mockedAuthenticate.mockRejectedValue(new Error('socket hang up'))
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(manager.getSession()).rejects.toThrow('socket hang up')
        jest.advanceTimersByTime(10 * 60_000)
      }
      mockedAuthenticate.mockResolvedValueOnce(aSession())
      await manager.getSession()
      manager.invalidate()
      jest.advanceTimersByTime(10 * 60_000)

      mockedAuthenticate.mockRejectedValue(new Error('socket hang up'))
      mockedSleep.mockClear()
      await expect(manager.getSession()).rejects.toThrow('socket hang up')
      await expect(manager.getSession()).rejects.toThrow('socket hang up')

      expect(mockedSleep).toHaveBeenCalledWith(3_000, undefined, { shouldHoldProcess: true })
    })

    it('waits at least as long as Alarm.com asks', async () => {
      const manager = createManager()
      mockedAuthenticate.mockRejectedValue(new RateLimitError('slow down', { retryAfterMs: 120_000 }))

      await expect(manager.getSession()).rejects.toThrow('slow down')
      const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

      expect((throttled as LoginThrottledError).retryAfterMs).toBe(120_000)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    })

    // A long wait is refused rather than slept, so it blocks nothing; signing
    // in again before the server's deadline is what it asked us not to do.
    it('honours a Retry-After longer than its own ten-minute ceiling', async () => {
      const manager = createManager()
      mockedAuthenticate.mockRejectedValue(new RateLimitError('slow down', { retryAfterMs: 3_600_000 }))

      await expect(manager.getSession()).rejects.toThrow('slow down')
      const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

      expect((throttled as LoginThrottledError).retryAfterMs).toBe(3_600_000)
    })

    it('says why it is waiting, by carrying the failed sign-in as the cause', async () => {
      const manager = createManager()
      const failure = new Error('getaddrinfo ENOTFOUND www.alarm.com')
      mockedAuthenticate.mockRejectedValue(failure)

      await expect(manager.getSession()).rejects.toBe(failure)
      await expect(manager.getSession()).rejects.toBe(failure)
      const throttled = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

      expect(throttled).toBeInstanceOf(LoginThrottledError)
      expect((throttled as LoginThrottledError).cause).toBe(failure)
    })

    // An old diagnosis must not come back once a different failure has happened.
    it('stops re-raising a sign-in failure that needs a person after a newer, different failure', async () => {
      const manager = createManager()
      mockedAuthenticate
        .mockRejectedValueOnce(new AuthenticationError('no anti-CSRF cookie'))
        .mockRejectedValue(new Error('socket hang up'))

      await expect(manager.getSession()).rejects.toThrow('no anti-CSRF cookie')
      jest.advanceTimersByTime(10 * 60_000 + 1)
      await expect(manager.getSession()).rejects.toThrow('socket hang up')
      const next = await manager.getSession().then(() => null, (thrown: unknown) => thrown)

      expect(next).toBeInstanceOf(LoginThrottledError)
    })
  })

  /**
   * A sign-in that needs a person but is not a refusal of the credentials, such
   * as one that returned no anti-CSRF cookie. Reporting it as a throttle would
   * leave the user nothing to act on once the original error scrolled away, so
   * the floor re-raises it; once the floor passes, it is tried again.
   */
  it('keeps re-raising a sign-in failure that needs a human while the login floor holds', async () => {
    const manager = createManager()
    mockedAuthenticate
      .mockRejectedValueOnce(new AuthenticationError())
      .mockResolvedValue(aSession())

    await expect(manager.getSession()).rejects.toThrow(AuthenticationError)
    await expect(manager.getSession()).rejects.toThrow(AuthenticationError)

    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    expect(mockedSleep).not.toHaveBeenCalled()
  })

  it('tries such a failure again once the floor has elapsed', async () => {
    const manager = createManager()
    mockedAuthenticate
      .mockRejectedValueOnce(new AuthenticationError())
      .mockResolvedValue(aSession())

    await expect(manager.getSession()).rejects.toThrow(AuthenticationError)
    jest.advanceTimersByTime(10 * 60_000 + 1)

    await expect(manager.getSession()).resolves.toBeDefined()
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
  })

  /**
   * Each of these sent the password, and Alarm.com locks an account for a run
   * of failed sign-ins. A flat ten minutes was over a hundred a day.
   */
  it('signs in ever less often while the answers say neither yes nor no', async () => {
    const manager = createManager()
    mockedAuthenticate.mockRejectedValue(new AuthenticationError())

    for (let minute = 0; minute < 24 * 60; minute += 1) {
      await expect(manager.getSession()).rejects.toThrow(AuthenticationError)
      jest.advanceTimersByTime(60_000)
    }

    expect(mockedAuthenticate.mock.calls.length).toBeLessThanOrEqual(9)
  })

  it('goes back to ten minutes after a sign-in that worked', async () => {
    const manager = createManager(10)
    mockedAuthenticate
      .mockRejectedValueOnce(new AuthenticationError())
      .mockResolvedValueOnce(aSession())
      .mockRejectedValueOnce(new AuthenticationError())
      .mockResolvedValue(aSession())

    for (const isRefused of [true, false, true, false]) {
      const session = manager.getSession()
      await (isRefused ? expect(session).rejects.toThrow(AuthenticationError) : expect(session).resolves.toBeDefined())
      jest.advanceTimersByTime(10 * 60_000 + 1)
    }
  })

  it('logs a sign-in failure that needs a person as itself, and when it is tried again', async () => {
    const manager = createManager()
    const error = new AuthenticationError('Signed in but Alarm.com did not return the "afg" cookie needed to call its API.')
    mockedAuthenticate.mockRejectedValue(error)

    await expect(manager.getSession()).rejects.toBe(error)

    jest.advanceTimersByTime(10 * 60_000 + 1)
    await expect(manager.getSession()).rejects.toBe(error)

    expect(messagesAt(log, 'error')).toEqual([
      `${error.message} Trying again in 10 minutes, or when Homebridge restarts.`,
      `${error.message} Trying again in 20 minutes, or when Homebridge restarts.`,
    ])
  })

  it('keeps refusing after the client discards the session', async () => {
    const manager = createManager()
    const error = new CredentialsRejectedError()
    mockedAuthenticate.mockRejectedValueOnce(error).mockResolvedValue(aSession())

    await expect(manager.getSession()).rejects.toBe(error)
    manager.invalidate()

    await expect(manager.getSession()).rejects.toBe(error)
    expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
  })

  /**
   * A two-factor refusal can arrive from an API request rather than from the
   * sign-in itself. It must stop sign-in just the same.
   */
  describe('stopSigningIn', () => {
    it('drops the session and never signs in again', async () => {
      const manager = createManager()
      await manager.getSession()
      const error = new TwoFactorRequiredError()

      manager.stopSigningIn(error)
      jest.advanceTimersByTime(7 * 24 * 60 * 60_000)

      expect(manager.hasSession).toBe(false)
      await expect(manager.getSession()).rejects.toBe(error)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    })

    it('says so once, however many requests are refused', () => {
      const manager = createManager()

      manager.stopSigningIn(new TwoFactorRequiredError())
      manager.stopSigningIn(new TwoFactorRequiredError())

      expect(messagesAt(log, 'error')).toHaveLength(1)
      expect(messagesAt(log, 'error')[0]).toMatch(/Copy a fresh "twoFactorAuthenticationId" cookie/)
    })
  })

  /**
   * A request that set out before a re-login can fail on the old session after
   * the new one is in place. Discarding the new one forced another sign-in
   * inside the floor, which refused it, and the plugin went blind until the
   * floor passed.
   */
  describe('invalidate', () => {
    it('forces the next caller to sign in again', async () => {
      const manager = createManager()
      await manager.getSession()

      manager.invalidate()

      expect(manager.hasSession).toBe(false)
      jest.advanceTimersByTime(10 * 60_000 + 1)
      await manager.getSession()
      expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    })

    it('keeps a newer session when told an older one is dead', async () => {
      const manager = createManager()
      const first = await manager.getSession()
      manager.invalidate(first)
      jest.advanceTimersByTime(10 * 60_000)
      mockedAuthenticate.mockResolvedValue({ cookieHeader: 'afg=second', ajaxKey: 'second' })
      const second = await manager.getSession()

      manager.invalidate(first)

      expect(manager.hasSession).toBe(true)
      await expect(manager.getSession()).resolves.toBe(second)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    })

    it('discards the session it was told about when that one is current', async () => {
      const manager = createManager()
      const session = await manager.getSession()

      manager.invalidate(session)

      expect(manager.hasSession).toBe(false)
    })
  })

  describe('touch', () => {
    it('holds the session open without signing in again', async () => {
      const manager = createManager()
      const session = await manager.getSession()

      await expect(manager.touch()).resolves.toBe(true)

      expect(mockedKeepAlive).toHaveBeenCalledWith(session, undefined)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    })

    it('does nothing when there is no session to hold open', async () => {
      await expect(createManager().touch()).resolves.toBe(false)
      expect(mockedKeepAlive).not.toHaveBeenCalled()
    })

    /**
     * The reason the keep-alive exists. Freshness used to be measured from the
     * login, which the keep-alive never updated, so it re-authenticated on the
     * auth interval regardless of how healthy the session was — spending a
     * request every four minutes to prevent nothing.
     */
    it('pushes back the next sign-in, which is the whole point of it', async () => {
      const manager = createManager()
      await manager.getSession()

      jest.advanceTimersByTime(8 * 60_000)
      await expect(manager.touch()).resolves.toBe(true)

      jest.advanceTimersByTime(8 * 60_000)
      await manager.getSession()

      expect(mockedAuthenticate).toHaveBeenCalledTimes(1)
    })

    it('still re-authenticates once a session goes unverified for too long', async () => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockRejectedValue(new Error('socket hang up'))

      jest.advanceTimersByTime(10 * 60_000 + 1)
      await manager.getSession()

      expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    })

    it('drops the session when Alarm.com says it is no longer valid', async () => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockResolvedValue(false)

      await expect(manager.touch()).resolves.toBe(false)
      expect(manager.hasSession).toBe(false)
    })

    it('does not wipe a newer session that replaced the one keep-alive probed', async () => {
      const manager = createManager()
      const first = await manager.getSession()
      // Step past the login floor so the re-login below is the thing under
      // test rather than the floor refusing it.
      jest.advanceTimersByTime(10 * 60_000 + 1)

      let finishKeepAlive!: (alive: boolean) => void
      mockedKeepAlive.mockImplementation(() => new Promise((resolve) => {
        finishKeepAlive = resolve
      }))

      const touchPromise = manager.touch()
      manager.invalidate()
      mockedAuthenticate.mockImplementation(() => Promise.resolve(aSession()))
      const second = await manager.getSession()

      finishKeepAlive(false)
      await expect(touchPromise).resolves.toBe(false)

      expect(second).not.toBe(first)
      expect(manager.hasSession).toBe(true)
      await expect(manager.getSession()).resolves.toBe(second)
      expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    })

    /**
     * Alarm.com answered, just not about the session. Discarding on those threw
     * away a working session, and forced a sign-in, while Alarm.com struggled.
     */
    it.each([
      ['a server error', () => new ApiResponseError(503, 'Alarm.com returned 503 for the session keep-alive')],
      ['a refusal', () => new ForbiddenError('Alarm.com returned 403 for the session keep-alive')],
    ])('keeps the session through repeated %s', async (_label, answer) => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockRejectedValue(answer())

      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(manager.touch()).resolves.toBe(false)
      }

      expect(manager.hasSession).toBe(true)
      expect(messagesAt(log, 'warn')).toEqual([])
    })

    /**
     * Regression. Alarm.com refused a session with a 403 on every read, and
     * the keep-alive did not confirm it, until the session aged out and the
     * plugin signed in again; the first read on the new session worked. A read
     * refused with a 403 now asks the keep-alive to count a 403 as the end.
     */
    it('discards the session on a refusal when a refused read asks it to', async () => {
      const manager = createManager()
      await manager.getSession()
      jest.advanceTimersByTime(10 * 60_000 + 1)
      mockedKeepAlive.mockRejectedValue(new ForbiddenError('Alarm.com returned 403 for the session keep-alive'))

      await expect(manager.touch({ shouldTreatRefusalAsGone: true })).resolves.toBe(false)

      expect(manager.hasSession).toBe(false)
      expect(messagesAt(log, 'debug').join('\n')).toContain('keep-alive refused as well')
      expect(messagesAt(log, 'warn')).toEqual([])
    })

    /**
     * With no session and no sign-in allowed, every read would fail until the
     * floor passed, even if the refusal cleared on its own a minute later.
     */
    it('keeps a refused session while the login floor forbids replacing it', async () => {
      const manager = createManager()
      const session = await manager.getSession()
      jest.advanceTimersByTime(3 * 60_000)
      mockedKeepAlive.mockRejectedValue(new ForbiddenError('Alarm.com returned 403 for the session keep-alive'))

      await expect(manager.touch({ shouldTreatRefusalAsGone: true })).resolves.toBe(false)

      expect(manager.hasSession).toBe(true)
      expect(manager.isCurrent(session)).toBe(true)
      expect(messagesAt(log, 'debug').join('\n')).toContain('signing in again is not allowed yet')
    })

    it('keeps the session through a server error even when a refused read asks', async () => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockRejectedValue(new ApiResponseError(503, 'Alarm.com returned 503 for the session keep-alive'))

      await expect(manager.touch({ shouldTreatRefusalAsGone: true })).resolves.toBe(false)

      expect(manager.hasSession).toBe(true)
    })

    it('keeps a newer session when the refused keep-alive probed an older one', async () => {
      const manager = createManager()
      const first = await manager.getSession()
      jest.advanceTimersByTime(10 * 60_000 + 1)

      let refuseKeepAlive!: () => void
      mockedKeepAlive.mockImplementation(() => new Promise((_resolve, reject) => {
        refuseKeepAlive = () => {
          reject(new ForbiddenError('Alarm.com returned 403 for the session keep-alive'))
        }
      }))

      const touchPromise = manager.touch({ shouldTreatRefusalAsGone: true })
      manager.invalidate()
      mockedAuthenticate.mockImplementation(() => Promise.resolve(aSession()))
      const second = await manager.getSession()

      refuseKeepAlive()
      await expect(touchPromise).resolves.toBe(false)

      expect(second).not.toBe(first)
      expect(manager.hasSession).toBe(true)
      await expect(manager.getSession()).resolves.toBe(second)
    })

    it('tolerates a single keep-alive transport failure without discarding the session', async () => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockRejectedValueOnce(new Error('socket hang up'))

      await expect(manager.touch()).resolves.toBe(false)
      expect(manager.hasSession).toBe(true)
      expect(messagesAt(log, 'warn')).toHaveLength(0)
    })

    it('discards the session after repeated keep-alive transport failures', async () => {
      const manager = createManager()
      await manager.getSession()
      mockedKeepAlive.mockRejectedValue(new Error('socket hang up'))

      await expect(manager.touch()).resolves.toBe(false)
      await expect(manager.touch()).resolves.toBe(false)
      await expect(manager.touch()).resolves.toBe(false)

      expect(manager.hasSession).toBe(false)
      expect(messagesAt(log, 'warn').join('\n')).toMatch(/keep-alive failed repeatedly/)
    })
  })
})
