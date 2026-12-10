/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The signal store is written from a real discovery, against captured fixtures.
 * Paging is asserted from the SQLite rows, not from a mock of the writer.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Sqlite from 'node:sqlite'
import nock from 'nock'
import {
  AlarmComSignals,
  ALARM_ACTIVE_SUMMARY,
  AUTH_LOGIN_FORM_SUMMARY,
  AUTH_REJECTED_SUMMARY,
  CLOUD_OFFLINE_SUMMARY,
  PAGERDUTY_STARTUP_LOG,
  SMOKE_ACTIVE_SUMMARY,
} from '../../src/alarmcom-signals'
import { PagerDutySignals } from '../../src/pagerduty-signals'
import { MyAlarmComPlatform } from '../../src/platform'
import { BASE_URL, PLUGIN_NAME } from '../../src/settings'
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

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

const sqlite = typeof process.getBuiltinModule === 'function'
  ? process.getBuiltinModule('node:sqlite') as typeof Sqlite | undefined
  : undefined
const describeWithSqlite = sqlite ? describe : describe.skip

const LOGIN_PAGE_HTML = ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION', '__PREVIOUSPAGE']
  .map((name) => `<input type="hidden" name="${name}" value="${name}-value" />`)
  .join('\n')

const CONFIG: MyAlarmComPlatformConfig = {
  platform: 'MyAlarmCom',
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
  useEventStream: false,
  pollIntervalSeconds: 3600,
  pagerdutySignals: true,
}

const UPSTAIRS_SMOKE = '1234567-20'
const FRONT_DOOR = '1234567-1'
/** Kitchen Window, which {@link twoDetectors} turns into a second smoke detector. */
const SECOND_DETECTOR = '1234567-2'

interface SignalRow {
  plugin: string
  signal: string
  active: number
  severity: string
  summary: string
}

interface SensorResource {
  id: string
  attributes: Record<string, unknown>
}

function replyWithRequested(resources: { id: string }[]) {
  return (request: Request): { data: { id: string }[] } => {
    const requested = new URL(request.url).searchParams.getAll('ids[]')
    return { data: resources.filter((resource) => requested.includes(resource.id)) }
  }
}

function sensorsWith(id: string, attributes: Record<string, unknown>): { data: SensorResource[] } {
  return {
    data: sensorsFixture.data.map((sensor) => (
      sensor.id === id
        ? { ...sensor, attributes: { ...sensor.attributes, ...attributes } }
        : sensor
    )),
  }
}

/**
 * Two published smoke detectors, the second one reading clear.
 *
 * The fixture's only detector is unmonitored, so it is never published. With
 * one detector, a code path that drops or cannot read it leaves nothing that
 * could clear a page, and a test of that path passes whatever the code does.
 */
function twoDetectors(upstairs: Record<string, unknown>): { data: SensorResource[] } {
  return {
    data: sensorsWith(UPSTAIRS_SMOKE, { isMonitoringEnabled: true, ...upstairs }).data.map((sensor) => (
      sensor.id === SECOND_DETECTOR
        ? {
            ...sensor,
            attributes: { ...sensor.attributes, description: 'Zone Two', deviceType: 5, state: 1, openClosedStatus: 2 },
          }
        : sensor
    )),
  }
}

function partitionsInAlarm(): typeof partitionsFixture {
  return {
    ...partitionsFixture,
    data: partitionsFixture.data.map((partition) => ({
      ...partition,
      attributes: { ...partition.attributes, hasActiveAlarm: true },
    })),
  }
}

