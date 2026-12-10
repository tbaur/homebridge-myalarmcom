/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * An outage left every tile showing its last value with no fault, however long
 * it lasted, so "disarmed" or "no smoke" from hours ago looked like the real
 * thing. These tests drive polls through a real platform until the last good
 * read is older than the limit, and back.
 *
 * Only `setInterval` is faked, so a poll can be fired on demand. The clock is
 * moved by offsetting `Date.now` rather than faking it, because the rate limiter
 * paces by comparing real timestamps.
 */

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

import nock from 'nock'
import { Characteristic, HAPStatus, Service } from '@homebridge/hap-nodejs'
import { MyAlarmComPlatform } from '../../src/platform'
import { BASE_URL } from '../../src/settings'
import type { MyAlarmComPlatformConfig } from '../../src/types/config'
import {
  createHomebridgeLogging,
  FakeHomebridgeApi,
  waitFor,
  type RecordingLogging,
} from '../helpers/homekit'
import identitiesFixture from '../fixtures/identities.json'
import partitionsFixture from '../fixtures/partitions.json'
import sensorsFixture from '../fixtures/sensors.json'
import systemFixture from '../fixtures/system.json'

const POLL_INTERVAL_SEC = 60

const CONFIG: MyAlarmComPlatformConfig = {
  platform: 'MyAlarmCom',
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
  useEventStream: false,
  pollIntervalSeconds: POLL_INTERVAL_SEC,
  // Failed polls are logged at debug, which is dropped entirely when this is off.
  debug: true,
}

const LOGIN_PAGE_HTML = ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION', '__PREVIOUSPAGE']
  .map((name) => `<input type="hidden" name="${name}" value="${name}-value" />`)
  .join('\n')

const MINUTE_MS = 60_000

