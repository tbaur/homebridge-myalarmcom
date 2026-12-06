/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The callbacks the platform hands to its collaborators, and the timer it arms
 * for the session keep-alive.
 *
 * These were the least-covered part of the plugin, and the coverage config
 * described them as "asserted where they originate instead" — which was not true
 * of any of them. The keep-alive is the mechanism the whole session-lifetime
 * design rests on, and the stream-unavailable warning is the one line a user
 * landing on the matching troubleshooting entry is looking for; both existed
 * nowhere else, so nothing was asserting either.
 *
 * The `EventStream` is replaced by a double that captures its options, so the
 * platform's own wiring runs while the socket does not.
 */

import nock from 'nock'
import { SessionManager } from '../../src/api/session-manager'
import { MyAlarmComPlatform } from '../../src/platform'
import { ContactEventType, SensorBypassEventType, type AlarmComEvent } from '../../src/types/events'
import { BASE_URL, KEEPALIVE_INTERVAL_MS } from '../../src/settings'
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
import { fixtureAt } from '../helpers/fixtures'

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

/** Options the platform passed to the stream, captured by the double below. */
interface CapturedStreamOptions {
  requestToken?: (request: { timeoutMs?: number, maxAttempts?: number }) => Promise<unknown>
  onUnavailable?: () => void
  onRecovered?: () => void
  onDeviceEvent?: (deviceId: string, event: AlarmComEvent) => void
}

let capturedStreamOptions: CapturedStreamOptions | null = null
const retryAfterApiRecovery = jest.fn()

jest.mock('../../src/api/event-stream', () => ({
  EventStream: class {
    constructor(options: CapturedStreamOptions) {
      capturedStreamOptions = options
    }

    start(): Promise<void> {
      return Promise.resolve()
    }

    stop(): void {
      // no-op
    }

    getStatus(): null {
      return null
    }

    retryAfterApiRecovery(): void {
      retryAfterApiRecovery()
    }
  },
}))

const CONFIG: MyAlarmComPlatformConfig = {
  platform: 'MyAlarmCom',
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
  useEventStream: true,
  pollIntervalSeconds: 3600,
  authIntervalMinutes: 60,
  // The keep-alive reports at debug, because a single unconfirmed touch is not
  // something a user can act on — the session manager escalates after three.
  debug: true,
}

const LOGIN_PAGE_HTML = ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION', '__PREVIOUSPAGE']
  .map((name) => `<input type="hidden" name="${name}" value="${name}-value" />`)
  .join('\n')

function interceptSignIn(): void {
  nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
  nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
    'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
    'Set-Cookie', 'afg=csrf-value; path=/',
  ])
}

function replyWithRequested(resources: { id: string }[]) {
  return (request: Request): { data: { id: string }[] } => {
    const requested = new URL(request.url).searchParams.getAll('ids[]')
    return { data: resources.filter((resource) => requested.includes(resource.id)) }
  }
}

function interceptDiscovery(): void {
  nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
  nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)
  nock(BASE_URL).get('/web/api/websockets/token').optionally()
    .reply(200, { value: 'stream-token', metaData: {} })
  nock(BASE_URL)
    .get('/web/api/devices/partitions')
    .query(true)
    .reply(200, replyWithRequested(partitionsFixture.data))
  nock(BASE_URL)
    .get('/web/api/devices/sensors')
    .query(true)
    .reply(200, replyWithRequested(sensorsFixture.data))
}

