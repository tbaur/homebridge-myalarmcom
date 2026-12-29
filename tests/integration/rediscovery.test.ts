/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Periodic re-enumeration of the account, which is what notices a sensor being
 * added or removed at the panel. Polling on its own only refreshes devices
 * already known, so without this a deleted device keeps its HomeKit tile until
 * Homebridge restarts.
 *
 * Rediscovery is due on elapsed wall-clock time. Rather than fake the clock,
 * which deadlocks the rate limiter, this suite shortens the interval to less
 * than a second and lets real time pass. It lives apart from the other
 * integration tests because that shortened interval would make rediscovery due
 * during theirs.
 */

const SHORT_REDISCOVERY_MS = 800

jest.mock('../../src/settings', () => ({
  ...jest.requireActual<typeof import('../../src/settings')>('../../src/settings'),
  REDISCOVERY_INTERVAL_MS: SHORT_REDISCOVERY_MS,
  // A removal of several devices is confirmed by the next pass, not 15 minutes on.
  REMOVAL_CONFIRM_MS: SHORT_REDISCOVERY_MS,
}))

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

import nock from 'nock'
import { MyAlarmComPlatform } from '../../src/platform'
import { BASE_URL } from '../../src/settings'
import type { MyAlarmComPlatformConfig } from '../../src/types/config'
import {
  createHomebridgeLogging,
  FakeHomebridgeApi,
  waitFor,
  type RecordingLogging,
} from '../helpers/homekit'
import { expectOneMessage } from '../helpers/logger'
import identitiesFixture from '../fixtures/identities.json'
import partitionsFixture from '../fixtures/partitions.json'
import sensorsFixture from '../fixtures/sensors.json'
import systemFixture from '../fixtures/system.json'

const CONFIG: MyAlarmComPlatformConfig = {
  platform: 'MyAlarmCom',
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
  useEventStream: false,
}

const LOGIN_PAGE_HTML = ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION', '__PREVIOUSPAGE']
  .map((name) => `<input type="hidden" name="${name}" value="${name}-value" />`)
  .join('\n')

const FRONT_DOOR = '1234567-1'
const SYSTEM_PATH = '/web/api/systems/systems/7654321'

/** The account with one sensor deleted at the panel. */
const SYSTEM_WITHOUT_FRONT_DOOR = {
  data: {
    ...systemFixture.data,
    relationships: {
      ...systemFixture.data.relationships,
      sensors: {
        data: systemFixture.data.relationships.sensors.data.filter((s) => s.id !== FRONT_DOOR),
      },
    },
  },
}

