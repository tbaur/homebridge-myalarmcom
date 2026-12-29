/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * What happens after discovery: a pushed frame, the immediate state it
 * publishes, the confirming re-read that overrules it, and the timers that
 * have to stop when Homebridge shuts down. The socket is a hand-driven
 * emitter and the poll interval is the only faked timer, so the HTTP under
 * test still runs on real I/O.
 */

import type { EventEmitter } from 'node:events'
import nock from 'nock'
import WebSocket from 'ws'
import { MyAlarmComPlatform } from '../../src/platform'
import { BASE_URL } from '../../src/settings'
import { SensorBypassEventType, type AlarmComEvent } from '../../src/types/events'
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
import eventsFixture from '../fixtures/events.json'
import { fixtureAt } from '../helpers/fixtures'

/** How long a pushed contact state stands against reads, per test. Real by default. */
let mockPushWindowMs = 60_000
/** Gaps between follow-up reads, per test. Long by default so other tests see one read. */
let mockFollowUpDelaysMs: number[] = [60_000]
/** How long past the window a held read waits for the last follow-up read, per test. */
let mockSettleGraceMs = 15_000

/** Sensors per read, per test. The real limit by default. */
let mockMaxIdsPerRequest = 50

jest.mock('../../src/settings', () => {
  const actual = jest.requireActual<typeof import('../../src/settings')>('../../src/settings')
  return {
    ...actual,
    get MAX_IDS_PER_REQUEST() {
      return mockMaxIdsPerRequest
    },
    get PUSH_CONFIRM_WINDOW_MS() {
      return mockPushWindowMs
    },
    get PUSH_FOLLOW_UP_DELAYS_MS() {
      return mockFollowUpDelaysMs
    },
    get PUSH_SETTLE_GRACE_MS() {
      return mockSettleGraceMs
    },
  }
})

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

jest.mock('ws', () => {
  const { EventEmitter: NodeEventEmitter } = jest.requireActual<typeof import('node:events')>('node:events')

  class MockWebSocket extends NodeEventEmitter {
    static readonly OPEN = 1
    static readonly instances: MockWebSocket[] = []

    readyState = 1

    constructor(readonly url: string) {
      super()
      MockWebSocket.instances.push(this)
    }

    close(): void {
      this.readyState = 3
    }
  }

  return MockWebSocket
})

const MockWebSocket = WebSocket as unknown as { instances: (EventEmitter & { url: string })[] }

/** The socket the stream most recently opened, failing loudly if there is none. */
function latestSocket(): EventEmitter & { url: string } {
  return fixtureAt(MockWebSocket.instances, MockWebSocket.instances.length - 1, 'opened sockets')
}

const CONFIG: MyAlarmComPlatformConfig = {
  platform: 'MyAlarmCom',
  username: 'user@example.com',
  password: 'correct-horse-battery',
  twoFactorAuthenticationId: 'a'.repeat(64),
  useEventStream: true,
}

const LOGIN_PAGE_HTML = ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__EVENTVALIDATION', '__PREVIOUSPAGE']
  .map((name) => `<input type="hidden" name="${name}" value="${name}-value" />`)
  .join('\n')

const FRONT_DOOR = '1234567-1'
const KITCHEN_WINDOW = '1234567-2'

/** A contact opening, which the plugin is willing to publish before re-reading. */
const DOOR_OPENED: AlarmComEvent = {
  EventDateUtc: '2026-07-29T02:05:00.000Z',
  UnitId: 1234567,
  DeviceId: 1,
  EventType: 15,
  EventValue: 0,
  CorrelatedId: null,
  QstringForExtraData: null,
  DeviceType: 1,
}

/** A contact closing, as Alarm.com sends it. */
const DOOR_CLOSED: AlarmComEvent = {
  ...DOOR_OPENED,
  EventType: 0,
  QstringForExtraData: 'openClosedStatusWord=closed',
}

const fixtureEvents = eventsFixture.events as AlarmComEvent[]
const signInEvent = fixtureAt(fixtureEvents, 0, 'events')
const openAndClosedEvent = fixtureAt(fixtureEvents, 1, 'events')

