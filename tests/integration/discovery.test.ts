/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Discovery end to end: a real sign-in exchange over nock, the real client,
 * the real accessory classes, and real HAP services behind a Homebridge API
 * double. The only thing stubbed out is the pacing delay, which has its own
 * tests and would otherwise add a second of latency per request.
 */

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

jest.mock('../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../src/utils/retry')>('../../src/utils/retry')
  return { ...actual, sleep: () => Promise.resolve() }
})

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

/** The unsupported glass break sensor is only reachable if the system lists it. */
const SYSTEM_WITH_EVERY_SENSOR = {
  data: {
    ...systemFixture.data,
    relationships: {
      ...systemFixture.data.relationships,
      sensors: {
        data: [
          ...systemFixture.data.relationships.sensors.data,
          { id: '1234567-99', type: 'devices/sensor' },
        ],
      },
    },
  },
}

function interceptSignIn(): void {
  nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
  nock(BASE_URL).post('/web/Default.aspx').reply(302, '', [
    'Set-Cookie', 'ASP.NET_SessionId=session-value; path=/; HttpOnly',
    'Set-Cookie', 'afg=csrf-value; path=/',
  ])
}

/** Answer a batched read with only the resources that were asked for. */
function replyWithRequested(resources: { id: string }[]) {
  return (request: Request): { data: { id: string }[] } => {
    const requested = new URL(request.url).searchParams.getAll('ids[]')
    return { data: resources.filter((resource) => requested.includes(resource.id)) }
  }
}

function interceptDiscovery(): void {
  nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
  nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)
  nock(BASE_URL)
    .get('/web/api/devices/partitions')
    .query(true)
    .reply(200, replyWithRequested(partitionsFixture.data))
  nock(BASE_URL)
    .get('/web/api/devices/sensors')
    .query(true)
    .reply(200, replyWithRequested(sensorsFixture.data))
}