describe('re-enumerating the account while running', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging
  let sensorReads: string[][]
  /** Per-id attribute overrides applied by the persistent sensor interceptor. */
  let sensorAttributeOverrides: Record<string, Record<string, unknown>>

  function requestedIds(request: Request): string[] {
    return new URL(request.url).searchParams.getAll('ids[]')
  }

  function interceptSignInAndDevices(): void {
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)

    nock(BASE_URL)
      .persist()
      .get('/web/api/devices/partitions')
      .query(true)
      .reply(200, (request: Request) => ({
        data: partitionsFixture.data.filter((p) => requestedIds(request).includes(p.id)),
      }))

    nock(BASE_URL)
      .persist()
      .get('/web/api/devices/sensors')
      .query(true)
      .reply(200, (request: Request) => {
        const ids = requestedIds(request)
        sensorReads.push(ids)
        return {
          data: sensorsFixture.data
            .filter((sensor) => ids.includes(sensor.id))
            .map((sensor) => {
              const overrides = sensorAttributeOverrides[sensor.id]
              if (!overrides) {
                return sensor
              }
              return {
                ...sensor,
                attributes: {
                  ...sensor.attributes,
                  ...overrides,
                },
              }
            }),
        }
      })
  }

  async function launch(overrides: Partial<MyAlarmComPlatformConfig> = {}): Promise<void> {
    // Installed before the platform starts, so the poll interval it schedules
    // is the faked one. Everything else, the clock included, stays real.
    jest.useFakeTimers({
      doNotFake: [
        'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate',
        'nextTick', 'queueMicrotask', 'Date', 'performance',
      ],
    })

    new MyAlarmComPlatform(log, { ...CONFIG, ...overrides }, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready')),
      { description: 'discovery to finish' },
    )
  }

  /**
   * Let the shortened rediscovery interval elapse in real time.
   *
   * Real time, not a faked clock: the rate limiter paces requests by comparing
   * `Date.now()` against its last request, so freezing the clock leaves it
   * waiting for an interval that can never pass.
   */
  async function waitOutRediscoveryInterval(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SHORT_REDISCOVERY_MS + 100))
  }

  /** Fire one poll the way the interval timer would. */
  function poll(): void {
    jest.advanceTimersByTime(60_000)
  }

  /**
   * Keep firing the poll timer until something is observable.
   *
   * A single tick is not enough to assert on: `#refreshAll` deliberately skips
   * a tick while the previous cycle is still in flight, so whether one poll
   * produces a request depends on how long the preceding await took. Retrying is
   * what makes the assertion about the plugin's behaviour rather than about the
   * test's timing.
   */
  async function pollUntil(
    predicate: () => boolean,
    description: string,
    timeoutMs = 5_000,
  ): Promise<void> {
    const deadline = performance.now() + timeoutMs
    while (!predicate()) {
      if (performance.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms polling for ${description}`)
      }
      poll()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  beforeEach(() => {
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    sensorReads = []
    sensorAttributeOverrides = {}
    interceptSignInAndDevices()
    nock(BASE_URL).get(SYSTEM_PATH).reply(200, systemFixture)
  })

  afterEach(() => {
    jest.useRealTimers()
    api.emit('shutdown')
  })

  it('unregisters a device that has been removed from the account', async () => {
    await launch()
    expect(api.registeredNames).toContain('Front Door')

    // The system id is cached, so only the device list is fetched again.
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, SYSTEM_WITHOUT_FRONT_DOOR)
    await waitOutRediscoveryInterval()
    await pollUntil(
      () => log.warnings.some((message) => message.includes('no longer lists 1 device(s)')),
      'the removal to be held',
    )
    expect(api.unregistered).toEqual([])

    await waitOutRediscoveryInterval()
    await pollUntil(() => api.unregistered.length > 0, 'the device to be dropped')
    expect(api.unregistered.map((accessory) => accessory.displayName)).toEqual(['Front Door'])
  })

  /**
   * Several devices leaving at once is more often a partial answer than a
   * panel stripped of them, so they are kept until a later pass agrees.
   */
  it('removes several devices only when a later pass agrees', async () => {
    await launch()
    const systemWithoutTwo = {
      data: {
        ...systemFixture.data,
        relationships: {
          ...systemFixture.data.relationships,
          sensors: {
            data: systemFixture.data.relationships.sensors.data
              .filter((sensor) => sensor.id !== FRONT_DOOR && sensor.id !== '1234567-2'),
          },
        },
      },
    }
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, systemWithoutTwo)

    await waitOutRediscoveryInterval()
    await pollUntil(
      () => log.warnings.some((message) => message.includes('no longer lists 2 device(s)')),
      'the removal to be held',
    )
    expect(api.unregistered).toEqual([])

    await waitOutRediscoveryInterval()
    await pollUntil(() => api.unregistered.length === 2, 'the removal to be confirmed')
    expect(api.unregistered.map((accessory) => accessory.displayName).sort()).toEqual(['Front Door', 'Kitchen Window'])
  })

  it('stops polling a device it has dropped', async () => {
    await launch()
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, SYSTEM_WITHOUT_FRONT_DOOR)
    await waitOutRediscoveryInterval()
    await pollUntil(
      () => log.warnings.some((message) => message.includes('no longer lists 1 device(s)')),
      'the removal to be held',
    )
    await waitOutRediscoveryInterval()
    await pollUntil(() => api.unregistered.length > 0, 'the device to be dropped')

    sensorReads.length = 0
    await pollUntil(() => sensorReads.length > 0, 'the next ordinary poll')

    expect(sensorReads[0]).not.toContain(FRONT_DOOR)
  })

  it('keeps the devices the account still reports', async () => {
    await launch()
    nock(BASE_URL).get(SYSTEM_PATH).reply(200, systemFixture)
    sensorReads.length = 0

    await waitOutRediscoveryInterval()
    await pollUntil(() => sensorReads.length > 0, 'the rediscovery to read sensors')

    expect(api.unregistered).toEqual([])
    expect(api.registeredNames).toContain('Front Door')
  })

  it('logs periodic rediscovery at debug, not info', async () => {
    // Scoped debug is dropped unless config.debug is on.
    await launch({ debug: true })
    // One line, from the startup pass. The rest of this test counts info lines
    // to prove rediscovery stays quiet, so a duplicate here would undercut it.
    expectOneMessage(log.infoMessages, 'Discovered ')

    const infoBefore = log.infoMessages.length
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, systemFixture)
    await waitOutRediscoveryInterval()
    await pollUntil(
      () => log.debugMessages.some((message) => message.includes('Rediscovering devices')),
      'the rediscovery debug line',
    )

    expect(
      log.debugMessages.some((message) =>
        message.includes('Rediscovering devices to detect panel add/remove changes'),
      ),
    ).toBe(true)
    expect(
      log.infoMessages.slice(infoBefore).some((message) => message.includes('Discovered ')),
    ).toBe(false)
  })

  it('unregisters a sensor that becomes unmonitored on rediscovery', async () => {
    await launch()
    expect(api.registeredNames).toContain('Front Door')

    sensorAttributeOverrides[FRONT_DOOR] = { isMonitoringEnabled: false }
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, systemFixture)

    await waitOutRediscoveryInterval()

    await pollUntil(() => api.unregistered.length > 0, 'the unmonitored sensor to be dropped')
    expect(api.unregistered.map((accessory) => accessory.displayName)).toEqual(['Front Door'])
    expect(log.infoMessages.join('\n')).toMatch(/monitoring is disabled/)
  })

  /**
   * An ordinary poll shows a device type it does not know as "No Response". The
   * hourly check removed the accessory over the same reading, and with it the
   * room, name and automations.
   */
  it('keeps a published sensor that comes back with a type it does not support', async () => {
    await launch()
    const frontDoor = api.registered.find((accessory) => accessory.displayName === 'Front Door')

    sensorAttributeOverrides[FRONT_DOOR] = { deviceType: 0 }
    nock(BASE_URL).persist().get(SYSTEM_PATH).reply(200, systemFixture)
    await waitOutRediscoveryInterval()
    await pollUntil(
      () => log.warnings.some((message) => message.includes('unsupported device type 0'))
        || api.unregistered.length > 0,
      'the reading to be handled',
    )
    // Long enough for the pass that saw it to finish, and for another.
    await waitOutRediscoveryInterval()
    sensorReads.length = 0
    await pollUntil(() => sensorReads.length > 1, 'a later pass')

    expect(api.unregistered).toEqual([])
    expect(sensorReads[0]).toContain(FRONT_DOOR)
    await expect(frontDoor?.getService(api.hap.Service.ContactSensor)
      ?.getCharacteristic(api.hap.Characteristic.ContactSensorState).handleGetRequest())
      .rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  /**
   * Regression. The due-time was stamped only when rediscovery succeeded, so a
   * failing one stayed due and ran again on every single poll instead of once
   * an interval. Alarm.com locks accounts for exactly that traffic pattern, and
   * it displaced the ordinary refresh too, so HomeKit went stale as well.
   */
  it('does not re-enumerate on every poll after a rediscovery fails', async () => {
    // 403 rediscovery failures log at debug; enable it so the signal is visible.
    await launch({ debug: true })

    // One refusal, and nothing offered after it: a second enumeration would
    // find no interceptor and be reported as a second failure.
    nock(BASE_URL).get(SYSTEM_PATH).reply(403, '{"errors":["Forbidden"]}')
    // The session is still good, so the 403 does not lead to signing in again.
    nock(BASE_URL).get('/web/KeepAlive.aspx').reply(200, '{"status":200}')
    await waitOutRediscoveryInterval()
    poll()
    await waitFor(
      () => log.debugMessages.some((message) => message.includes('Rediscovery failed')),
      { description: 'the failed rediscovery to be reported' },
    )

    // The next poll comes before the interval is up, so it is an ordinary
    // refresh rather than another enumeration. Deliberately one tick, not
    // pollUntil: retrying would eventually cross the shortened interval and
    // trigger the second enumeration this test exists to rule out.
    sensorReads.length = 0
    poll()
    await waitFor(() => sensorReads.length > 0, { description: 'the ordinary poll to run' })

    expect(log.debugMessages.filter((message) => message.includes('Rediscovery failed'))).toHaveLength(1)
    expect(log.errors.filter((error) => error.includes('Rediscovery failed'))).toHaveLength(0)
    expect(sensorReads[0]).toContain(FRONT_DOOR)
  })
})