describe('state that has gone unread too long', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging
  /** While true, every device read is refused. */
  let isFailing: boolean
  /** The status a refused read answers with. */
  let failStatus: number
  /** Sensor ids Alarm.com leaves out of an otherwise good answer. */
  let omittedSensorIds: string[]
  /** Added to the real clock, to move time forward without waiting. */
  let clockOffsetMs: number

  function intercept(): void {
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)
    nock(BASE_URL).persist().get('/web/api/devices/partitions').query(true)
      .reply(() => (isFailing ? [failStatus, 'refused'] : [200, partitionsFixture]))
    nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
      .reply(() => (isFailing ? [failStatus, 'refused'] : [200, {
        data: sensorsFixture.data.filter((sensor) => !omittedSensorIds.includes(sensor.id)),
      }]))
  }

  /** Answer every later sign-in, for a test that moves the clock past the session's life. */
  function interceptSignInAgain(): void {
    nock(BASE_URL).persist().get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).persist().post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
  }

  async function launch(overrides: Partial<MyAlarmComPlatformConfig> = {}): Promise<MyAlarmComPlatform> {
    jest.useFakeTimers({
      doNotFake: [
        'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate',
        'nextTick', 'queueMicrotask', 'Date', 'performance',
      ],
    })
    const realNow = Date.now.bind(Date)
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)

    const platform = new MyAlarmComPlatform(log, { ...CONFIG, ...overrides }, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready')),
      { description: 'the platform to reach Ready' },
    )
    return platform
  }

  /** Fire the poll timer until a condition holds; a tick is skipped while one is in flight. */
  async function pollUntil(
    predicate: () => boolean,
    description: string,
    intervalSec = POLL_INTERVAL_SEC,
  ): Promise<void> {
    const deadline = performance.now() + 5_000
    while (!predicate()) {
      if (performance.now() > deadline) {
        throw new Error(`Timed out polling for ${description}`)
      }
      jest.advanceTimersByTime(intervalSec * 1_000)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  /** The published service of a given type, optionally on a named accessory. */
  function published(type: typeof Service.SecuritySystem, displayName?: string): Service {
    for (const accessory of api.registered) {
      const service = accessory.getService(type)
      if (service && (displayName === undefined || accessory.displayName === displayName)) {
        return service
      }
    }
    throw new Error(`No ${displayName ?? 'matching'} service was published`)
  }

  const panel = (): Service => published(Service.SecuritySystem)
  const frontDoor = (): Service => published(Service.ContactSensor, 'Front Door')
  const readFrontDoor = (): Promise<unknown> =>
    frontDoor().getCharacteristic(Characteristic.ContactSensorState).handleGetRequest()
  const readPanel = (): Promise<unknown> =>
    panel().getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest()

  const staleWarnings = (): string[] => log.warnings.filter((message) => (
    message === 'Alarm.com cloud connectivity lost' || message.includes('has not returned')
  ))
  const failedPolls = (): number => log.debugMessages.filter((message) => message.includes('Poll failed')).length

  beforeEach(() => {
    nock.cleanAll()
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    isFailing = false
    failStatus = 403
    omittedSensorIds = []
    clockOffsetMs = 0
    intercept()
  })

  afterEach(() => {
    api.emit('shutdown')
    jest.useRealTimers()
    jest.restoreAllMocks()
    nock.cleanAll()
  })

  /**
   * A 404 will not clear on its own, so it is reported at error. Its message
   * carries a request tag that differs every time, so comparing messages
   * reported it again on every poll, and again whenever an hourly rediscovery
   * hit it.
   */
  it('reports a lasting failure at error once, however it is reached', async () => {
    const reported = (): string[] => [...log.errors, ...log.debugMessages]
      .filter((message) => /^(Poll|Rediscovery) failed: /.test(message))
    await launch()
    failStatus = 404
    isFailing = true
    nock(BASE_URL).persist().get('/web/api/systems/systems/7654321').reply(404, 'not found')
    // The clock jump below outlives the session, so the rediscovery signs in again first.
    interceptSignInAgain()

    await pollUntil(() => reported().length >= 3, 'three failed polls')
    clockOffsetMs = 61 * MINUTE_MS
    await pollUntil(() => reported().some((message) => message.startsWith('Rediscovery failed')), 'a failed rediscovery')
    const before = reported().length
    await pollUntil(() => reported().length > before, 'a failed poll after the rediscovery')

    expect(log.debugMessages).toContainEqual(expect.stringMatching(/^Rediscovery failed: Alarm\.com returned 404 /))
    expect(log.errors.filter((message) => message.includes(' failed: '))).toEqual([
      expect.stringMatching(/^Poll failed: Alarm\.com returned 404 /),
    ])
  })

  it('does not call a short outage stale', async () => {
    await launch()
    isFailing = true
    clockOffsetMs = 2 * MINUTE_MS

    await pollUntil(() => failedPolls() > 0, 'a failed poll')

    expect(staleWarnings()).toEqual([])
    await expect(panel().getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
      .resolves.toBeDefined()
  })

  /**
   * Regression. Alarm.com refused a session with a 403 on every read, and the
   * keep-alive did not confirm it, until the session aged out and the plugin
   * signed in again. Reads failed for up to the auth interval, long enough to
   * report the cloud offline, and the first read on the new session worked.
   */
  describe('a session Alarm.com refuses with a 403', () => {
    /** Requests seen since the first session started being refused. */
    interface RefusalCounts {
      signIns: number
      keepAliveRefusals: number
      readsOnNewSession: number
    }

    /**
     * From now on, refuse the session the plugin signed in with, on every read
     * and on the keep-alive, and answer a sign-in with a new session that works.
     */
    function refuseTheFirstSession(): RefusalCounts {
      const counts: RefusalCounts = { signIns: 0, keepAliveRefusals: 0, readsOnNewSession: 0 }
      const isOnFirstSession = (request: Request): boolean =>
        (request.headers.get('cookie') ?? '').includes('ASP.NET_SessionId=session-value')
      nock.cleanAll()
      nock(BASE_URL).persist().get('/login').reply(200, LOGIN_PAGE_HTML)
      nock(BASE_URL).persist().post('/web/Default.aspx').reply(() => {
        counts.signIns++
        return [302, '', [
          'Set-Cookie', 'ASP.NET_SessionId=session-two; path=/; HttpOnly',
          'Set-Cookie', 'afg=csrf-two; path=/',
        ]]
      })
      nock(BASE_URL).persist().get('/web/KeepAlive.aspx').reply((request: Request) => {
        if (isOnFirstSession(request)) {
          counts.keepAliveRefusals++
          return [403, 'refused']
        }
        return [200, '{"status":200}']
      })
      for (const [path, fixture] of [
        ['/web/api/devices/partitions', partitionsFixture],
        ['/web/api/devices/sensors', sensorsFixture],
      ] as const) {
        nock(BASE_URL).persist().get(path).query(true).reply((request: Request) => {
          if (isOnFirstSession(request)) {
            return [403, 'refused']
          }
          counts.readsOnNewSession++
          return [200, fixture]
        })
      }
      return counts
    }

    // Kept fresh well past the login floor, so only the refusal can make the plugin sign in.
    const LONG_SESSION: Partial<MyAlarmComPlatformConfig> = { authIntervalMinutes: 60 }

    it('signs in again at the first read once the login floor has passed', async () => {
      await launch(LONG_SESSION)
      const counts = refuseTheFirstSession()
      clockOffsetMs = 11 * MINUTE_MS

      await pollUntil(() => counts.readsOnNewSession >= 2, 'a poll on the new session')

      expect(counts.signIns).toBe(1)
      expect(counts.keepAliveRefusals).toBe(1)
      expect(failedPolls()).toBe(0)
      expect(staleWarnings()).toEqual([])
      expect(log.warnings.filter((message) => message.includes('Circuit Breaker'))).toEqual([])
      await expect(readFrontDoor()).resolves.toBeDefined()
    })

    /**
     * Dropping the session inside the floor left nothing to read with, so
     * every poll failed until the floor passed, even if the refusal cleared.
     */
    it('keeps the session inside the login floor, then signs in once it passes', async () => {
      await launch(LONG_SESSION)
      const counts = refuseTheFirstSession()
      clockOffsetMs = 3 * MINUTE_MS

      await pollUntil(() => failedPolls() > 0, 'a refused poll')

      expect(counts.signIns).toBe(0)
      expect(counts.keepAliveRefusals).toBeGreaterThan(0)
      expect(log.debugMessages).toContainEqual(expect.stringMatching(/^Poll failed: Alarm\.com returned 403 /))
      expect(log.debugMessages.join('\n')).not.toMatch(/deferred for another/)

      clockOffsetMs = 11 * MINUTE_MS
      await pollUntil(() => counts.readsOnNewSession >= 2, 'a poll on the new session')

      expect(counts.signIns).toBe(1)
    })
  })

  it('answers "No Response" and warns once, then recovers on the next good read', async () => {
    await launch()
    isFailing = true
    clockOffsetMs = 6 * MINUTE_MS

    await pollUntil(() => staleWarnings().length > 0, 'the stale warning')

    // No cause on the line itself; the 403 is on the debug line.
    expect(staleWarnings()).toEqual(['Alarm.com cloud connectivity lost'])
    expect(log.debugMessages).toContainEqual(expect.stringMatching(/^Poll failed: Alarm\.com returned 403 /))
    await expect(readPanel()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(readFrontDoor()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(panel().getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.GENERAL_FAULT)

    // Another failed poll does not repeat the warning.
    clockOffsetMs = 8 * MINUTE_MS
    const failedBefore = failedPolls()
    await pollUntil(() => failedPolls() > failedBefore, 'another failed poll')
    expect(staleWarnings()).toHaveLength(1)

    isFailing = false
    await pollUntil(() => log.infoMessages.includes('Alarm.com cloud connectivity restored'), 'recovery')

    await expect(panel().getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
      .resolves.toBeDefined()
    expect(panel().getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.NO_FAULT)
  })

  // A long poll interval the user chose must not make a quiet house stale between polls.
  it('waits twice the poll interval when that is longer than the minimum', async () => {
    await launch({ pollIntervalSeconds: 300 })
    isFailing = true

    clockOffsetMs = 7 * MINUTE_MS
    await pollUntil(() => failedPolls() > 0, 'a failed poll', 300)
    expect(staleWarnings()).toEqual([])

    clockOffsetMs = 11 * MINUTE_MS
    await pollUntil(() => staleWarnings().length > 0, 'the stale warning', 300)
    await expect(readPanel()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  /**
   * A 200 that leaves a device out is not an error, so nothing failed. That
   * device's last reading still grows old, and it alone goes stale.
   */
  it('marks only the device Alarm.com keeps leaving out', async () => {
    const platform = await launch()
    omittedSensorIds = ['1234567-1']
    clockOffsetMs = 6 * MINUTE_MS

    await pollUntil(() => staleWarnings().length > 0, 'the stale warning')

    expect(staleWarnings()).toEqual(['Alarm.com has not returned "Front Door" for 6 minutes'])
    await expect(readFrontDoor()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(readPanel()).resolves.toBeDefined()

    // A targeted read clears it at once, without waiting for the next poll.
    omittedSensorIds = []
    platform.requestDeviceRefresh('1234567-1')
    await waitFor(
      () => log.infoMessages.includes('Alarm.com returns every device again'),
      { description: 'recovery from the targeted read' },
    )
    await expect(readFrontDoor()).resolves.toBeDefined()
    expect(log.infoMessages).not.toContain('Alarm.com cloud connectivity restored')
  })

  // Otherwise the log's last word stays "lost" while polling works again.
  it('says connectivity is restored, and names a device still left out', async () => {
    await launch()
    isFailing = true
    clockOffsetMs = 6 * MINUTE_MS
    await pollUntil(() => staleWarnings().length > 0, 'the connectivity warning')

    isFailing = false
    omittedSensorIds = ['1234567-1']
    clockOffsetMs = 8 * MINUTE_MS
    await pollUntil(() => log.infoMessages.includes('Alarm.com cloud connectivity restored'), 'recovery')

    expect(staleWarnings()).toEqual([
      'Alarm.com cloud connectivity lost',
      'Alarm.com has not returned "Front Door" for 8 minutes',
    ])
    await expect(readPanel()).resolves.toBeDefined()

    omittedSensorIds = []
    await pollUntil(() => log.infoMessages.includes('Alarm.com returns every device again'), 'the last device')
  })

  // Losing the rest of the devices is the outage itself, even after one went missing first.
  it('says connectivity was lost when the rest go stale after one device did', async () => {
    await launch()
    omittedSensorIds = ['1234567-1']
    clockOffsetMs = 6 * MINUTE_MS
    await pollUntil(() => staleWarnings().length > 0, 'the first stale warning')

    isFailing = true
    clockOffsetMs = 12 * MINUTE_MS
    await pollUntil(() => staleWarnings().length > 1, 'the connectivity warning')

    expect(staleWarnings()).toEqual([
      'Alarm.com has not returned "Front Door" for 6 minutes',
      'Alarm.com cloud connectivity lost',
    ])

    isFailing = false
    omittedSensorIds = []
    // The clock jump outlives the session, so recovery signs in again first.
    interceptSignInAgain()
    await pollUntil(() => log.infoMessages.includes('Alarm.com cloud connectivity restored'), 'recovery')
  })

  /**
   * Startup read the panel, then stopped for good on the sensors. Nothing will
   * read the panel again in this process, so its one reading must not stand
   * as current for as long as Homebridge runs.
   */
  it('marks what startup did read as stale when startup stops for good', async () => {
    nock.cleanAll()
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, partitionsFixture)
    nock(BASE_URL).get('/web/api/devices/sensors').query(true)
      .reply(409, '{"errors":["TwoFactorAuthenticationRequired"]}')

    new MyAlarmComPlatform(log, CONFIG, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(
      () => log.errors.some((message) => message.includes('will not be retried')),
      { description: 'startup to stop' },
    )

    await expect(readPanel()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(panel().getCharacteristic(Characteristic.StatusFault).value)
      .toBe(Characteristic.StatusFault.GENERAL_FAULT)
  })
})
