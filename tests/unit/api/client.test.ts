/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The client is driven through nock so the JSON:API envelopes, the batching,
 * and the command body are all asserted against real HTTP traffic. Pacing is
 * configured away here; it has its own tests and would only add latency.
 */

import nock from 'nock'
import { CircuitBreaker } from '../../../src/api/circuit-breaker'
import { AlarmComClient } from '../../../src/api/client'
import { RateLimiter } from '../../../src/api/rate-limiter'
import type { SessionManager } from '../../../src/api/session-manager'
import {
  ApiParseError,
  ApiResponseError,
  CommandNotSentError,
  ForbiddenError,
  NetworkError,
  SessionExpiredError,
  SessionRedirectedError,
  SystemUnavailableError,
  TimeoutError,
  TwoFactorRequiredError,
} from '../../../src/errors'
import { BASE_URL, MAX_IDS_PER_REQUEST } from '../../../src/settings'
import * as retry from '../../../src/utils/retry'
import { captureRejection } from '../../helpers/errors'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'
import identitiesFixture from '../../fixtures/identities.json'
import partitionsFixture from '../../fixtures/partitions.json'
import sensorsFixture from '../../fixtures/sensors.json'
import systemFixture from '../../fixtures/system.json'
import { fixtureAt } from '../../helpers/fixtures'

const SESSION = {
  cookieHeader: 'ASP.NET_SessionId=session-value; afg=csrf-value',
  ajaxKey: 'csrf-value',
  createdAt: new Date(),
}

interface SessionManagerStub {
  getSession: jest.Mock
  invalidate: jest.Mock
  stopSigningIn: jest.Mock
  /** The keep-alive. Reports the session alive unless a test says otherwise. */
  touch: jest.Mock
  /** Whether a session is still the one held. Yes, unless a test says otherwise. */
  isCurrent: jest.Mock
  hasSession: boolean
}

function createClient(): { client: AlarmComClient, sessionManager: SessionManagerStub, log: RecordingLogger } {
  const sessionManager: SessionManagerStub = {
    getSession: jest.fn().mockResolvedValue(SESSION),
    invalidate: jest.fn(),
    stopSigningIn: jest.fn(),
    touch: jest.fn().mockResolvedValue(true),
    isCurrent: jest.fn().mockReturnValue(true),
    hasSession: true,
  }
  const log = createRecordingLogger()

  const client = new AlarmComClient({
    sessionManager: sessionManager as unknown as SessionManager,
    log,
    rateLimiter: new RateLimiter({ minIntervalMs: 0, maxRequests: 10_000, windowMs: 1_000 }),
  })

  return { client, sessionManager, log }
}

function idRange(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `1234567-${index + 1}`)
}