describeWithSqlite('PagerDuty signals from a live discovery', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging
  let storagePath: string

  const storeDir = (): string => join(storagePath, 'homebridge-pagerduty')

  const readRows = (): SignalRow[] => {
    const db = new sqlite!.DatabaseSync(join(storeDir(), 'signals-2026-10-24', 'signals.sqlite'))
    try {
      return db.prepare(
        'SELECT plugin, signal, active, severity, summary FROM signals ORDER BY signal',
      ).all() as unknown as SignalRow[]
    } finally {
      db.close()
    }
  }

  const row = (signal: string): SignalRow | undefined => readRows().find((entry) => entry.signal === signal)

  function interceptSignIn(): void {
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
  }

  function interceptAccount(
    partitions: typeof partitionsFixture = partitionsFixture,
    sensors: { data: SensorResource[] } = sensorsFixture,
  ): void {
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(partitions.data))
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensors.data))
  }

  async function waitForStartup(): Promise<void> {
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready'))
        || log.errors.some((message) => message.includes('will not be retried')),
      { description: 'startup to finish' },
    )
  }

  async function launch(overrides: Partial<MyAlarmComPlatformConfig> = {}): Promise<MyAlarmComPlatform> {
    const platform = new MyAlarmComPlatform(log, { ...CONFIG, ...overrides }, api.asApi())
    api.emit('didFinishLaunching')
    await waitForStartup()
    return platform
  }

  beforeEach(() => {
    nock.cleanAll()
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    storagePath = mkdtempSync(join(tmpdir(), 'myalarmcom-pagerduty-'))
    api.storageDirectory = storagePath
  })

  afterEach(() => {
    api.emit('shutdown')
    nock.cleanAll()
    rmSync(storagePath, { recursive: true, force: true })
  })

  it('creates nothing and does not log when the setting is off', async () => {
    interceptSignIn()
    interceptAccount()

    await launch({ pagerdutySignals: false })

    expect(existsSync(storeDir())).toBe(false)
    expect(log.infoMessages.some((message) => message.includes('homebridge-pagerduty support is enabled'))).toBe(false)
  })

  it('writes every signal clear at startup, including while a door is open', async () => {
    interceptSignIn()
    interceptAccount(partitionsFixture, sensorsWith(UPSTAIRS_SMOKE, { isMonitoringEnabled: true }))

    await launch()

    expect(log.infoMessages[0]).toBe(PAGERDUTY_STARTUP_LOG)
    expect(log.infoMessages.filter((message) => message === PAGERDUTY_STARTUP_LOG)).toHaveLength(1)
    expect(readRows()).toEqual([
      {
        plugin: PLUGIN_NAME,
        signal: 'alarm-active',
        active: 0,
        severity: 'critical',
        summary: ALARM_ACTIVE_SUMMARY,
      },
      {
        plugin: PLUGIN_NAME,
        signal: 'auth-failed',
        active: 0,
        severity: 'error',
        summary: AUTH_REJECTED_SUMMARY,
      },
      {
        plugin: PLUGIN_NAME,
        signal: 'cloud-offline',
        active: 0,
        severity: 'error',
        summary: CLOUD_OFFLINE_SUMMARY,
      },
      {
        plugin: PLUGIN_NAME,
        signal: 'smoke-active',
        active: 0,
        severity: 'critical',
        summary: SMOKE_ACTIVE_SUMMARY,
      },
    ])
  })

  it('pages an alarm and a tripped smoke detector together', async () => {
    interceptSignIn()
    interceptAccount(
      partitionsInAlarm(),
      sensorsWith(UPSTAIRS_SMOKE, { isMonitoringEnabled: true, state: 4, openClosedStatus: 3 }),
    )

    await launch()

    expect(row('alarm-active')).toMatchObject({ active: 1, severity: 'critical', summary: ALARM_ACTIVE_SUMMARY })
    expect(row('smoke-active')).toMatchObject({ active: 1, severity: 'critical', summary: SMOKE_ACTIVE_SUMMARY })
  })

  // "Not Reset" is the resting state, but the open/closed reading says tripped.
  it('pages a smoke detector whose two readings disagree', async () => {
    interceptSignIn()
    interceptAccount(partitionsFixture, twoDetectors({ state: 1, openClosedStatus: 3 }))

    await launch()

    expect(row('smoke-active')).toMatchObject({ active: 1, severity: 'critical', summary: SMOKE_ACTIVE_SUMMARY })
  })

  it('does not page a tripped smoke detector this plugin is not publishing', async () => {
    interceptSignIn()
    interceptAccount(
      partitionsFixture,
      sensorsWith(UPSTAIRS_SMOKE, { isMonitoringEnabled: false, state: 4, openClosedStatus: 3 }),
    )

    await launch()

    expect(api.registeredNames).not.toContain('Upstairs Smoke')
    // With no smoke detector published, nothing is written either way.
    expect(row('smoke-active')?.active ?? 0).toBe(0)
    expect(row('alarm-active')).toMatchObject({ active: 0 })
  })

  it('logs support once, then pages a rejected sign-in without clearing alarm or smoke', async () => {
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(200, LOGIN_PAGE_HTML)

    await launch()

    expect(log.infoMessages).toEqual([PAGERDUTY_STARTUP_LOG])
    expect(row('auth-failed')).toEqual({
      plugin: PLUGIN_NAME,
      signal: 'auth-failed',
      active: 1,
      severity: 'error',
      summary: AUTH_REJECTED_SUMMARY,
    })
    expect(row('cloud-offline')).toMatchObject({ active: 0, summary: CLOUD_OFFLINE_SUMMARY })
    expect(row('alarm-active')).toBeUndefined()
    expect(row('smoke-active')).toBeUndefined()
  })

  // Startup keeps trying, since a maintenance page has no form either, but the page goes out now.
  it('uses the update sentence when the sign-in page cannot be read', async () => {
    nock(BASE_URL).get('/login').reply(200, '<html></html>')
    // The retry waits here, so the test can look before shutdown cancels it.
    nock(BASE_URL).persist().get('/login').delay(60_000).reply(200, '<html></html>')

    new MyAlarmComPlatform(log, CONFIG, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(
      () => log.warnings.some((message) => message.startsWith('Initial discovery failed: Could not find the login form fields')),
      { description: 'the failed sign-in to be retried' },
    )

    expect(log.errors.filter((message) => message.includes('will not be retried'))).toEqual([])
    expect(row('auth-failed')).toMatchObject({
      active: 1,
      summary: AUTH_LOGIN_FORM_SUMMARY,
    })
    expect(row('alarm-active')).toBeUndefined()
  })

  it('logs the startup line once when discovery is retried', async () => {
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').times(3).reply(500, 'unavailable')
    interceptAccount()

    await launch()

    expect(log.infoMessages.filter((message) => message === PAGERDUTY_STARTUP_LOG)).toHaveLength(1)
    expect(log.infoMessages[0]).toBe(PAGERDUTY_STARTUP_LOG)
    expect(log.infoMessages.some((message) => message.includes('Ready'))).toBe(true)
    expect(row('cloud-offline')).toMatchObject({ active: 0 })
    expect(row('auth-failed')).toMatchObject({ active: 0 })
  })

  /**
   * A sensor event reads only that sensor, so the partition read in the same
   * refresh has no ids and sends nothing. Counting it as reaching Alarm.com let
   * every event during an API outage clear the outage signals and restart the
   * grace, which could hold the page off indefinitely in a busy house.
   */
  it('does not count a refresh that sent nothing as reaching Alarm.com', async () => {
    const reached = jest.spyOn(AlarmComSignals.prototype, 'noteReached')
    const unreachable = jest.spyOn(AlarmComSignals.prototype, 'noteUnreachable')
    interceptSignIn()
    interceptAccount()

    const platform = await launch()
    const reachedBefore = reached.mock.calls.length
    const unreachableBefore = unreachable.mock.calls.length

    nock.cleanAll()
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).times(3).reply(503, 'unavailable')
    platform.requestDeviceRefresh(FRONT_DOOR)
    await waitFor(
      () => unreachable.mock.calls.length > unreachableBefore,
      { description: 'the refresh to fail' },
    )

    expect(reached.mock.calls.length).toBe(reachedBefore)
  })

  /**
   * Homebridge restarted during an alarm, so the page is still open, and
   * Alarm.com left the partition out of the first read. Nothing has read the
   * panel since, so nothing may resolve the page on its behalf.
   */
  it('keeps an alarm page open while the partition has never been read', async () => {
    const seed = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn: () => undefined } })
    seed.write('alarm-active', { active: true, severity: 'critical', summary: ALARM_ACTIVE_SUMMARY })
    seed.close()
    const reached = jest.spyOn(AlarmComSignals.prototype, 'noteReached')
    interceptSignIn()
    interceptAccount({ ...partitionsFixture, data: [] })

    const platform = await launch()
    const reachedBefore = reached.mock.calls.length
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))
    platform.requestDeviceRefresh(FRONT_DOOR)
    await waitFor(() => reached.mock.calls.length > reachedBefore, { description: 'the refresh to read' })

    expect(row('alarm-active')).toMatchObject({ active: 1 })
  })

  // A detector whose reading has no type is unread, not "not tripped".
  it('keeps a smoke page open when a detector comes back without a device type', async () => {
    const seed = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn: () => undefined } })
    seed.write('smoke-active', { active: true, severity: 'critical', summary: SMOKE_ACTIVE_SUMMARY })
    seed.close()
    interceptSignIn()
    interceptAccount(partitionsFixture, twoDetectors({ deviceType: undefined }))

    await launch()

    expect(api.registeredNames).toContain('Zone Two')
    expect(row('smoke-active')).toMatchObject({ active: 1 })
  })

  // A reading the plugin cannot interpret is not a clear.
  it('keeps a smoke page open when a detector reports a state it cannot interpret', async () => {
    const seed = new PagerDutySignals({ plugin: PLUGIN_NAME, storagePath, log: { warn: () => undefined } })
    seed.write('smoke-active', { active: true, severity: 'critical', summary: SMOKE_ACTIVE_SUMMARY })
    seed.close()
    interceptSignIn()
    interceptAccount(partitionsFixture, twoDetectors({ state: 42, openClosedStatus: 0 }))

    await launch()

    expect(api.registeredNames).toEqual(expect.arrayContaining(['Upstairs Smoke', 'Zone Two']))
    expect(row('smoke-active')).toMatchObject({ active: 1 })
  })

  // Alarm.com answered discovery; there is simply nothing to read.
  it('counts an account with every device ignored as reached', async () => {
    const reached = jest.spyOn(AlarmComSignals.prototype, 'noteReached')
    interceptSignIn()
    interceptAccount()

    await launch({
      ignoredDeviceIds: [...partitionsFixture.data, ...sensorsFixture.data].map((device) => device.id),
    })

    expect(reached).toHaveBeenCalled()
  })

  it('does not count a failed first discovery as reaching Alarm.com', async () => {
    const reached = jest.spyOn(AlarmComSignals.prototype, 'noteReached')
    const unreachable = jest.spyOn(AlarmComSignals.prototype, 'noteUnreachable')
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').times(2).reply(200, systemFixture)
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).times(3).reply(503, 'unavailable')
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))

    await launch({ ignoredDeviceIds: partitionsFixture.data.map((partition) => partition.id) })

    const firstUnreachable = unreachable.mock.invocationCallOrder[0] ?? Infinity
    const firstReached = reached.mock.invocationCallOrder[0] ?? -Infinity
    expect(firstReached).toBeGreaterThan(firstUnreachable)
  })

  it('counts a sensor-only refresh that reads as reaching Alarm.com', async () => {
    const reached = jest.spyOn(AlarmComSignals.prototype, 'noteReached')
    interceptSignIn()
    interceptAccount()

    const platform = await launch()
    const reachedBefore = reached.mock.calls.length
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))
    platform.requestDeviceRefresh(FRONT_DOOR)

    await waitFor(() => reached.mock.calls.length > reachedBefore, { description: 'the refresh to count as reached' })
  })

  it('does not page a 403, and leaves an active alarm in the store across shutdown', async () => {
    const unreachable = jest.spyOn(AlarmComSignals.prototype, 'noteUnreachable')
    const close = jest.spyOn(AlarmComSignals.prototype, 'close')
    interceptSignIn()
    interceptAccount(partitionsInAlarm())

    const platform = await launch()
    expect(row('alarm-active')).toMatchObject({ active: 1 })
    const unreachableBefore = unreachable.mock.calls.length

    nock.cleanAll()
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(403, 'forbidden')
    // The session is still good, so the 403 does not lead to signing in again.
    nock(BASE_URL).get('/web/KeepAlive.aspx').reply(200, '{"status":200}')
    platform.requestDeviceRefresh(FRONT_DOOR)
    await waitFor(
      () => unreachable.mock.calls.length > unreachableBefore,
      { description: 'the refresh to fail' },
    )

    expect(row('cloud-offline')).toMatchObject({ active: 0 })
    expect(row('auth-failed')).toMatchObject({ active: 0 })
    expect(row('alarm-active')).toMatchObject({ active: 1 })

    api.emit('shutdown')
    api.emit('shutdown')

    expect(close).toHaveBeenCalledTimes(1)
    expect(row('alarm-active')).toMatchObject({ active: 1 })
  })
})
