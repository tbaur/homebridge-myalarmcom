/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Two requests on a session that lapsed server-side, through the real client
 * and the real session manager. The slower request fails on the old session
 * after the faster one has already signed in again. Discarding the new
 * session there forced another sign-in inside the login floor, which refused
 * it, and every read, command and stream reconnect failed until the floor
 * passed.
 */

import nock from 'nock'
import { AlarmComClient } from '../../../src/api/client'
import { RateLimiter } from '../../../src/api/rate-limiter'
import { SessionManager } from '../../../src/api/session-manager'
import { authenticate, keepAlive, type Session } from '../../../src/api/auth'
import { BASE_URL } from '../../../src/settings'
import { createRecordingLogger } from '../../helpers/logger'
import identitiesFixture from '../../fixtures/identities.json'
import systemFixture from '../../fixtures/system.json'

jest.mock('../../../src/api/auth')

const mockedAuthenticate = jest.mocked(authenticate)
const mockedKeepAlive = jest.mocked(keepAlive)

const S1: Session = { cookieHeader: 'afg=one', ajaxKey: 'one' }
const S2: Session = { cookieHeader: 'afg=two', ajaxKey: 'two' }
const UNAUTHORIZED = '{"errors":["Unauthorized"]}'
const LOGIN_PAGE = '<!DOCTYPE html><html><body>Sign in</body></html>'

function deferred<T = void>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

async function setUp(): Promise<{ client: AlarmComClient, manager: SessionManager }> {
  let now = Date.parse('2026-01-01T00:00:00Z')
  jest.spyOn(Date, 'now').mockImplementation(() => now)
  mockedKeepAlive.mockResolvedValue(true)
  mockedAuthenticate.mockResolvedValueOnce(S1)

  const log = createRecordingLogger()
  const manager = new SessionManager({
    credentials: { username: 'user@example.com', password: 'correct-horse-battery', twoFactorAuthenticationId: '' },
    authIntervalMinutes: 10,
    log,
  })
  const client = new AlarmComClient({
    sessionManager: manager,
    log,
    rateLimiter: new RateLimiter({ minIntervalMs: 0, maxRequests: 10_000, windowMs: 1_000 }),
  })

  // S1 was signed in a while ago and kept alive since: past the login floor, still fresh.
  await manager.getSession()
  now += 10 * 60_000 + 1
  await expect(manager.touch()).resolves.toBe(true)
  return { client, manager }
}

describe('two requests on a session that lapsed server-side', () => {
  afterEach(() => {
    nock.cleanAll()
  })

  it.each([
    ['a 401', [401, UNAUTHORIZED]],
    ['an HTML login page', [200, LOGIN_PAGE]],
  ] as const)('keeps the new session when the slower one fails with %s after the re-login', async (_label, lapse) => {
    const { client, manager } = await setUp()
    mockedAuthenticate.mockResolvedValueOnce(S2)

    const tSent = deferred()
    const tRelease = deferred()
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'one')
      .get('/web/api/systems/systems/7654321')
      .reply(async () => { tSent.resolve(); await tRelease.promise; return [...lapse] })
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'one')
      .get('/web/api/identities').reply(401, UNAUTHORIZED)
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'two')
      .get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'two')
      .get('/web/api/systems/systems/7654321').reply(200, systemFixture)

    const t = client.getSystemDevices('7654321')
    await tSent.promise
    await expect(client.getSystemId()).resolves.toBe('7654321')
    tRelease.resolve()

    await expect(t).resolves.toMatchObject({ partitionIds: ['1234567-127'] })
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    await expect(manager.getSession()).resolves.toBe(S2)
    expect(nock.isDone()).toBe(true)
  })

  // Passes with or without the fix; it pins down the other ordering.
  it('shares the pending sign-in when the slower 401 lands before it finishes', async () => {
    const { client, manager } = await setUp()
    const signIn = deferred<Session>()
    const signInStarted = deferred()
    mockedAuthenticate.mockImplementationOnce(() => { signInStarted.resolve(); return signIn.promise })

    const tSent = deferred()
    const tRelease = deferred()
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'one')
      .get('/web/api/systems/systems/7654321')
      .reply(async () => { tSent.resolve(); await tRelease.promise; return [401, UNAUTHORIZED] })
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'one')
      .get('/web/api/identities').reply(401, UNAUTHORIZED)
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'two')
      .get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).matchHeader('ajaxrequestuniquekey', 'two')
      .get('/web/api/systems/systems/7654321').reply(200, systemFixture)

    const t = client.getSystemDevices('7654321')
    await tSent.promise
    const p = client.getSystemId()
    await signInStarted.promise
    const tRecovered = deferred()
    const invalidate = manager.invalidate.bind(manager)
    // P has already invalidated; the next call is T's recovery.
    jest.spyOn(manager, 'invalidate').mockImplementation((...args: Parameters<SessionManager['invalidate']>) => {
      invalidate(...args)
      tRecovered.resolve()
    })
    tRelease.resolve()
    await tRecovered.promise
    signIn.resolve(S2)

    await expect(p).resolves.toBe('7654321')
    await expect(t).resolves.toMatchObject({ partitionIds: ['1234567-127'] })
    expect(mockedAuthenticate).toHaveBeenCalledTimes(2)
    await expect(manager.getSession()).resolves.toBe(S2)
  })
})