describe('discovering an Alarm.com account', () => {
  let api: FakeHomebridgeApi
  let log: RecordingLogging

  /**
   * Homebridge starts discovery from a fire-and-forget lifecycle handler, so
   * the only signal a test has is the platform's own: "Ready" once discovery
   * has succeeded, and a failure is reported instead.
   */
  async function waitForDiscovery(): Promise<void> {
    await waitFor(
      () => log.infoMessages.some((message) => message.includes('Ready'))
        || log.errors.length > 0,
      { description: 'discovery to finish' },
    )
  }

  async function launch(overrides: Partial<MyAlarmComPlatformConfig> = {}): Promise<void> {
    new MyAlarmComPlatform(log, { ...CONFIG, ...overrides }, api.asApi())
    api.emit('didFinishLaunching')
    await waitForDiscovery()
  }

  beforeEach(() => {
    nock.cleanAll()
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    interceptSignIn()
    interceptDiscovery()
  })

  afterEach(() => {
    api.emit('shutdown')
  })

  it('publishes the panel and every supported, monitored sensor', async () => {
    await launch()

    expect(api.registeredNames).toEqual([
      'Home',
      'Front Door',
      'Kitchen Window',
      'Hallway Motion',
      'Basement Motion',
    ])
    // Pinned in full, not just to the word "Discovered". The summary counts
    // what the account holds, so it says six sensors where four accessories
    // were published: the other two are filtered as unsupported or unmonitored.
    // Those two numbers are meant to disagree, and asserting both together is
    // what would catch the filter silently swallowing a supported sensor.
    expect(expectOneMessage(log.infoMessages, 'Discovered '))
      .toBe('Discovered 1 partition(s) and 6 sensor(s)')
  })

  it('skips a device type it does not support yet', async () => {
    await launch()

    expect(api.registeredNames).not.toContain('Glass Break')
  })

  it('skips a sensor Alarm.com is not monitoring', async () => {
    await launch()

    expect(api.registeredNames).not.toContain('Upstairs Smoke')
  })

  it('publishes an unmonitored sensor when the user asks for it', async () => {
    await launch({ includeUnmonitoredSensors: true })

    expect(api.registeredNames).toContain('Upstairs Smoke')
    expect(api.registered).toHaveLength(6)
  })

  it('leaves out any device the user chose to ignore', async () => {
    await launch({ ignoredDeviceIds: ['1234567-1', '1234567-127'] })

    expect(api.registeredNames).toEqual(['Kitchen Window', 'Hallway Motion', 'Basement Motion'])
  })

  it('gives each accessory a stable identity and the standard information service', async () => {
    await launch()
    const frontDoor = api.registered.find((accessory) => accessory.displayName === 'Front Door')

    expect(frontDoor?.context).toMatchObject({
      deviceId: '1234567-1',
      kind: 'contact',
      displayName: 'Front Door',
    })
    expect(frontDoor?.UUID).toBe(api.hap.uuid.generate('myalarmcom-1234567-1'))
    expect(frontDoor?.services.some((service) => service.displayName === 'Alarm.com')).toBe(false)
  })

  it('pushes the discovered state onto the published services', async () => {
    await launch()
    const kitchenWindow = api.registered.find((accessory) => accessory.displayName === 'Kitchen Window')
    const contactState = kitchenWindow?.services
      .flatMap((service) => service.characteristics)
      .find((characteristic) => characteristic.UUID === api.hap.Characteristic.ContactSensorState.UUID)

    expect(contactState?.value).toBe(api.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
  })

  it('warns that the read-only account cannot arm the panel', async () => {
    await launch()

    expect(log.warnings.join('\n')).toMatch(/account used cannot change the arming state of "Home"/)
  })

  /**
   * A reading with no device type cannot be published or declined. Read as
   * "unsupported", it was unregistered along with its automations.
   */
  it.each([
    ['without a device type', undefined],
    ['with a device type the plugin does not know', 0],
  ])('keeps a cached sensor whose first reading arrives %s', async (_label, deviceType) => {
    nock.cleanAll()
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(partitionsFixture.data))
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(
      sensorsFixture.data.map((sensor) => (sensor.id === '1234567-1'
        ? { ...sensor, attributes: { ...sensor.attributes, deviceType } }
        : sensor)),
    ))

    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const cached = new api.platformAccessory('Front Door', api.hap.uuid.generate('myalarmcom-1234567-1'))
    cached.context = { deviceId: '1234567-1', kind: 'contact', displayName: 'Front Door' }
    platform.configureAccessory(cached as never)
    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(api.unregistered).not.toContain(cached)
    expect(log.warnings.join('\n')).toMatch(/returned no detail for 1 device/)
  })

  it('adopts an accessory Homebridge restored from its cache instead of adding it again', async () => {
    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const cached = new api.platformAccessory('Front Door', api.hap.uuid.generate('myalarmcom-1234567-1'))
    cached.context = { deviceId: '1234567-1', kind: 'contact', displayName: 'Front Door' }
    platform.configureAccessory(cached as never)

    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(api.registeredNames).not.toContain('Front Door')
    expect(api.updated).toContain(cached)
  })

  // Homebridge saves the whole cache file on each call, so one discovery makes one call.
  it('writes every restored accessory back to the cache in one call', async () => {
    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const devices = [
      { deviceId: '1234567-1', name: 'Front Door' },
      { deviceId: '1234567-2', name: 'Kitchen Window' },
    ]
    for (const { deviceId, name } of devices) {
      const cached = new api.platformAccessory(name, api.hap.uuid.generate(`myalarmcom-${deviceId}`))
      cached.context = { deviceId, kind: 'contact', displayName: name }
      platform.configureAccessory(cached as never)
    }

    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(api.updateCalls).toBe(1)
    expect(api.updated.map((accessory) => accessory.displayName).sort()).toEqual(['Front Door', 'Kitchen Window'])
  })

  /**
   * The saved context names the device. Without one the accessory was taken for
   * a device that had left the account, and was removed and added again, which
   * loses its room, name and automations. Its UUID still says which device it is.
   */
  it.each([
    ['empty', {}],
    ['missing', undefined],
  ])('keeps a cached accessory whose saved context is %s', async (_label, context) => {
    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const cached = new api.platformAccessory('Front Door', api.hap.uuid.generate('myalarmcom-1234567-1'))
    Object.assign(cached, { context })
    platform.configureAccessory(cached as never)

    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(log.errors).toEqual([])
    expect(api.unregistered).toEqual([])
    expect(api.registeredNames).not.toContain('Front Door')
    expect(cached.context).toMatchObject({ deviceId: '1234567-1', kind: 'contact' })
  })

  // The list can be a partial answer. See the rediscovery suite for the removal itself.
  it('keeps an accessory for a device the account does not list until a later check agrees', async () => {
    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const stale = new api.platformAccessory('Old Garage Door', api.hap.uuid.generate('myalarmcom-1234567-3'))
    stale.context = { deviceId: '1234567-3', kind: 'contact', displayName: 'Old Garage Door' }
    platform.configureAccessory(stale as never)

    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(api.unregistered).toEqual([])
    expect(log.warnings.join('\n')).toMatch(/no longer lists 1 device\(s\) in HomeKit: "Old Garage Door"/)
  })

  // Nobody has seen what Alarm.com answers for a device that it no longer has.
  it('reads every other device when Alarm.com refuses the one that is waiting for removal', async () => {
    nock.cleanAll()
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(partitionsFixture.data))
    nock(BASE_URL).persist().get('/web/api/devices/sensors')
      .query((query) => [query['ids[]'], query.ids].flat(2).includes('1234567-3'))
      .reply(404)
    nock(BASE_URL).persist().get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))

    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const stale = new api.platformAccessory('Old Garage Door', api.hap.uuid.generate('myalarmcom-1234567-3'))
    stale.context = { deviceId: '1234567-3', kind: 'contact', displayName: 'Old Garage Door' }
    platform.configureAccessory(stale as never)
    api.emit('didFinishLaunching')
    await waitForDiscovery()

    expect(log.errors).toEqual([])
    expect(log.warnings.join('\n')).not.toMatch(/Initial discovery failed/)
    expect(api.registeredNames).toContain('Front Door')
    expect(api.unregistered).toEqual([])
  })

  it('unregisters a cached accessory that is now ignored in config', async () => {
    const platform = new MyAlarmComPlatform(log, {
      ...CONFIG,
      ignoredDeviceIds: ['1234567-1'],
    }, api.asApi())
    const ignored = new api.platformAccessory('Front Door', api.hap.uuid.generate('myalarmcom-1234567-1'))
    ignored.context = { deviceId: '1234567-1', kind: 'contact', displayName: 'Front Door' }
    platform.configureAccessory(ignored as never)

    api.emit('didFinishLaunching')
    // Wait for Ready so #start finishes before afterEach shutdown; otherwise the
    // in-flight discovery races the next test's nock interceptors.
    await waitForDiscovery()

    expect(api.unregistered).toContain(ignored)
    expect(api.registeredNames).not.toContain('Front Door')
    // Say why it went. The ignored set was not passed to the removal on this
    // path, so a device the user chose to skip was withdrawn as "no longer on
    // the account" — which is false, and sends them to their panel looking for
    // a fault that is not there.
    const removal = expectOneMessage(log.infoMessages, 'Removing "Front Door"')
    expect(removal).toContain('which this plugin is not publishing')
    expect(removal).not.toContain('no longer on the account')
  })

  it('reports a sign-in failure without publishing anything', async () => {
    nock.cleanAll()
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(200, LOGIN_PAGE_HTML)

    new MyAlarmComPlatform(log, CONFIG, api.asApi())
    api.emit('didFinishLaunching')
    await waitFor(() => log.errors.length > 0, { description: 'the failure to be reported' })

    expect(api.registered).toEqual([])
    expect(log.errors.join('\n')).toMatch(/Initial discovery failed/)
  })

  /**
   * Homebridge publishes cached accessories with the values saved at shutdown.
   * When sign-in is rejected and startup stops, those values must not pass for
   * current, and an arm from HomeKit must not be reported as done.
   */
  it('keeps cached accessories answering "No Response" when startup stops', async () => {
    nock.cleanAll()
    nock(BASE_URL).get('/login').reply(200, LOGIN_PAGE_HTML)
    nock(BASE_URL).post('/web/Default.aspx').reply(200, LOGIN_PAGE_HTML)
    const command = nock(BASE_URL).post(/\/web\/api\/devices\/partitions\//).reply(200, {})

    const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
    const cached = new api.platformAccessory('Home', api.hap.uuid.generate('myalarmcom-1234567-127'))
    cached.context = { deviceId: '1234567-127', kind: 'partition', displayName: 'Home' }
    const panel = cached.addService(api.hap.Service.SecuritySystem)
    panel.updateCharacteristic(
      api.hap.Characteristic.SecuritySystemCurrentState,
      api.hap.Characteristic.SecuritySystemCurrentState.DISARMED,
    )
    platform.configureAccessory(cached as never)

    api.emit('didFinishLaunching')
    await waitFor(() => /Initial discovery failed/.test(log.errors.join('\n')), {
      description: 'startup to stop',
    })

    await expect(panel.getCharacteristic(api.hap.Characteristic.SecuritySystemCurrentState).handleGetRequest())
      .rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(
      panel.getCharacteristic(api.hap.Characteristic.SecuritySystemTargetState)
        .handleSetRequest(api.hap.Characteristic.SecuritySystemTargetState.AWAY_ARM),
    ).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    expect(command.isDone()).toBe(false)
  })

  /**
   * Unregistering loses rooms, names and automations, and a list missing several
   * devices at once is more often a partial answer than a panel stripped of
   * them. They are held, and keep being read, until a later check agrees.
   */
  describe('when several devices disappear from the list at once', () => {
    const SYSTEM_WITHOUT_SENSORS = {
      data: {
        ...systemFixture.data,
        relationships: { ...systemFixture.data.relationships, sensors: { data: [] } },
      },
    }

    function cache(platform: MyAlarmComPlatform, deviceId: string, displayName: string): unknown {
      const cached = new api.platformAccessory(displayName, api.hap.uuid.generate(`myalarmcom-${deviceId}`))
      cached.context = { deviceId, kind: 'contact', displayName }
      platform.configureAccessory(cached as never)
      return cached
    }

    it('keeps them, says so, and keeps asking for them', async () => {
      nock.cleanAll()
      interceptSignIn()
      nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
      nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITHOUT_SENSORS)
      nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(partitionsFixture.data))
      let requested: string[] = []
      nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, (request: Request) => {
        requested = new URL(request.url).searchParams.getAll('ids[]')
        return { data: [] }
      })

      const platform = new MyAlarmComPlatform(log, CONFIG, api.asApi())
      const frontDoor = cache(platform, '1234567-1', 'Front Door')
      const kitchenWindow = cache(platform, '1234567-2', 'Kitchen Window')
      api.emit('didFinishLaunching')
      await waitForDiscovery()

      expect(log.warnings.join('\n')).toMatch(/no longer lists 2 device\(s\) in HomeKit: "Front Door", "Kitchen Window"/)
      expect(api.unregistered).not.toContain(frontDoor)
      expect(api.unregistered).not.toContain(kitchenWindow)
      expect(requested.sort()).toEqual(['1234567-1', '1234567-2'])
    })
  })

  it('retries initial discovery after a transient failure and still reaches Ready', async () => {
    nock.cleanAll()
    interceptSignIn()
    // Exhaust the client's per-request retries, then succeed on the platform retry.
    nock(BASE_URL).get('/web/api/identities').times(3).reply(503, 'unavailable')
    interceptDiscovery()

    await launch()

    expect(log.warnings.join('\n')).toMatch(/Initial discovery failed:.*Retrying/)
    // Exactly one, because a retry that announced readiness twice would mean
    // the recovered attempt ran alongside the original rather than replacing it.
    expectOneMessage(log.infoMessages, 'Ready')
    expect(api.registered.length).toBeGreaterThan(0)
  })

  // A TypeError from an unreadable answer was taken for a plugin defect, and startup stopped for good.
  it('retries initial discovery after an answer it cannot read', async () => {
    nock.cleanAll()
    interceptSignIn()
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, 'null')
    interceptDiscovery()
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)

    await launch()

    expect(log.warnings.join('\n')).toMatch(/Initial discovery failed:.*Retrying/)
    expectOneMessage(log.infoMessages, 'Ready')
    expect(log.errors).toEqual([])
    expect(api.registered.length).toBeGreaterThan(0)
  })

  // HomeKit throws on an empty name, which stopped startup for good.
  it('names a device Alarm.com gave an empty description', async () => {
    nock.cleanAll()
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(
      partitionsFixture.data.map((partition) => ({ ...partition, attributes: { ...partition.attributes, description: '' } })),
    ))
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))

    await launch()

    expect(log.errors).toEqual([])
    expect(api.registeredNames).toContain('Partition 1')
  })

  // The entry is left out as undescribed, so it is kept rather than crashing discovery.
  it('reaches Ready when a partition comes back without attributes', async () => {
    nock.cleanAll()
    interceptSignIn()
    nock(BASE_URL).get('/web/api/identities').reply(200, identitiesFixture)
    nock(BASE_URL).get('/web/api/systems/systems/7654321').reply(200, SYSTEM_WITH_EVERY_SENSOR)
    nock(BASE_URL).get('/web/api/devices/partitions').query(true).reply(200, replyWithRequested(
      partitionsFixture.data.map(({ id, type }) => ({ id, type })),
    ))
    nock(BASE_URL).get('/web/api/devices/sensors').query(true).reply(200, replyWithRequested(sensorsFixture.data))

    await launch()

    expect(log.errors).toEqual([])
    expect(log.warnings.join('\n')).toContain('Alarm.com returned no detail for 1 device(s)')
    expectOneMessage(log.infoMessages, 'Ready')
  })

  /**
   * Homebridge does not guard a platform constructor: a throw escapes
   * `loadPlatforms()`, rejects `Server.start()`, and SIGTERMs the process. One
   * typo in this plugin's block used to take down every other plugin and every
   * accessory in the house, leaving a raw stack trace as the only explanation.
   */
  describe('when the configuration is unusable', () => {
    function launchWithoutCredentials(): MyAlarmComPlatform {
      const platform = new MyAlarmComPlatform(log, { platform: 'MyAlarmCom' }, api.asApi())
      api.emit('didFinishLaunching')
      return platform
    }

    it('reports what to fix instead of taking the bridge down', () => {
      expect(launchWithoutCredentials).not.toThrow()

      expect(log.errors.join('\n')).toMatch(/"username" is required/)
      expect(log.errors.join('\n')).toMatch(/"password" is required/)
      expect(log.errors.join('\n')).toMatch(/rest of your bridge is unaffected/)
    })

    it('publishes nothing and signs in to nothing', async () => {
      launchWithoutCredentials()
      await Promise.resolve()

      expect(api.registered).toEqual([])
      expect(log.infoMessages.join('\n')).not.toMatch(/Ready/)
      // Every interceptor is still unused: no login was even attempted.
      expect(nock.pendingMocks().length).toBeGreaterThan(0)
    })

    it('refuses a device refresh rather than reaching for a client it has none of', () => {
      const platform = launchWithoutCredentials()

      expect(() => platform.client).toThrow(/no usable configuration/)
      expect(() => platform.requestDeviceRefresh('1234567-1')).not.toThrow()
    })
  })

  it('passes the configuration warnings on to the user', () => {
    new MyAlarmComPlatform(log, { ...CONFIG, pollIntervalSeconds: 5 }, api.asApi())

    expect(log.warnings.join('\n')).toMatch(/"pollIntervalSeconds" was raised from 5 to 60 seconds/)
  })
})