/** Fake only the poll interval, so the requests it triggers still run for real. */
function useOnlyPollTimer(): void {
  jest.useFakeTimers({
    doNotFake: [
      'setTimeout',
      'clearTimeout',
      'setImmediate',
      'clearImmediate',
      'nextTick',
      'queueMicrotask',
      'Date',
      'performance',
    ],
  })
}

describe('staying up to date after discovery', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging
  let sensorReads: string[][]
  /** Attributes Alarm.com's API reports instead of the fixture's, by sensor id. */
  let sensorOverrides: Record<string, Record<string, unknown>>
  /** Holds back the answers of the next sensor reads, in the order the reads are sent. */
  let sensorHolds: Promise<void>[]
  /** Answers for the next partition reads, in the order the reads are sent. */
  let partitionAnswers: { state: number, delayMs: number }[]

  function requestedIds(request: Request): string[] {
    return new URL(request.url).searchParams.getAll('ids[]')
  }

  function interceptEverything(): void {
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
      'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
      'Set-Cookie', 'afg=csrf-value; path=/',
    ])
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, systemFixture)
    nock(BASE_URL)
      .get('/web/api/websockets/token')
      .reply(200, { value: 'stream-token', metaData: { endpoint: 'wss://webskt.alarm.com:8443' } })

    nock(BASE_URL)
      .persist()
      .get('/web/api/devices/partitions')
      .query(true)
      .reply(200, async (request: Request) => {
        const answer = partitionAnswers.shift()
        if (answer) {
          await new Promise((resolve) => setTimeout(resolve, answer.delayMs))
        }
        return {
          data: partitionsFixture.data
            .filter((partition) => requestedIds(request).includes(partition.id))
            .map((partition) => ({
              ...partition,
              attributes: { ...partition.attributes, ...(answer ? { state: answer.state } : {}) },
            })),
        }
      })

    nock(BASE_URL)
      .persist()
      .get('/web/api/devices/sensors')
      .query(true)
      .reply(200, async (request: Request) => {
        const ids = requestedIds(request)
        sensorReads.push(ids)
        const data = sensorsFixture.data
          .filter((sensor) => ids.includes(sensor.id))
          .map((sensor) => ({ ...sensor, attributes: { ...sensor.attributes, ...sensorOverrides[sensor.id] } }))
        await sensorHolds.shift()
        return { data }
      })
  }

  async function launch(): Promise<void> {
    new MyAlarmComPlatform(log, CONFIG, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(() => MockWebSocket.instances.length > 0, { description: 'the event stream socket' })
    latestSocket().emit('open')
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready')),
      { description: 'discovery to finish' },
    )
  }

  async function waitForSocket(): Promise<void> {
    await waitFor(() => MockWebSocket.instances.length > 0, { description: 'the event stream to connect' })
  }

  /** Deliver a frame the way the socket would. */
  function pushEvent(event: AlarmComEvent): void {
    const socket = latestSocket()
    if (!socket) {
      throw new Error('The platform never opened a socket')
    }
    socket.emit('message', Buffer.from(JSON.stringify(event)))
  }

  function contactStateOf(displayName: string): unknown {
    const accessory = api.registered.find((candidate) => candidate.displayName === displayName)
    return accessory?.services
      .flatMap((service) => service.characteristics)
      .find((characteristic) => characteristic.UUID === api.hap.Characteristic.ContactSensorState.UUID)
      ?.value
  }

  /** A targeted re-read asks for exactly one device; discovery asks for many. */
  function targetedReadsOf(deviceId: string): string[][] {
    return sensorReads.filter((ids) => ids.length === 1 && ids[0] === deviceId)
  }

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }

  beforeEach(() => {
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    sensorReads = []
    sensorOverrides = {}
    partitionAnswers = []
    sensorHolds = []
    mockMaxIdsPerRequest = 50
    mockPushWindowMs = 60_000
    mockFollowUpDelaysMs = [60_000]
    mockSettleGraceMs = 15_000
    MockWebSocket.instances.length = 0
    interceptEverything()
  })

  afterEach(() => {
    jest.useRealTimers()
    api.emit('shutdown')
  })

  it('publishes an opened door immediately rather than waiting for the re-read', async () => {
    await launch()
    await waitForSocket()
    expect(contactStateOf('Front Door')).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED)

    pushEvent(DOOR_OPENED)

    expect(contactStateOf('Front Door')).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
  })

  /**
   * Alarm.com's API lags its event stream. Measured live, a close was pushed at
   * once while the API still read the contact as open seconds later, and the
   * re-read put the tile back to open until the next poll, a minute on.
   */
  it('keeps a pushed close through stale reads until Alarm.com catches up', async () => {
    mockFollowUpDelaysMs = Array.from({ length: 20 }, () => 400)
    sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    await launch()
    await waitForSocket()
    const { CONTACT_DETECTED } = api.hap.Characteristic.ContactSensorState

    pushEvent(DOOR_CLOSED)
    expect(contactStateOf('Front Door')).toBe(CONTACT_DETECTED)
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length >= 2, { description: 'two stale reads', timeoutMs: 5_000 })
    expect(contactStateOf('Front Door')).toBe(CONTACT_DETECTED)

    delete sensorOverrides[FRONT_DOOR]
    const readsBefore = targetedReadsOf(FRONT_DOOR).length
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length > readsBefore, { description: 'a read that agrees', timeoutMs: 5_000 })
    await settle()

    expect(contactStateOf('Front Door')).toBe(CONTACT_DETECTED)
    // The event's timestamp is long past, so no delivery time is shown.
    expect(log.infoMessages.filter((message) => message.startsWith('Front Door:'))).toEqual(['Front Door: Closed (Alarm.com)'])
    // Confirmed, so the follow-up reads stop.
    const readsAfter = targetedReadsOf(FRONT_DOOR).length
    await settle()
    expect(targetedReadsOf(FRONT_DOOR)).toHaveLength(readsAfter)
  })

  /**
   * The last follow-up read is sent as the window ends and must decide. Ending
   * the wait at the window itself raced that read and skipped it, so the
   * decision fell to an older read that had not caught up.
   */
  it('lets the read sent at the end of the window decide', async () => {
    mockPushWindowMs = 3_000
    mockSettleGraceMs = 2_000
    mockFollowUpDelaysMs = [1_000, 1_000, 1_000]
    await launch()
    await waitForSocket()
    const { CONTACT_NOT_DETECTED } = api.hap.Characteristic.ContactSensorState

    pushEvent(DOOR_OPENED)
    const pushedAt = Date.now()
    // Alarm.com catches up just before the last follow-up read.
    let readsWhenCaughtUp: number | null = null
    setTimeout(() => {
      sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
      readsWhenCaughtUp = targetedReadsOf(FRONT_DOOR).length
    }, 3_200)
    // Skipping that last read was the bug, so the test waits for it.
    await waitFor(
      () => readsWhenCaughtUp !== null && targetedReadsOf(FRONT_DOOR).length > readsWhenCaughtUp,
      { description: 'the read sent at the end of the window', timeoutMs: 6_000 },
    )
    // Past the grace, when a held read would have been shown had that read not decided.
    await waitFor(
      () => Date.now() - pushedAt > mockPushWindowMs + mockSettleGraceMs + 300,
      { description: 'the grace to pass', timeoutMs: 8_000 },
    )

    expect(contactStateOf('Front Door')).toBe(CONTACT_NOT_DETECTED)
    expect(log.warnings.filter((message) => message.includes('still reports'))).toEqual([])
  })

  // A frame the plugin cannot decode may mean the door moved again, so the read decides.
  it('lets the next read decide after a frame it cannot decode', async () => {
    mockFollowUpDelaysMs = Array.from({ length: 20 }, () => 400)
    sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    await launch()
    await waitForSocket()

    pushEvent(DOOR_CLOSED)
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length >= 1, { description: 'a stale read', timeoutMs: 5_000 })
    expect(contactStateOf('Front Door')).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED)

    pushEvent({ ...DOOR_OPENED, EventType: 999 })

    await waitFor(
      () => contactStateOf('Front Door') === api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
      { description: 'the read to decide', timeoutMs: 5_000 },
    )
    expect(log.warnings.filter((message) => message.includes('still reports'))).toEqual([])
  })

  /**
   * An arm-stay bypasses an open window, and the window sends a bypass frame.
   * The frame changes no state, so a window opened just before the arm must
   * stay open while Alarm.com's API catches up. Dropping the push let a read
   * that still said closed show the open window as closed until the next poll.
   */
  it('keeps a pushed open through a bypass frame while reads have not caught up', async () => {
    mockFollowUpDelaysMs = Array.from({ length: 20 }, () => 400)
    await launch()
    await waitForSocket()
    const { CONTACT_NOT_DETECTED } = api.hap.Characteristic.ContactSensorState

    pushEvent(DOOR_OPENED)
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length >= 1, { description: 'a read that has not caught up', timeoutMs: 5_000 })
    pushEvent({ ...DOOR_OPENED, EventType: SensorBypassEventType.BYPASSED })
    const readsAtBypass = targetedReadsOf(FRONT_DOOR).length
    // The push still waits for a read that agrees, so the follow-up reads go
    // on. By the second, the read after the frame has been handled.
    await waitFor(
      () => targetedReadsOf(FRONT_DOOR).length >= readsAtBypass + 2,
      { description: 'follow-up reads after the frame that have not caught up', timeoutMs: 5_000 },
    )
    expect(contactStateOf('Front Door')).toBe(CONTACT_NOT_DETECTED)

    sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    const readsBefore = targetedReadsOf(FRONT_DOOR).length
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length > readsBefore, { description: 'a read that agrees', timeoutMs: 5_000 })
    await settle()

    expect(contactStateOf('Front Door')).toBe(CONTACT_NOT_DETECTED)
    expect(log.infoMessages.filter((message) => message.startsWith('Front Door:'))).toEqual(['Front Door: Open (Alarm.com)'])
  })

  /**
   * The follow-up reads are timed from the push so that one lands just after
   * the window ends and decides. Restarting them at a bypass frame pushed that
   * read past the grace, so an older read that had not caught up decided.
   */
  it('keeps the follow-up reads timed from the push through a bypass frame', async () => {
    mockPushWindowMs = 5_000
    mockSettleGraceMs = 1_500
    mockFollowUpDelaysMs = [1_000, 1_000, 3_000]
    await launch()
    await waitForSocket()
    const { CONTACT_NOT_DETECTED } = api.hap.Characteristic.ContactSensorState

    pushEvent(DOOR_OPENED)
    const pushedAt = Date.now()
    // Alarm.com catches up as the window ends, before the read sent then.
    setTimeout(() => {
      sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    }, mockPushWindowMs)
    // The read after the push, then the first follow-up read, both still say closed.
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length >= 2, { description: 'the first follow-up read', timeoutMs: 5_000 })
    pushEvent({ ...DOOR_OPENED, EventType: SensorBypassEventType.BYPASSED })
    await waitFor(
      () => Date.now() - pushedAt > mockPushWindowMs + mockSettleGraceMs + 300,
      { description: 'the grace to pass', timeoutMs: 9_000 },
    )

    expect(contactStateOf('Front Door')).toBe(CONTACT_NOT_DETECTED)
    expect(log.warnings.filter((message) => message.includes('still reports'))).toEqual([])
  }, 15_000)

  // The disarm clears the bypass, which again changes no state.
  it('keeps a pushed close through a cleared-bypass frame while reads have not caught up', async () => {
    mockFollowUpDelaysMs = Array.from({ length: 20 }, () => 400)
    sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    await launch()
    await waitForSocket()
    const { CONTACT_DETECTED } = api.hap.Characteristic.ContactSensorState

    pushEvent(DOOR_CLOSED)
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length >= 1, { description: 'a read that has not caught up', timeoutMs: 5_000 })
    pushEvent({ ...DOOR_CLOSED, EventType: SensorBypassEventType.BYPASS_CLEARED, QstringForExtraData: null })
    const readsAtBypass = targetedReadsOf(FRONT_DOOR).length
    // The push still waits for a read that agrees, so the follow-up reads go
    // on. By the second, the read after the frame has been handled.
    await waitFor(
      () => targetedReadsOf(FRONT_DOOR).length >= readsAtBypass + 2,
      { description: 'follow-up reads after the frame that have not caught up', timeoutMs: 5_000 },
    )
    expect(contactStateOf('Front Door')).toBe(CONTACT_DETECTED)

    delete sensorOverrides[FRONT_DOOR]
    const readsBefore = targetedReadsOf(FRONT_DOOR).length
    await waitFor(() => targetedReadsOf(FRONT_DOOR).length > readsBefore, { description: 'a read that agrees', timeoutMs: 5_000 })
    await settle()

    expect(contactStateOf('Front Door')).toBe(CONTACT_DETECTED)
    expect(log.infoMessages.filter((message) => message.startsWith('Front Door:'))).toEqual(['Front Door: Closed (Alarm.com)'])
  })

  /**
   * The pushed state is held only for a while. If Alarm.com still disagrees
   * after that, its own reading wins, so a wrong push cannot stand for good.
   */
  it('lets Alarm.com\'s reading win once the wait runs out, and warns', async () => {
    mockPushWindowMs = 1_500
    mockFollowUpDelaysMs = Array.from({ length: 20 }, () => 400)
    await launch()
    await waitForSocket()

    pushEvent(DOOR_OPENED)
    expect(contactStateOf('Front Door')).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)

    await waitFor(
      () => contactStateOf('Front Door') === api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED,
      { description: 'Alarm.com\'s reading to win', timeoutMs: 6_000 },
    )
    expect(log.warnings).toContainEqual(expect.stringMatching(/^Front Door: Alarm\.com still reports Closed \d+s after its push event said Open; showing Closed\.$/))
  })

  it('collapses a burst of frames for one device into a single re-read', async () => {
    await launch()
    await waitForSocket()

    pushEvent(openAndClosedEvent)
    pushEvent(openAndClosedEvent)
    pushEvent(openAndClosedEvent)
    await waitFor(() => targetedReadsOf(KITCHEN_WINDOW).length > 0, {
      description: 'the coalesced re-read',
      timeoutMs: 5_000,
    })
    await settle()

    expect(targetedReadsOf(KITCHEN_WINDOW)).toHaveLength(1)
  })

  /**
   * Proven by ordering rather than by elapsed time.
   *
   * Waiting a fixed second and asserting "nothing happened" had about 10ms of
   * margin: a regressed frame schedules a 750ms debounce and then waits out the
   * 1,000ms pacing gap left by discovery's last request, landing at ~990ms. On a
   * loaded machine the test passed while the behaviour it names was broken.
   * Pushing a frame that *must* produce a read and waiting for that read instead
   * gives a definite point after which the ignored frame's read cannot still be
   * pending.
   */
  it('ignores a sign-in frame, which says nothing about any device', async () => {
    await launch()
    await waitForSocket()

    pushEvent(signInEvent)
    pushEvent(DOOR_OPENED)

    await waitFor(() => targetedReadsOf(FRONT_DOOR).length > 0, {
      description: 'the re-read for the door frame that followed it',
      timeoutMs: 5_000,
    })

    // The sign-in frame names device 1234567-127. Had it enqueued a refresh, it
    // would have been coalesced into the read above rather than disappearing.
    expect(targetedReadsOf(FRONT_DOOR)).toEqual([[FRONT_DOOR]])
    expect(sensorReads.some((ids) => ids.includes('1234567-127'))).toBe(false)
  })

  it('discards a frame it cannot parse without falling over', async () => {
    await launch()
    await waitForSocket()

    const socket = latestSocket()
    socket?.emit('message', Buffer.from('<html>not a frame</html>'))
    pushEvent(DOOR_OPENED)

    await waitFor(() => targetedReadsOf(FRONT_DOOR).length > 0, {
      description: 'the re-read for the valid frame that followed it',
      timeoutMs: 5_000,
    })

    expect(targetedReadsOf(FRONT_DOOR)).toEqual([[FRONT_DOOR]])
    expect(log.errors).toEqual([])
  })

  it('re-reads every device when the poll timer fires', async () => {
    useOnlyPollTimer()
    await launch()
    sensorReads.length = 0

    jest.advanceTimersByTime(60_000)
    jest.useRealTimers()

    await waitFor(() => sensorReads.length > 0, { description: 'the poll to issue a read' })
    expect(sensorReads[0]).toEqual([FRONT_DOOR, KITCHEN_WINDOW, '1234567-15', '1234567-16'])
  })

  /**
   * A poll and the read after a push run side by side. When the poll's answer
   * was the slower one, it put the panel back to "armed" after the newer read
   * had shown it disarmed, and that stood until the next poll.
   */
  it('drops a slow answer when a read sent after it has already been shown', async () => {
    useOnlyPollTimer()
    await launch()
    const shown: unknown[] = []
    const panel = api.registered.find((accessory) => accessory.getService(api.hap.Service.SecuritySystem))
      ?.getService(api.hap.Service.SecuritySystem)
      ?.getCharacteristic(api.hap.Characteristic.SecuritySystemCurrentState)
    panel?.on('change', ({ newValue }) => shown.push(newValue))
    partitionAnswers = [{ state: 3, delayMs: 2_000 }, { state: 1, delayMs: 0 }]

    sensorReads.length = 0
    jest.advanceTimersByTime(60_000)
    await waitFor(() => partitionAnswers.length === 1, { description: 'the poll to be sent' })
    pushEvent({ ...DOOR_OPENED, DeviceId: 127, EventType: 8 })
    await waitFor(() => partitionAnswers.length === 0, { description: 'the read after the push' })
    // The poll reads the sensors once its slow partition answer is in.
    await waitFor(() => sensorReads.length > 0, { description: 'the poll to go on' })

    expect(panel?.value).toBe(api.hap.Characteristic.SecuritySystemCurrentState.DISARMED)
    expect(shown).not.toContain(api.hap.Characteristic.SecuritySystemCurrentState.AWAY_ARM)
  })

  /**
   * A large account is read in batches. The last batch goes out after the read
   * that overtook the first one, and its place among all reads was then given
   * to the whole poll.
   */
  it('drops a slow batch that a newer read has overtaken, however late the next batch goes out', async () => {
    useOnlyPollTimer()
    await launch()
    const door = api.registered.find((accessory) => accessory.displayName === 'Front Door')
      ?.getService(api.hap.Service.ContactSensor)
      ?.getCharacteristic(api.hap.Characteristic.ContactSensorState)
    const shown: unknown[] = []
    door?.on('change', ({ newValue }) => shown.push(newValue))

    mockMaxIdsPerRequest = 3
    let release: () => void = () => undefined
    sensorHolds = [new Promise((resolve) => {
      release = resolve
    })]
    sensorOverrides[FRONT_DOOR] = { state: 2, openClosedStatus: 3 }
    sensorReads.length = 0
    jest.advanceTimersByTime(60_000)
    await waitFor(() => sensorReads.length === 1, { description: 'the first batch of the poll' })
    expect(sensorReads[0]).toContain(FRONT_DOOR)

    delete sensorOverrides[FRONT_DOOR]
    pushEvent({ ...DOOR_OPENED, EventType: 8 })
    await waitFor(() => sensorReads.length === 2, { description: 'the read after the push' })
    await settle()
    release()
    await waitFor(() => sensorReads.length === 3, { description: 'the last batch' })
    expect(sensorReads[2]).not.toContain(FRONT_DOOR)
    await settle()

    expect(door?.value).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED)
    expect(shown).not.toContain(api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
  })

  it('stops polling once Homebridge shuts down', async () => {
    useOnlyPollTimer()
    await launch()
    api.emit('shutdown')
    sensorReads.length = 0

    jest.advanceTimersByTime(5 * 60_000)
    jest.useRealTimers()
    await settle()

    expect(sensorReads).toEqual([])
  })

})