describe('AlarmComClient', () => {
  describe('getSystemId', () => {
    it('reads the selected system from the identity', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
    })

    it('sends the session cookies, the anti-CSRF key, and the JSON:API headers', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .matchHeader('cookie', SESSION.cookieHeader)
        .matchHeader('ajaxrequestuniquekey', SESSION.ajaxKey)
        .matchHeader('accept', 'application/vnd.api+json')
        .matchHeader('referer', 'https://www.alarm.com/web/system/home')
        .get('/web/api/identities')
        .reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
    })

    /**
     * Not a ConfigurationError: that means the *user's* config is wrong, which
     * ends startup permanently. Alarm.com omitting a system is either an
     * account problem or a partial response, and telling someone to fix a
     * setting they do not have is worse than retrying.
     */
    it('reports a retryable failure when the account has no selected system', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(200, { data: [{ id: '1', relationships: {} }] })

      const error = await captureRejection(client.getSystemId())

      expect(error).toBeInstanceOf(SystemUnavailableError)
      expect((error as SystemUnavailableError).isRetryable).toBe(true)
    })

    it('reports a retryable failure when the identity list is empty', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(200, { data: [] })

      await expect(client.getSystemId()).rejects.toThrow(SystemUnavailableError)
    })

    // A TypeError here was treated as a plugin defect and ended startup for good.
    it('reports a retryable failure when the answer is null', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(200, 'null')

      await expect(client.getSystemId()).rejects.toThrow(SystemUnavailableError)
    })

    it('rejects a linkage carrying no usable id rather than querying for one', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(200, {
        data: [{ id: '1', relationships: { selectedSystem: { data: { type: 'systems/system' } } } }],
      })

      await expect(client.getSystemId()).rejects.toThrow(SystemUnavailableError)
    })
  })

  /**
   * A poll cycle is several requests and it runs every interval, so a log holds
   * thousands of near-identical lines a day. Without a tag there is no way to
   * tell which retry, which session recovery, and which failure belong together.
   */
  describe('request correlation', () => {
    it('tags a failure with an id and how long it took', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').times(3).reply(500, 'boom')

      const error = await captureRejection(client.getSystemId())

      expect(error.message).toMatch(/\[[0-9a-f]{6}, \d+ms\]$/)
    })

    it('reuses the same tag across every retry of one request', async () => {
      const log = createRecordingLogger()
      const client = new AlarmComClient({
        sessionManager: {
          getSession: jest.fn().mockResolvedValue(SESSION),
          invalidate: jest.fn(),
          hasSession: true,
        } as unknown as SessionManager,
        log,
        rateLimiter: new RateLimiter({ minIntervalMs: 0, maxRequests: 10_000, windowMs: 1_000 }),
      })
      nock(BASE_URL).get('/web/api/identities').times(2).reply(500, 'boom')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')

      const tags = messagesAt(log, 'debug')
        .filter((line) => line.startsWith('retrying '))
        .map((line) => /\[([0-9a-f]{6})\]/.exec(line)?.[1])

      expect(tags).toHaveLength(2)
      expect(new Set(tags).size).toBe(1)
    })

    it('gives separate requests separate tags', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').times(2).reply(500, 'boom')
      nock(BASE_URL).get('/web/api/identities').reply(500, 'boom')
      const first = await captureRejection(client.getSystemId())

      nock(BASE_URL).get('/web/api/identities').times(3).reply(500, 'boom')
      const second = await captureRejection(client.getSystemId())

      const tagOf = (message: string): string => /\[([0-9a-f]{6})/.exec(message)?.[1] ?? ''
      expect(tagOf(first.message)).not.toBe(tagOf(second.message))
    })
  })

  describe('getSystemDevices', () => {
    it('extracts the partition and sensor ids, ignoring other relationships', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)

      await expect(client.getSystemDevices('7654321')).resolves.toEqual({
        partitionIds: ['1234567-127'],
        sensorIds: ['1234567-1', '1234567-2', '1234567-15', '1234567-16', '1234567-20'],
      })
    })

    it('reports no devices when the system lists none', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .get('/web/api/systems/systems/7654321')
        .reply(200, {
          data: {
            id: '7654321',
            type: 'systems/system',
            attributes: {},
            relationships: { partitions: { data: [] }, sensors: { data: [] } },
          },
        })

      await expect(client.getSystemDevices('7654321')).resolves.toEqual({
        partitionIds: [],
        sensorIds: [],
      })
    })

    // A partial answer, not an empty system: read as "no devices", it
    // unregistered every accessory and every automation built on them.
    it.each([
      ['no relationships at all', undefined],
      ['no sensor list', { partitions: { data: [] } }],
      ['a null sensor list', { partitions: { data: [] }, sensors: { data: null } }],
    ])('refuses a system that came back with %s', async (_label, relationships) => {
      const { client } = createClient()
      nock(BASE_URL)
        .get('/web/api/systems/systems/7654321')
        .reply(200, { data: { id: '7654321', type: 'systems/system', attributes: {}, relationships } })

      await expect(client.getSystemDevices('7654321')).rejects.toThrow(SystemUnavailableError)
    })

    /**
     * Read as fewer devices, a partial list removed the ones left out from
     * HomeKit, and a null entry threw a TypeError that stopped startup.
     */
    it.each([
      ['a null entry', [null]],
      ['an entry without an id', [{ type: 'devices/partition' }]],
      ['a value that is not a list', 'partitions'],
    ])('treats a partition list with %s as a partial answer', async (_label, data) => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, {
        data: {
          id: '7654321',
          type: 'systems/system',
          attributes: {},
          relationships: { partitions: { data }, sensors: { data: [] } },
        },
      })

      await expect(client.getSystemDevices('7654321')).rejects.toThrow(SystemUnavailableError)
    })

    it('accepts a relationship holding a single linkage rather than a list', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, {
        data: {
          id: '7654321',
          type: 'systems/system',
          attributes: {},
          relationships: {
            partitions: { data: { id: '1234567-127', type: 'devices/partition' } },
            sensors: { data: [] },
          },
        },
      })

      await expect(client.getSystemDevices('7654321')).resolves.toMatchObject({
        partitionIds: ['1234567-127'],
      })
    })
  })

  describe('getSensors', () => {
    /**
     * A malformed 200 threw a TypeError, which startup treats as a defect in
     * the plugin and does not retry. An Alarm.com answer it cannot read is
     * something that may clear, so it must be an Alarm.com error.
     */
    it.each([
      ['a body of null', 'null'],
      ['a data member that is not a list', '{"data":{"id":"1234567-1"}}'],
    ])('reports %s as an unreadable answer, not a crash', async (_label, body) => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, body)

      const error = await captureRejection(client.getSensors(['1234567-1']))

      expect(error).toBeInstanceOf(ApiParseError)
      // Not a lapsed session: the body was JSON, so signing in again would not help.
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
    })

    it('leaves out entries without an id or attributes', async () => {
      const { client } = createClient()
      const usable = { id: '1234567-1', type: 'devices/sensor', attributes: { state: 1 } }
      nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, {
        data: [usable, null, { id: '1234567-2' }, { attributes: { state: 1 } }],
      })

      await expect(client.getSensors(['1234567-1', '1234567-2'])).resolves.toEqual([usable])
    })

    it('splits 120 ids across three batched requests', async () => {
      const { client } = createClient()
      const batches: string[][] = []

      nock(BASE_URL)
        .get('/web/api/devices/sensors')
        .query(true)
        .times(3)
        .reply(200, (request: Request) => {
          batches.push(new URL(request.url).searchParams.getAll('ids[]'))
          return { data: [] }
        })

      await client.getSensors(idRange(120))

      expect(batches.map((batch) => batch.length)).toEqual([50, 50, 20])
      expect(batches.flat()).toEqual(idRange(120))
    })

    /** Alarm.com answers an oversized query string with a 404, not a useful error. */
    it.each([
      [MAX_IDS_PER_REQUEST, 1],
      [MAX_IDS_PER_REQUEST + 1, 2],
    ])('sends %i ids as %i request(s)', async (idCount, requestCount) => {
      const { client } = createClient()
      let seen = 0

      nock(BASE_URL)
        .get('/web/api/devices/sensors')
        .query(true)
        .times(requestCount)
        .reply(200, () => {
          seen++
          return { data: [] }
        })

      await client.getSensors(idRange(idCount))

      expect(seen).toBe(requestCount)
    })

    it('joins the batched responses into one list', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .get('/web/api/devices/sensors')
        .query(true)
        .reply(200, sensorsFixture)

      const sensors = await client.getSensors(['1234567-1', '1234567-2'])

      expect(sensors).toHaveLength(6)
      expect(fixtureAt(sensors, 0, 'sensors').attributes.description).toBe('Front Door')
    })

    it('makes no request at all for an empty id list', async () => {
      const { client } = createClient()

      await expect(client.getSensors([])).resolves.toEqual([])
      expect(nock.pendingMocks()).toEqual([])
    })

    it('copes with a batch that came back without a data member', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, {})

      await expect(client.getSensors(['1234567-1'])).resolves.toEqual([])
    })
  })

  describe('getPartitions', () => {
    it('reads the partition collection', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, partitionsFixture)

      const partitions = await client.getPartitions(['1234567-127'])

      expect(partitions).toHaveLength(1)
      expect(fixtureAt(partitions, 0, 'partitions').attributes.hasPermissionToChangeState).toBe(false)
    })
  })

  describe('commandPartition', () => {
    const partitionId = '1234567-127'
    const partitionResponse = { data: fixtureAt(partitionsFixture.data, 0, 'partitions') }

    // nock 15 hands the reply callback a Fetch Request. The body is the raw
    // text the client sent, whatever content type labelled it.
    async function captureCommandBody(
      run: (client: AlarmComClient) => Promise<unknown>,
      action: string,
    ): Promise<Record<string, unknown>> {
      const { client } = createClient()
      let body: Record<string, unknown> = {}

      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/${action}`)
        .reply(200, async (request: Request) => {
          body = JSON.parse(await request.text()) as Record<string, unknown>
          return partitionResponse
        })

      await run(client)
      return body
    }

    it('posts to the action endpoint and returns the updated partition', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(200, partitionResponse)

      const partition = await client.commandPartition(partitionId, 'armAway')

      expect(partition?.id).toBe(partitionId)
    })

    // Regression test for issue #65. Labelling the body application/vnd.api+json
    // — the value the Accept header uses — made Alarm.com answer 500 to every
    // arm and disarm while reads carried on working, because it replies in that
    // media type but has no reader for it. Measured against a live panel: the
    // same command is accepted as application/json and refused as vnd.api+json.
    it('labels the request body as JSON while still asking for JSON:API back', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .matchHeader('content-type', 'application/json; charset=UTF-8')
        .matchHeader('accept', 'application/vnd.api+json')
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(200, partitionResponse)

      await expect(client.commandPartition(partitionId, 'armAway')).resolves.toMatchObject({
        id: partitionId,
      })
    })

    /**
     * A command that never left cannot have reached the panel, and the user is
     * told so plainly instead of being asked to check whether it happened.
     */
    it('marks a command that failed before sending as not sent', async () => {
      const { client, sessionManager } = createClient()
      sessionManager.getSession.mockRejectedValue(new NetworkError('sign-in page timed out'))

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).toBeInstanceOf(CommandNotSentError)
      expect(error.cause).toBeInstanceOf(NetworkError)
    })

    it('leaves a failure after sending as it is', async () => {
      const { client } = createClient()
      nock(BASE_URL).post(`/web/api/devices/partitions/${partitionId}/armAway`).reply(504, 'gateway timeout')

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).not.toBeInstanceOf(CommandNotSentError)
    })

    // The 401 was a refusal, so only the replay counts, and it never left.
    it('marks a replay that could not sign in as not sent', async () => {
      const { client, sessionManager } = createClient()
      sessionManager.getSession
        .mockResolvedValueOnce(SESSION)
        .mockRejectedValueOnce(new NetworkError('sign-in page timed out'))
      nock(BASE_URL).post(`/web/api/devices/partitions/${partitionId}/armAway`).reply(401, '{"errors":["Unauthorized"]}')

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).toBeInstanceOf(CommandNotSentError)
    })

    it('re-authenticates once when a command hits a lapsed session', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(401, '{"errors":["Unauthorized"]}')
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(200, partitionResponse)

      await expect(client.commandPartition(partitionId, 'disarm')).resolves.toMatchObject({
        id: partitionId,
      })
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })

    /**
     * Alarm.com holds a command until the panel answers, so a 200 means it was
     * very likely carried out. A reply that cannot be read leaves that unknown,
     * which the caller reports as "no confirmation", never as "could not reach".
     */
    it('reports a 200 it cannot read as unreadable, not as a crash', async () => {
      const { client } = createClient()
      nock(BASE_URL).post(`/web/api/devices/partitions/${partitionId}/armAway`).reply(200, 'null')

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).toBeInstanceOf(ApiParseError)
    })

    // JSON:API puts what went wrong in `errors`. Such a reply was reported as "accepted".
    it('does not call a 200 that carries errors accepted', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(200, { errors: [{ status: '422', code: 422 }] })

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).toBeInstanceOf(ApiParseError)
    })

    it('accepts a 200 document without the partition, which nothing reads', async () => {
      const { client } = createClient()
      nock(BASE_URL).post(`/web/api/devices/partitions/${partitionId}/armAway`).reply(200, {})

      await expect(client.commandPartition(partitionId, 'armAway')).resolves.toBeUndefined()
    })

    it('always asks for a real command rather than a state poll', async () => {
      const body = await captureCommandBody(
        (client) => client.commandPartition(partitionId, 'armStay'),
        'armStay',
      )

      expect(body.statePollOnly).toBe(false)
    })

    it('sends the entry-delay and silent-arming flags explicitly when arming', async () => {
      const body = await captureCommandBody(
        (client) => client.commandPartition(partitionId, 'armStay'),
        'armStay',
      )

      expect(body).toEqual({ statePollOnly: false, noEntryDelay: false, silentArming: false })
    })

    it('omits both of those flags on a disarm, which has no use for them', async () => {
      const body = await captureCommandBody(
        (client) => client.commandPartition(partitionId, 'disarm'),
        'disarm',
      )

      expect(body).toEqual({ statePollOnly: false })
    })

    it('omits nightArming and forceBypass unless they were asked for', async () => {
      const body = await captureCommandBody(
        (client) => client.commandPartition(partitionId, 'armStay', {
          nightArming: false,
          forceBypass: false,
        }),
        'armStay',
      )

      expect(body).not.toHaveProperty('nightArming')
      expect(body).not.toHaveProperty('forceBypass')
    })

    it('includes nightArming and forceBypass when they were', async () => {
      const body = await captureCommandBody(
        (client) => client.commandPartition(partitionId, 'armStay', {
          nightArming: true,
          forceBypass: true,
        }),
        'armStay',
      )

      // The two arming modifiers HomeKit can express are conditional; the two it
      // cannot are always present and always false, which is what the observed
      // protocol expects.
      expect(body).toEqual({
        statePollOnly: false,
        noEntryDelay: false,
        silentArming: false,
        nightArming: true,
        forceBypass: true,
      })
    })

    it('escapes a partition id into the path', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .post('/web/api/devices/partitions/1234567%2F127/disarm')
        .reply(200, partitionResponse)

      await expect(client.commandPartition('1234567/127', 'disarm')).resolves.toBeDefined()
    })

    it('surfaces a permission failure rather than retrying it', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(403, '{"errors":["Forbidden"]}')

      await expect(client.commandPartition(partitionId, 'armAway')).rejects.toThrow(ForbiddenError)
    })

    // A read refused with a 403 may sign in again; a command never repeats on one.
    it('does not ask the keep-alive or sign in again after a 403', async () => {
      const { client, sessionManager } = createClient()
      sessionManager.touch.mockImplementation(() => {
        sessionManager.hasSession = false
        return Promise.resolve(false)
      })
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(403, '{"errors":["Forbidden"]}')

      await expect(client.commandPartition(partitionId, 'armAway')).rejects.toThrow(ForbiddenError)
      expect(sessionManager.touch).not.toHaveBeenCalled()
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
    })

    // A redirect is not proof the command was refused before it was acted on.
    it('does not repeat a command that was redirected', async () => {
      const { client, sessionManager } = createClient()
      const interceptor = nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armAway`)
        .reply(302, '', { Location: '/login' })

      const error = await captureRejection(client.commandPartition(partitionId, 'armAway'))

      expect(error).toBeInstanceOf(SessionRedirectedError)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.touch).not.toHaveBeenCalled()
      expect(interceptor.isDone()).toBe(true)
      expect(nock.pendingMocks()).toEqual([])
    })

    it('re-authenticates once when a command is rejected with a 401', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(401, '{"errors":["Unauthorized"]}')
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(200, partitionResponse)

      await expect(client.commandPartition(partitionId, 'disarm')).resolves.toMatchObject({
        id: partitionId,
      })
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
    })

    /**
     * A command is not idempotent, and an unparseable body is not a rejection.
     *
     * `ApiParseError` is only ever raised after `response.ok`, so an HTML
     * interstitial on a command means the panel very likely *accepted* it. A read
     * may safely replay on that signal; replaying a command would send a second
     * arm — a second exit-delay countdown for the user, or a second siren.
     */
    it('does not replay a command whose response was merely unparseable', async () => {
      const { client, sessionManager } = createClient()
      const interceptor = nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/armStay`)
        .reply(200, '<!DOCTYPE html><html><body>Sign in to Alarm.com</body></html>')

      const error = await captureRejection(client.commandPartition(partitionId, 'armStay'))

      expect(error).toBeInstanceOf(ApiParseError)
      expect(error.message).toMatch(/the session may have expired/)
      expect(error.message).not.toContain('?')
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(interceptor.isDone()).toBe(true)
      expect(nock.pendingMocks()).toEqual([])
    })

    it('surfaces a parse failure when re-authentication still returns HTML', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(401, '{"errors":["Unauthorized"]}')
      nock(BASE_URL)
        .post(`/web/api/devices/partitions/${partitionId}/disarm`)
        .reply(200, '<!DOCTYPE html><html><body>Sign in to Alarm.com</body></html>')

      const error = await captureRejection(client.commandPartition(partitionId, 'disarm'))

      expect(error).toBeInstanceOf(ApiParseError)
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
    })
  })

  describe('getEventStreamToken', () => {
    it('reads the flat object this one endpoint returns', async () => {
      const { client } = createClient()
      nock(BASE_URL)
        .get('/web/api/websockets/token')
        .reply(200, {
          value: 'stream-token',
          metaData: { endpoint: 'wss://webskt.alarm.com:8443' },
        })

      await expect(client.getEventStreamToken()).resolves.toEqual({
        token: 'stream-token',
        endpoint: 'wss://webskt.alarm.com:8443',
      })
    })

    it('omits the endpoint when Alarm.com does not name one', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, { value: 'stream-token' })

      await expect(client.getEventStreamToken()).resolves.toEqual({ token: 'stream-token' })
    })

    it('omits the endpoint when the metadata carries no endpoint', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, { value: 'stream-token', metaData: {} })

      await expect(client.getEventStreamToken()).resolves.toEqual({ token: 'stream-token' })
    })

    /**
     * The stream gives a refresh a single short attempt and retries on its own
     * schedule, because its token is about to run out.
     */
    it('makes only the attempts it is asked for', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(500, 'boom')
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, { value: 'stream-token' })

      await expect(client.getEventStreamToken({ maxAttempts: 1 })).rejects.toThrow(ApiResponseError)
      await expect(client.getEventStreamToken()).resolves.toEqual({ token: 'stream-token' })
    })

    it('gives up on an attempt after the timeout it is asked for', async () => {
      const { client } = createClient()
      // An empty body, as in the transport's own timeout tests: aborting a delayed
      // body that is already queued races an assertion inside the interceptor.
      nock(BASE_URL).get('/web/api/websockets/token').delay(500).reply(200, '')

      await expect(client.getEventStreamToken({ timeoutMs: 20, maxAttempts: 1 })).rejects.toThrow(TimeoutError)
    })

    it('retries as usual when not told otherwise', async () => {
      jest.spyOn(retry, 'sleep').mockResolvedValue(undefined)
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(500, 'boom')
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, { value: 'stream-token' })

      await expect(client.getEventStreamToken()).resolves.toEqual({ token: 'stream-token' })
    })

    it('complains when no token came back', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, {})

      await expect(client.getEventStreamToken()).rejects.toThrow(ApiParseError)
    })

    it.each([['null'], ['{"value":42}']])('complains when the answer is %s', async (body) => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, body)

      await expect(client.getEventStreamToken()).rejects.toThrow(ApiParseError)
    })
  })

  describe('a lapsed session', () => {
    it('is re-established once and the request retried', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(401, '{"errors":["Unauthorized"]}')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })

    // Only that session: a newer one may already have replaced it.
    it('discards only the session the request was refused with', async () => {
      const { client, sessionManager } = createClient()
      const replacement = { ...SESSION, ajaxKey: 'replacement' }
      sessionManager.getSession.mockResolvedValueOnce(SESSION).mockResolvedValueOnce(replacement)
      nock(BASE_URL).get('/web/api/identities').reply(401, '{"errors":["Unauthorized"]}')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await client.getSystemId()

      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate.mock.calls[0]?.[0]).toBe(SESSION)
    })

    /**
     * Regression. Alarm.com announces a lapsed session two ways: a 401, and an
     * HTTP 200 carrying the HTML login page. Only the 401 invalidated the
     * session, so the HTML case kept replaying dead cookies until the auth
     * interval elapsed, turning a one-request recovery into minutes of failing
     * polls.
     */
    it('is re-established when the lapse arrives as an HTML login page', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .get('/web/api/identities')
        .reply(200, '<!DOCTYPE html><html><body>Sign in to Alarm.com</body></html>')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })

    /** What the keep-alive does when it finds the session gone: drops it, and says so. */
    function keepAliveFindsSessionGone(sessionManager: SessionManagerStub): void {
      sessionManager.touch.mockImplementation(() => {
        sessionManager.hasSession = false
        return Promise.resolve(false)
      })
    }

    /**
     * A redirect is how Alarm.com sends a client whose session has ended to its
     * sign-in page; the keep-alive already reads it that way. A read treated it
     * as a hard failure, so polls failed until the next keep-alive noticed.
     */
    it('is re-established once when a read is redirected and the keep-alive finds the session gone', async () => {
      const { client, sessionManager, log } = createClient()
      keepAliveFindsSessionGone(sessionManager)
      nock(BASE_URL).get('/web/api/identities').reply(302, '', { Location: '/login?ReturnUrl=%2fweb%2fapi%2fidentities' })
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(sessionManager.touch).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
      // Recovery leaves a record of where the redirect pointed, and nothing of its query.
      const debug = messagesAt(log, 'debug').join('\n')
      expect(debug).toContain('redirected https://www.alarm.com/web/api/identities to /login')
      expect(debug).not.toContain('ReturnUrl')
    })

    /**
     * Alarm.com also redirects for reasons that have nothing to do with the
     * session, such as maintenance. Signing in is what it polices, so a session
     * the keep-alive still vouches for is kept.
     */
    it('keeps a session the keep-alive says is alive, and does not sign in', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(302, '', { Location: '/maintenance' })

      await expect(client.getSystemId()).rejects.toThrow(SessionRedirectedError)
      expect(sessionManager.touch).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
    })

    it('keeps the session when the keep-alive cannot tell', async () => {
      const { client, sessionManager } = createClient()
      sessionManager.touch.mockResolvedValue(false)
      nock(BASE_URL).get('/web/api/identities').reply(302, '', { Location: '/login' })

      await expect(client.getSystemId()).rejects.toThrow(SessionRedirectedError)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
    })

    /**
     * Regression. Alarm.com refused a session with a 403 on every read until
     * the plugin signed in again, and the first read on the new session
     * worked. Reads failed for up to the auth interval, because a 403 was
     * never taken for the end of a session.
     */
    it('is re-established once when a read is refused with a 403 and so is the keep-alive', async () => {
      const { client, sessionManager } = createClient()
      keepAliveFindsSessionGone(sessionManager)
      nock(BASE_URL).get('/web/api/identities').reply(403, '{"errors":["Forbidden"]}')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(sessionManager.touch).toHaveBeenCalledTimes(1)
      expect(sessionManager.touch).toHaveBeenCalledWith({ shouldTreatRefusalAsGone: true })
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate.mock.calls[0]?.[0]).toBe(SESSION)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })

    // Alarm.com also hands out 403s that clear on their own.
    it('keeps a session the keep-alive vouches for after a 403, and does not sign in', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL).get('/web/api/identities').reply(403, '{"errors":["Forbidden"]}')

      await expect(client.getSystemId()).rejects.toThrow(ForbiddenError)
      expect(sessionManager.touch).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
    })

    /**
     * Another request signed in again while this one was out. Probing would
     * vouch for the new session and fail this read, although the new session
     * would answer it.
     */
    it('repeats a read refused on a session already replaced, without asking the keep-alive', async () => {
      const { client, sessionManager } = createClient()
      const replacement = { ...SESSION, ajaxKey: 'replacement' }
      sessionManager.getSession.mockResolvedValueOnce(SESSION).mockResolvedValueOnce(replacement)
      sessionManager.isCurrent.mockImplementation((session: unknown) => session === replacement)
      nock(BASE_URL).get('/web/api/identities').reply(403, '{"errors":["Forbidden"]}')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(sessionManager.touch).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })

    it('does not sign in a second time when the new session is refused too', async () => {
      const { client, sessionManager } = createClient()
      keepAliveFindsSessionGone(sessionManager)
      nock(BASE_URL).get('/web/api/identities').times(2).reply(403, '{"errors":["Forbidden"]}')

      await expect(client.getSystemId()).rejects.toThrow(ForbiddenError)
      expect(sessionManager.touch).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
      expect(nock.pendingMocks()).toEqual([])
    })

    it('names where the redirect pointed, without its query string', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities')
        .reply(302, '', { Location: '/login?ReturnUrl=%2fweb%2fapi%2fidentities' })

      const error = await captureRejection(client.getSystemId())

      expect(error).toBeInstanceOf(SessionRedirectedError)
      expect(error.message).toMatch(/^Alarm\.com redirected https:\/\/www\.alarm\.com\/web\/api\/identities to \/login \[/)
      expect(error.message).not.toContain('ReturnUrl')
    })

    it('names the host when a redirect leaves the one the request went to', async () => {
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities')
        .reply(302, '', { Location: 'https://maintenance.example.com/down?from=alarm' })

      const error = await captureRejection(client.getSystemId())

      expect(error.message).toContain('to https://maintenance.example.com/down [')
      expect(error.message).not.toContain('from=alarm')
    })

    it('does not multiply re-logins when the HTML login page persists', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .get('/web/api/identities')
        .times(2)
        .reply(200, '<!DOCTYPE html><html><body>Sign in to Alarm.com</body></html>')

      await expect(client.getSystemId()).rejects.toThrow(ApiParseError)
      expect(sessionManager.invalidate).toHaveBeenCalledTimes(1)
      expect(sessionManager.getSession).toHaveBeenCalledTimes(2)
    })
  })

  /**
   * With a trust cookie Alarm.com does not honour, sign-in can succeed while
   * the API answers 409 on every route past `identities`. Signing in again
   * with the same cookie gets the same answer, so sign-in stops for good.
   */
  describe('a two-factor refusal from the API', () => {
    it('stops sign-in rather than recovering the session', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL)
        .get('/web/api/systems/systems/7654321')
        .reply(409, '{"errors":["TwoFactorAuthenticationRequired"]}')

      const error = await captureRejection(client.getSystemDevices('7654321'))

      expect(error).toBeInstanceOf(TwoFactorRequiredError)
      expect(sessionManager.stopSigningIn).toHaveBeenCalledWith(error)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
    })

    it('leaves an ordinary conflict alone', async () => {
      const { client, sessionManager } = createClient()
      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(409, '{"errors":["Conflict"]}')

      await expect(client.getSystemDevices('7654321')).rejects.toBeDefined()

      expect(sessionManager.stopSigningIn).not.toHaveBeenCalled()
    })
  })

  /**
   * Signing in has its own growing gap in the session manager. Retrying a
   * failed sign-in here as well made every failed request three sign-in
   * attempts, during exactly the outage where Alarm.com is least forgiving.
   */
  describe('a failed sign-in', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('is not retried within the request', async () => {
      const wait = jest.spyOn(retry, 'sleep').mockResolvedValue(undefined)
      const { client, sessionManager } = createClient()
      sessionManager.getSession.mockRejectedValue(new NetworkError('sign-in page timed out'))

      await expect(client.getSystemId()).rejects.toThrow('sign-in page timed out')

      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
      expect(wait).not.toHaveBeenCalled()
    })

    // A 401 on the sign-in page reads as a lapsed session; recovering from it
    // would sign in a second time inside the same request.
    it('is not taken for a lapsed session and recovered', async () => {
      const { client, sessionManager } = createClient()
      sessionManager.getSession.mockRejectedValue(new SessionExpiredError('sign-in page answered 401'))

      await expect(client.getSystemId()).rejects.toThrow('sign-in page answered 401')

      expect(sessionManager.getSession).toHaveBeenCalledTimes(1)
      expect(sessionManager.invalidate).not.toHaveBeenCalled()
    })

    it('does not stop the same error type from the request itself being retried', async () => {
      jest.spyOn(retry, 'sleep').mockResolvedValue(undefined)
      const { client } = createClient()
      nock(BASE_URL).get('/web/api/identities').replyWithError('socket hang up')
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
    })
  })

  describe('rate limiting', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('honours Retry-After from a 429 before retrying', async () => {
      const wait = jest.spyOn(retry, 'sleep').mockResolvedValue(undefined)
      const { client } = createClient()
      nock(BASE_URL)
        .get('/web/api/identities')
        .reply(429, 'slow down', { 'Retry-After': '7' })
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

      await expect(client.getSystemId()).resolves.toBe('7654321')
      expect(wait).toHaveBeenCalledWith(7_000, undefined)
    })
  })

  describe('getStatus', () => {
    it('reports the state of each resilience layer', () => {
      const { client } = createClient()

      expect(client.getStatus()).toMatchObject({
        circuitBreaker: { state: 'CLOSED' },
        rateLimiter: { remaining: expect.any(Number) },
        hasSession: true,
      })
    })
  })

  describe('circuit breaker logging', () => {
    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('warns when sustained failures open the breaker', async () => {
      jest.spyOn(retry, 'sleep').mockResolvedValue(undefined)
      const log = createRecordingLogger()
      const breaker = new CircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1_000,
        successesToClose: 1,
        halfOpenProbes: 1,
        failureWindowMs: 60_000,
        // Off, so this test's back-to-back retries count individually. Coalescing
        // is what stops one failing request being read as several, and it is
        // asserted in the breaker's own suite.
        failureCoalesceMs: 0,
      })
      const sessionManager: SessionManagerStub = {
        getSession: jest.fn().mockResolvedValue(SESSION),
        invalidate: jest.fn(),
        stopSigningIn: jest.fn(),
        touch: jest.fn().mockResolvedValue(true),
        isCurrent: jest.fn().mockReturnValue(true),
        hasSession: true,
      }
      const client = new AlarmComClient({
        sessionManager: sessionManager as unknown as SessionManager,
        log,
        circuitBreaker: breaker,
        rateLimiter: new RateLimiter({ minIntervalMs: 0, maxRequests: 10_000, windowMs: 1_000 }),
      })

      nock(BASE_URL).get('/web/api/identities').times(10).reply(500, 'unavailable')

      await expect(client.getSystemId()).rejects.toThrow()

      expect(messagesAt(log, 'warn')).toContain('Alarm.com requests failing (Circuit Breaker CLOSED -> OPEN)')
    })

    /**
     * Only the edges into and out of "unavailable" are loud.
     *
     * During an outage the breaker necessarily flaps OPEN -> HALF_OPEN -> OPEN
     * once per poll cycle as the cooldown elapses and the probe fails. Logging
     * each of those at info and warn was 2,880 lines a day, arriving in the log an
     * operator is reading to understand the outage.
     */
    it('reports the outage and the recovery, and keeps the probe churn quiet', async () => {
      jest.useFakeTimers()
      const log = createRecordingLogger()
      const breaker = new CircuitBreaker({
        failureThreshold: 2,
        resetTimeoutMs: 1_000,
        successesToClose: 1,
        halfOpenProbes: 1,
        failureWindowMs: 60_000,
        failureCoalesceMs: 0,
      })
      const sessionManager: SessionManagerStub = {
        getSession: jest.fn().mockResolvedValue(SESSION),
        invalidate: jest.fn(),
        stopSigningIn: jest.fn(),
        touch: jest.fn().mockResolvedValue(true),
        isCurrent: jest.fn().mockReturnValue(true),
        hasSession: true,
      }
      new AlarmComClient({
        sessionManager: sessionManager as unknown as SessionManager,
        log,
        circuitBreaker: breaker,
        rateLimiter: new RateLimiter({ minIntervalMs: 0, maxRequests: 10_000, windowMs: 1_000 }),
      })

      breaker.recordFailure()
      breaker.recordFailure()
      expect(messagesAt(log, 'warn')).toEqual([
        'Alarm.com requests failing (Circuit Breaker CLOSED -> OPEN)',
      ])

      // Two failed probe cycles: each moves OPEN -> HALF_OPEN -> OPEN, and neither
      // says anything the first warning did not.
      for (let cycle = 0; cycle < 2; cycle++) {
        jest.advanceTimersByTime(1_000)
        expect(breaker.canRequest()).toBe(true)
        await expect(breaker.execute(() => Promise.reject(new Error('still down'))))
          .rejects.toThrow('still down')
      }

      expect(messagesAt(log, 'warn')).toHaveLength(1)
      expect(messagesAt(log, 'info')).toEqual([])
      expect(messagesAt(log, 'debug').join('\n')).toContain('Circuit Breaker OPEN -> HALF_OPEN')

      jest.advanceTimersByTime(1_000)
      expect(breaker.canRequest()).toBe(true)
      await expect(breaker.execute(() => Promise.resolve('ok'))).resolves.toBe('ok')

      expect(messagesAt(log, 'info')).toEqual([
        'Alarm.com requests successful (Circuit Breaker HALF_OPEN -> CLOSED)',
      ])

      jest.useRealTimers()
    })
  })
})