describe('platform collaborator callbacks', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging
  let keepAliveTick: (() => void) | null
  let setIntervalSpy: jest.SpyInstance

  async function launch(overrides: Partial<MyAlarmComPlatformConfig> = {}): Promise<MyAlarmComPlatform> {
    const platform = new MyAlarmComPlatform(log, { ...CONFIG, ...overrides }, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready')) || log.errors.length > 0,
      { description: 'discovery to finish' },
    )
    return platform
  }

  beforeEach(() => {
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    capturedStreamOptions = null
    retryAfterApiRecovery.mockClear()
    keepAliveTick = null
    interceptSignIn()
    interceptDiscovery()

    // The keep-alive is identified by its interval, which the config keeps clear
    // of the poll interval. Asserted rather than assumed, so a constant drifting
    // into collision fails here rather than as a confusing null dereference.
    expect(KEEPALIVE_INTERVAL_MS).not.toBe(Number(CONFIG.pollIntervalSeconds) * 1_000)

    const realSetInterval = global.setInterval.bind(global)
    setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation((handler, timeout) => {
      if (timeout === KEEPALIVE_INTERVAL_MS && typeof handler === 'function') {
        keepAliveTick = handler
      }
      return realSetInterval(handler, timeout as number)
    })
  })

  afterEach(() => {
    api.emit('shutdown')
    setIntervalSpy.mockRestore()
    nock.cleanAll()
  })

  describe('the session keep-alive tick', () => {
    it('is armed once the platform is ready', async () => {
      await launch()

      expect(keepAliveTick).not.toBeNull()
    })

    it('says so when the keep-alive cannot confirm a live session', async () => {
      const touch = jest.spyOn(SessionManager.prototype, 'touch').mockResolvedValue(false)
      await launch()

      keepAliveTick!()
      expect(touch).toHaveBeenCalled()
      await waitFor(
        () => log.debugMessages.some((message) => message.includes('did not confirm a live session')),
        { description: 'the keep-alive to report an unconfirmed session' },
      )
    })

    /**
     * A rejected keep-alive must not become an unhandled rejection. The tick is
     * fired from a timer, so nothing is waiting to catch it.
     */
    it('absorbs a keep-alive that rejects outright', async () => {
      jest.spyOn(SessionManager.prototype, 'touch')
        .mockRejectedValue(new Error('socket hang up'))
      await launch()

      expect(() => keepAliveTick!()).not.toThrow()
      await waitFor(
        () => log.debugMessages.some((message) => message.includes('keep-alive tick failed')),
        { description: 'the failed tick to be reported' },
      )
    })
  })

  /**
   * What an arming command consults before deciding a panel will refuse it.
   * The fixture is deliberately mixed: one contact closed, one open, and a
   * motion sensor reading activated at the same time.
   */
  describe('listOpenContacts', () => {
    it('names an open contact and ignores an activated motion sensor', async () => {
      const platform = await launch()

      // Hallway Motion is activated in the fixture. Motion does not stop a
      // panel arming, so counting it would refuse arms that would have worked.
      expect(platform.listOpenContacts()).toEqual([{ name: 'Kitchen Window', isBypassed: false, isDisputed: false }])
    })

    /**
     * Alarm.com reports sensors per system, not per partition, so on a system
     * with several partitions an open door cannot be attributed to the one
     * being armed. Answering anyway would refuse an arm the panel would have
     * accepted, and being unable to arm the house is a worse failure than the
     * wait this check exists to remove.
     */
    function interceptTwoPartitions(answered = 2): void {
      nock.cleanAll()
      interceptSignIn()
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
      nock(BASE_URL).get('/web/api/websockets/token').optionally()
        .reply(200, { value: 'stream-token', metaData: {} })

      const first = fixtureAt(partitionsFixture.data, 0, 'partitions')
      const second = { ...first, id: '1234567-128' }

      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, {
        ...systemFixture,
        data: {
          ...systemFixture.data,
          relationships: {
            ...systemFixture.data.relationships,
            partitions: {
              data: [first, second].map(({ id }) => ({ id, type: 'devices/partition' })),
            },
          },
        },
      })
      nock(BASE_URL).persist().get('/web/api/devices/partitions').query(true)
        .reply(200, replyWithRequested([first, second].slice(0, answered)))
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, replyWithRequested(sensorsFixture.data))
    }

    it('answers with nothing when the account has more than one partition', async () => {
      interceptTwoPartitions()

      const platform = await launch()

      // Kitchen Window is still open; it is simply no longer attributable.
      expect(platform.listOpenContacts()).toEqual([])
    })

    /**
     * A pushed close is held while Alarm.com still reads the contact open. The
     * door may in fact be open, so the arming check must still see it, as
     * disputed: named if an arm bypasses it, not silently left out.
     */
    it('lists a contact still read open behind a pushed close, as disputed', async () => {
      const platform = await launch()
      expect(capturedStreamOptions?.onDeviceEvent).toBeDefined()
      // Alarm.com's API has not caught up: it still reads the window open.
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, replyWithRequested(sensorsFixture.data))

      capturedStreamOptions!.onDeviceEvent!('1234567-2', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 2,
        EventType: 0,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: 'openClosedStatusWord=closed',
        DeviceType: 1,
      })
      await waitFor(
        () => platform.listOpenContacts().some((contact) => contact.name === 'Kitchen Window'),
        { description: 'the held read to come back open' },
      )

      expect(platform.listOpenContacts()).toEqual([{ name: 'Kitchen Window', isBypassed: false, isDisputed: true }])
    })

    // Hiding a partition from HomeKit does not move its sensors off the system.
    it('still answers with nothing when one of two partitions is ignored', async () => {
      interceptTwoPartitions()

      const platform = await launch({ ignoredDeviceIds: ['1234567-128'] })

      expect(api.registered.filter((accessory) => accessory.context.kind === 'partition')).toHaveLength(1)
      expect(platform.listOpenContacts()).toEqual([])
    })

    // Listed but not yet described is still a second partition.
    it('still answers with nothing when Alarm.com describes only one of two partitions', async () => {
      interceptTwoPartitions(1)

      const platform = await launch()

      expect(api.registered.filter((accessory) => accessory.context.kind === 'partition')).toHaveLength(1)
      expect(platform.listOpenContacts()).toEqual([])
    })
  })

  describe('the event stream callbacks', () => {
    it('notes at debug that push updates are gone and polling has taken over', async () => {
      await launch()
      expect(capturedStreamOptions?.onUnavailable).toBeDefined()

      capturedStreamOptions!.onUnavailable!()

      expect(log.debugMessages.join('\n')).toMatch(/Continuing with polling only/)
      expect(log.debugMessages.join('\n')).toMatch(/slower/)
      expect(log.warnings.join('\n')).not.toMatch(/Continuing with polling only/)
    })

    it('passes the stream\'s limits on its token request to the client', async () => {
      await launch()
      // Drop discovery's optional token answer, which would come first.
      nock.cleanAll()
      nock(BASE_URL).get('/web/api/websockets/token').reply(500, 'boom')
      nock(BASE_URL).get('/web/api/websockets/token').reply(200, { value: 'stream-token', metaData: {} })

      // One attempt, so the 500 is the answer rather than a reason to retry.
      await expect(capturedStreamOptions!.requestToken!({ maxAttempts: 1 })).rejects.toThrow(/500/)
    })

    /**
     * The stream's token comes from the API the plugin reads. A read that
     * works lets a stream that gave up for want of a token try again now,
     * instead of 15 minutes later.
     */
    it('tells the stream when a read works', async () => {
      await launch()
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, replyWithRequested(sensorsFixture.data))
      retryAfterApiRecovery.mockClear()

      capturedStreamOptions!.onDeviceEvent!('1234567-1', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 1,
        EventType: 999,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 1,
      })

      await waitFor(() => retryAfterApiRecovery.mock.calls.length > 0, { description: 'the stream to be told' })
    })

    it('names Alarm.com as the source of a panel change a push led to', async () => {
      await launch()
      const partition = fixtureAt(partitionsFixture.data, 0, 'partitions')
      nock(BASE_URL).persist().get('/web/api/devices/partitions').query(true)
        .reply(200, { data: [{ ...partition, attributes: { ...partition.attributes, state: 3 } }] })

      capturedStreamOptions!.onDeviceEvent!(partition.id, {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 127,
        EventType: 999,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 0,
      })

      // The event's timestamp is long past, so no delivery time is shown.
      await waitFor(
        () => log.infoMessages.some((message) => message.endsWith('(Alarm.com)')),
        { description: 'the panel change line' },
      )
      expect(log.infoMessages).toContainEqual(expect.stringMatching(/^\S.*: Armed Away \(Alarm\.com\)$/))
    })

    // A door opened and shut within a second: one event, two changes, both pushed.
    it('names Alarm.com for both the open and the close of an open-and-closed event', async () => {
      await launch()
      // Alarm.com's API reads the door closed again, as the event said.
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, replyWithRequested(sensorsFixture.data))

      capturedStreamOptions!.onDeviceEvent!('1234567-1', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 1,
        EventType: ContactEventType.OPENED_AND_CLOSED,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 1,
      })
      await waitFor(
        () => log.infoMessages.some((message) => message.startsWith('Front Door: Closed')),
        { description: 'the read that confirms the close' },
      )

      // The event's timestamp is long past, so no delivery time is shown.
      expect(log.infoMessages.filter((message) => message.startsWith('Front Door: '))).toEqual([
        'Front Door: Open (Alarm.com)',
        'Front Door: Closed (Alarm.com)',
      ])
    })

    // An open describes one change. A close a read finds after it was not pushed.
    it('names the poll for a change found after a plain open was confirmed', async () => {
      const platform = await launch()
      const withFrontDoorOpen = sensorsFixture.data.map((sensor) => sensor.id === '1234567-1'
        ? { ...sensor, attributes: { ...sensor.attributes, state: 2, openClosedStatus: 3 } }
        : sensor)
      let isOpen = true
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, (request: Request) => replyWithRequested(isOpen ? withFrontDoorOpen : sensorsFixture.data)(request))

      capturedStreamOptions!.onDeviceEvent!('1234567-1', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 1,
        EventType: ContactEventType.OPENED,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 1,
      })
      // A read agreeing with the open logs it again at debug.
      await waitFor(
        () => log.debugMessages.some((message) => message.startsWith('Front Door: Open (')),
        { description: 'the read that confirms the open' },
      )

      isOpen = false
      platform.requestDeviceRefresh('1234567-1')
      await waitFor(
        () => log.infoMessages.some((message) => message.startsWith('Front Door: Closed')),
        { description: 'the read that finds the door closed' },
      )

      expect(log.infoMessages.filter((message) => message.startsWith('Front Door: '))).toEqual([
        'Front Door: Open (Alarm.com)',
        'Front Door: Closed (Plugin poll)',
      ])
    })

    // The push changed nothing, so it has nothing to label the open that a read finds next.
    it('names the poll for a change found after a push for the state already showing', async () => {
      const platform = await launch()
      const withFrontDoorOpen = sensorsFixture.data.map((sensor) => sensor.id === '1234567-1'
        ? { ...sensor, attributes: { ...sensor.attributes, state: 2, openClosedStatus: 3 } }
        : sensor)
      let isOpen = false
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, (request: Request) => replyWithRequested(isOpen ? withFrontDoorOpen : sensorsFixture.data)(request))
      log.debugMessages.length = 0

      // The fixture has the door closed already.
      capturedStreamOptions!.onDeviceEvent!('1234567-1', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 1,
        EventType: ContactEventType.CLOSED,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 1,
      })
      // One line for the push and one for the read that agrees with it.
      await waitFor(
        () => log.debugMessages.filter((message) => message.startsWith('Front Door: Closed (')).length >= 2,
        { description: 'the read that confirms the close' },
      )

      isOpen = true
      platform.requestDeviceRefresh('1234567-1')
      await waitFor(
        () => log.infoMessages.some((message) => message.startsWith('Front Door: Open')),
        { description: 'the read that finds the door open' },
      )

      expect(log.infoMessages.filter((message) => message.startsWith('Front Door: '))).toEqual([
        'Front Door: Open (Plugin poll)',
      ])
    })

    // A bypass changes no state, so it has no change to account for.
    it.each([
      ['a bypass', SensorBypassEventType.BYPASSED],
      ['a cleared bypass', SensorBypassEventType.BYPASS_CLEARED],
    ])('names the poll for a change found after %s frame', async (_label, eventType) => {
      const platform = await launch()
      const withFrontDoorOpen = sensorsFixture.data.map((sensor) => sensor.id === '1234567-1'
        ? { ...sensor, attributes: { ...sensor.attributes, state: 2, openClosedStatus: 3 } }
        : sensor)
      let isOpen = false
      nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true)
        .reply(200, (request: Request) => replyWithRequested(isOpen ? withFrontDoorOpen : sensorsFixture.data)(request))
      log.debugMessages.length = 0

      capturedStreamOptions!.onDeviceEvent!('1234567-1', {
        EventDateUtc: '2026-07-29T02:05:00.000Z',
        UnitId: 1234567,
        DeviceId: 1,
        EventType: eventType,
        EventValue: 0,
        CorrelatedId: null,
        QstringForExtraData: null,
        DeviceType: 1,
      })
      await waitFor(
        () => log.debugMessages.some((message) => message.startsWith('Front Door: Closed (')),
        { description: 'the read after the bypass frame' },
      )

      isOpen = true
      platform.requestDeviceRefresh('1234567-1')
      await waitFor(
        () => log.infoMessages.some((message) => message.startsWith('Front Door: Open')),
        { description: 'the read that finds the door open' },
      )

      expect(log.infoMessages.filter((message) => message.startsWith('Front Door: '))).toEqual([
        'Front Door: Open (Plugin poll)',
      ])
    })

    it('does not add a second recovery line, which the stream already reports', async () => {
      await launch()
      log.warnings.length = 0
      log.infoMessages.length = 0

      capturedStreamOptions?.onRecovered?.()

      expect(log.warnings).toEqual([])
      expect(log.infoMessages).toEqual([])
    })
  })
})
