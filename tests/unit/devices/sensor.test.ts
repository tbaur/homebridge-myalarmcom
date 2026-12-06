/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * These run against real HAP services, so a characteristic that does not belong
 * on a service, or a value HAP would reject, fails here rather than in
 * somebody's Home app.
 */

import { Characteristic, HAPStatus, Service } from '@homebridge/hap-nodejs'
import { SensorAccessory, type SensorAccessoryContext } from '../../../src/devices/sensor'
import { PUSH_CONFIRM_WINDOW_MS, PUSH_SETTLE_GRACE_MS, TRANSIENT_HINT_RESET_MS } from '../../../src/settings'
import type { Resource, SensorAttributes } from '../../../src/types/alarm'
import type { ImmediateStateHint } from '../../../src/types/events'
import type { SensorServiceKind } from '../../../src/utils/mappers'
import {
  characteristicValue,
  createPlatformTestBed,
  servicesOf,
  type PlatformTestBed,
} from '../../helpers/homekit'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'
import sensorsFixture from '../../fixtures/sensors.json'
import { fixtureAt } from '../../helpers/fixtures'

const sensors = sensorsFixture.data as unknown as Resource<SensorAttributes>[]

/** The states that decoded contact events describe, as the platform passes them. */
const OPENED: ImmediateStateHint = { isTriggered: true, isTransient: false }
const CLOSED: ImmediateStateHint = { isTriggered: false, isTransient: false }
const OPENED_AND_CLOSED: ImmediateStateHint = { isTriggered: true, isTransient: true }

function sensorNamed(description: string): Resource<SensorAttributes> {
  const match = sensors.find((sensor) => sensor.attributes.description === description)
  if (!match) {
    throw new Error(`No sensor named "${description}" in the fixture`)
  }
  return match
}

function withAttributes(
  resource: Resource<SensorAttributes>,
  overrides: Partial<SensorAttributes>,
): Resource<SensorAttributes> {
  return { ...resource, attributes: { ...resource.attributes, ...overrides } }
}

/** Drop an optional attribute entirely, as a payload that omits it would. */
function withoutAttributes(
  resource: Resource<SensorAttributes>,
  key: keyof SensorAttributes,
): Resource<SensorAttributes> {
  const attributes = { ...resource.attributes }
  delete attributes[key]
  return { ...resource, attributes }
}

describe('SensorAccessory', () => {
  let log: RecordingLogger
  let bed: PlatformTestBed

  function mount(resource: Resource<SensorAttributes>, kind: SensorServiceKind): SensorAccessory {
    const context: SensorAccessoryContext = {
      deviceId: resource.id,
      kind,
      displayName: resource.attributes.description,
    }
    bed = createPlatformTestBed(context as unknown as Record<string, unknown>)
    return new SensorAccessory(bed.platform, bed.accessory, kind, log)
  }

  function service(): Service {
    return fixtureAt(servicesOf(bed.accessory), 0, 'published services')
  }

  function valueOf(target: { UUID: string }): unknown {
    return characteristicValue(service(), target)
  }

  beforeEach(() => {
    log = createRecordingLogger()
  })

  describe('service selection', () => {
    it('publishes a contact sensor service for a contact device', () => {
      mount(sensorNamed('Front Door'), 'contact')

      expect(service().UUID).toBe(Service.ContactSensor.UUID)
    })

    it('publishes a motion sensor service for a motion device', () => {
      mount(sensorNamed('Hallway Motion'), 'motion')

      expect(service().UUID).toBe(Service.MotionSensor.UUID)
    })

    it('publishes a smoke sensor service for a smoke device', () => {
      mount(sensorNamed('Upstairs Smoke'), 'smoke')

      expect(service().UUID).toBe(Service.SmokeSensor.UUID)
    })

    it('names the service after the Alarm.com description', () => {
      mount(sensorNamed('Front Door'), 'contact')

      expect(valueOf(Characteristic.Name)).toBe('Front Door')
    })

    it('reuses a service restored from the accessory cache', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      const first = service()

      const second = new SensorAccessory(bed.platform, bed.accessory, 'contact', log)
      second.update(sensorNamed('Front Door'))

      expect(servicesOf(bed.accessory)).toHaveLength(1)
      expect(accessory.deviceId).toBe('1234567-1')
      expect(service()).toBe(first)
    })
  })

  describe('update', () => {
    it('reports a closed contact sensor as contact detected', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')

      accessory.update(sensorNamed('Front Door'))

      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_DETECTED)
    })

    it('reports an open contact sensor as contact not detected', () => {
      const accessory = mount(sensorNamed('Kitchen Window'), 'contact')

      accessory.update(sensorNamed('Kitchen Window'))

      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    })

    it('reports an activated motion sensor as motion detected', () => {
      const accessory = mount(sensorNamed('Hallway Motion'), 'motion')

      accessory.update(sensorNamed('Hallway Motion'))

      expect(valueOf(Characteristic.MotionDetected)).toBe(true)
    })

    it('does not treat a smoke detector at rest as an alarm', () => {
      const accessory = mount(sensorNamed('Upstairs Smoke'), 'smoke')

      accessory.update(sensorNamed('Upstairs Smoke'))

      expect(valueOf(Characteristic.SmokeDetected))
        .toBe(Characteristic.SmokeDetected.SMOKE_NOT_DETECTED)
    })

    it('reports a tripped smoke detector', () => {
      const resource = sensorNamed('Upstairs Smoke')
      const accessory = mount(resource, 'smoke')

      accessory.update(withAttributes(resource, { state: 4, openClosedStatus: 3 }))

      expect(valueOf(Characteristic.SmokeDetected))
        .toBe(Characteristic.SmokeDetected.SMOKE_DETECTED)
    })

    it('marks a sensor inactive when Alarm.com is not monitoring it', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withAttributes(resource, { isMonitoringEnabled: false }))

      expect(valueOf(Characteristic.StatusActive)).toBe(false)
    })

    it('treats an unreported monitoring flag as monitored', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withoutAttributes(resource, 'isMonitoringEnabled'))

      expect(valueOf(Characteristic.StatusActive)).toBe(true)
    })

    it('raises a fault for a malfunctioning sensor', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withAttributes(resource, { isMalfunctioning: true }))

      expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('clears the fault when the sensor recovers', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withAttributes(resource, { isMalfunctioning: true }))
      accessory.update(withAttributes(resource, { isMalfunctioning: false }))

      expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
    })

    it('leaves the previous reading alone when the device type is unsupported', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')
      accessory.update(withAttributes(resource, { state: 2, openClosedStatus: 3 }))

      accessory.update(withAttributes(resource, { deviceType: 6 }))

      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
      expect(messagesAt(log, 'warn').join('\n')).toMatch(/unsupported device type 6/)
    })

    /**
     * A reading the plugin cannot interpret is not "closed" or "no smoke". The
     * previous value is kept, but HomeKit is told it is not current.
     */
    describe('when a reading cannot be interpreted', () => {
      it.each([
        ['an unrecognised state with no open/closed reading', { state: 42, openClosedStatus: 0 }],
        ['a state that is not a number', { state: undefined, openClosedStatus: undefined }],
        ['a type this plugin does not handle', { deviceType: 6 }],
        ['a different type than the one published', { deviceType: 2 }],
      ])('answers "No Response" with a fault for %s', async (_label, overrides) => {
        const resource = sensorNamed('Upstairs Smoke')
        const accessory = mount(resource, 'smoke')
        accessory.update(resource)

        accessory.update(withAttributes(resource, overrides as Partial<SensorAttributes>))

        await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)
        expect(accessory.isTriggered).toBeNull()
      })

      it('recovers on the next reading it can use', async () => {
        const resource = sensorNamed('Upstairs Smoke')
        const accessory = mount(resource, 'smoke')
        accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 0 }))

        accessory.update(resource)

        await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
          .resolves.toBe(Characteristic.SmokeDetected.SMOKE_NOT_DETECTED)
        expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
        expect(accessory.isTriggered).toBe(false)
      })

      it('does not count as an open contact', () => {
        const resource = sensorNamed('Kitchen Window')
        const accessory = mount(resource, 'contact')
        accessory.update(resource)

        accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 0 }))

        expect(accessory.isOpenContact).toBe(false)
      })

      it('says so once per run, and again after a usable reading', () => {
        const resource = sensorNamed('Upstairs Smoke')
        const unknown = withAttributes(resource, { state: 42, openClosedStatus: 0 })
        const accessory = mount(resource, 'smoke')

        accessory.update(unknown)
        accessory.update(unknown)
        accessory.update(resource)
        accessory.update(unknown)

        const warnings = messagesAt(log, 'warn').filter((line) => line.includes('neither of which'))
        expect(warnings).toHaveLength(2)
        expect(messagesAt(log, 'info')).toContain('Sensor "Upstairs Smoke" is sending readings this plugin can use again.')
      })

      // The two warnings name different problems; one must not silence the other.
      it('still warns after a mismatch warning for the same sensor', () => {
        const resource = sensorNamed('Front Door')
        const accessory = mount(resource, 'contact')

        accessory.update(withAttributes(resource, { state: 1, openClosedStatus: 3 }))
        accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 0 }))

        const warnings = messagesAt(log, 'warn').join('\n')
        expect(warnings).toMatch(/matched pair/)
        expect(warnings).toMatch(/neither of which this plugin recognises/)
      })

      it('stays "No Response" when it stops being stale', async () => {
        const resource = sensorNamed('Upstairs Smoke')
        const accessory = mount(resource, 'smoke')
        accessory.update(resource)
        accessory.setStale(true)
        accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 0 }))

        accessory.setStale(false)

        await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)
      })
    })

    it('warns about a reading it cannot reconcile, and says what it assumed', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withAttributes(resource, { state: 1, openClosedStatus: 3 }))

      const warning = messagesAt(log, 'warn').join('\n')
      expect(warning).toMatch(/does not recognise as a matched pair/)
      expect(warning).toMatch(/Treating it as "Open"/)
      expect(warning).toMatch(/please report this/)
    })

    // The state is unknown, so the tile follows openClosedStatus; the line says what the tile shows.
    it('names the value it shows when it falls back to the open/closed reading', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')

      accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 3 }))

      expect(messagesAt(log, 'warn').join('\n')).toMatch(/Treating it as "Open"/)
      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    })

    it('stays quiet about a reading that reconciles', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')

      accessory.update(sensorNamed('Front Door'))

      expect(log.warn).not.toHaveBeenCalled()
    })

    /**
     * `update` runs for every sensor on every poll cycle, so an unconditional
     * warning is 1,440 identical lines a day at the minimum poll interval —
     * indefinitely, since neither condition clears on its own.
     */
    describe('warning about a condition that will not clear', () => {
      it('reports an unresolvable reading once, not once per poll', () => {
        const resource = withAttributes(sensorNamed('Front Door'), { state: 1, openClosedStatus: 3 })
        const accessory = mount(resource, 'contact')

        accessory.update(resource)
        accessory.update(resource)
        accessory.update(resource)

        expect(messagesAt(log, 'warn')).toHaveLength(1)
      })

      it('reports an unsupported device type once, not once per poll', () => {
        const resource = withAttributes(sensorNamed('Front Door'), { deviceType: 6 })
        const accessory = mount(resource, 'contact')

        accessory.update(resource)
        accessory.update(resource)

        expect(messagesAt(log, 'warn')).toHaveLength(1)
      })

      it('speaks up again if the ambiguity clears and then returns', () => {
        const ambiguous = withAttributes(sensorNamed('Front Door'), { state: 1, openClosedStatus: 3 })
        const accessory = mount(ambiguous, 'contact')

        accessory.update(ambiguous)
        accessory.update(sensorNamed('Front Door'))
        accessory.update(ambiguous)

        expect(messagesAt(log, 'warn')).toHaveLength(2)
      })
    })

    /**
     * The tile shows the tripped value when the two readings disagree. Logging
     * Alarm.com's text for the resting state instead put "Not Reset" in the log
     * while HomeKit and PagerDuty showed smoke.
     */
    it('logs the value the tile shows when the two readings disagree', () => {
      const smoke = sensorNamed('Upstairs Smoke')
      const accessory = mount(smoke, 'smoke')

      accessory.update(withAttributes(smoke, { state: 4, openClosedStatus: 3 }))
      accessory.update(withAttributes(smoke, { state: 1, openClosedStatus: 3 }))
      expect(messagesAt(log, 'info')).not.toContain('Upstairs Smoke: Not Reset (Plugin poll)')

      accessory.update(withAttributes(smoke, { state: 1, openClosedStatus: 2 }))
      expect(messagesAt(log, 'info')).toContain('Upstairs Smoke: Not Reset (Plugin poll)')
    })

    it('says a contact is open when only its open/closed reading says so', () => {
      const door = sensorNamed('Front Door')
      const accessory = mount(door, 'contact')
      accessory.update(withAttributes(door, { state: 1, openClosedStatus: 2 }))

      accessory.update(withAttributes(door, { state: 1, openClosedStatus: 3 }))

      expect(messagesAt(log, 'info')).toEqual(['Front Door: Open (Plugin poll)'])
      expect(accessory.isOpenContact).toBe(true)
      expect(accessory.isReadingDisputed).toBe(true)
    })

    it('logs the first reading at debug and later changes at info', () => {
      const closed = withAttributes(sensorNamed('Front Door'), { state: 1, openClosedStatus: 2 })
      const open = withAttributes(sensorNamed('Front Door'), { state: 2, openClosedStatus: 3 })
      const accessory = mount(closed, 'contact')

      accessory.update(closed)
      expect(messagesAt(log, 'debug')).toContain('Front Door: Closed (Plugin poll)')
      expect(messagesAt(log, 'info')).toEqual([])

      accessory.update(open)
      expect(messagesAt(log, 'info')).toContain('Front Door: Open (Plugin poll)')

      accessory.update(open)
      expect(messagesAt(log, 'info').filter((message) => message === 'Front Door: Open (Plugin poll)')).toHaveLength(1)
    })

    it('logs motion Activated/Idle and smoke Activated/Not Reset on change', () => {
      const motion = mount(sensorNamed('Basement Motion'), 'motion')
      motion.update(sensorNamed('Basement Motion'))
      motion.update(withAttributes(sensorNamed('Basement Motion'), { state: 4, openClosedStatus: 3 }))
      expect(messagesAt(log, 'info')).toContain('Basement Motion: Activated (Plugin poll)')

      log.info.mockClear()
      const smoke = mount(sensorNamed('Upstairs Smoke'), 'smoke')
      smoke.update(sensorNamed('Upstairs Smoke'))
      smoke.update(withAttributes(sensorNamed('Upstairs Smoke'), { state: 4, openClosedStatus: 3 }))
      expect(messagesAt(log, 'info')).toContain('Upstairs Smoke: Activated (Plugin poll)')
    })

    it('logs event-hinted contact changes at info after the first reading', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.update(withAttributes(sensorNamed('Front Door'), { state: 1, openClosedStatus: 2 }))

      accessory.notePush(820, OPENED)
      accessory.applyImmediateState(true)

      expect(messagesAt(log, 'info')).toEqual(['Front Door: Open (Alarm.com | Delivery: 820ms)'])
    })

    it('names Alarm.com without a delivery time when the event had none to trust', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.update(withAttributes(sensorNamed('Front Door'), { state: 1, openClosedStatus: 2 }))

      accessory.notePush(null, OPENED)
      accessory.applyImmediateState(true)

      expect(messagesAt(log, 'info')).toEqual(['Front Door: Open (Alarm.com)'])
    })

    // The push changed nothing, so the close that a read finds next was not pushed.
    it('names the poll for a change a read finds after a push for the state already showing', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.update(withAttributes(sensorNamed('Front Door'), { state: 2, openClosedStatus: 3 }))

      accessory.notePush(820, OPENED)
      accessory.applyImmediateState(true)
      accessory.update(sensorNamed('Front Door'))

      expect(messagesAt(log, 'info')).toEqual(['Front Door: Closed (Plugin poll)'])
    })
  })

  // "No smoke" from an hour ago is not a safe answer.
  describe('isBypassed', () => {
    // The arming check reads it separately, so an open contact stays open.
    it('follows Alarm.com\'s flag on each read without hiding the open contact', () => {
      const open = sensorNamed('Kitchen Window')
      const accessory = mount(open, 'contact')

      accessory.update(withAttributes(open, { isBypassed: true }))
      expect(accessory.isBypassed).toBe(true)
      expect(accessory.isOpenContact).toBe(true)

      accessory.update(open)
      expect(accessory.isBypassed).toBe(false)
    })
  })

  describe('when the platform marks the reading stale', () => {
    it('answers "No Response" and raises a fault until it is current again', async () => {
      const accessory = mount(sensorNamed('Upstairs Smoke'), 'smoke')
      accessory.update(sensorNamed('Upstairs Smoke'))

      accessory.setStale(true)

      await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)

      accessory.setStale(false)

      await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
        .resolves.toBe(Characteristic.SmokeDetected.SMOKE_NOT_DETECTED)
      expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
    })

    // An old "open" would refuse an arm over a door that may well be shut now.
    it('does not count as an open contact while stale', () => {
      const accessory = mount(sensorNamed('Kitchen Window'), 'contact')
      accessory.update(sensorNamed('Kitchen Window'))
      expect(accessory.isOpenContact).toBe(true)

      accessory.setStale(true)

      expect(accessory.isOpenContact).toBe(false)
    })

    it('keeps the fault through a reading that arrives while still stale', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.setStale(true)

      accessory.update(sensorNamed('Front Door'))

      expect(valueOf(Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })
  })

  describe('answering a HomeKit read', () => {
    // "Closed" or "no smoke" is not a safe guess for a sensor nobody has read.
    it('answers "No Response" before the first reading', async () => {
      mount(sensorNamed('Upstairs Smoke'), 'smoke')

      await expect(service().getCharacteristic(Characteristic.SmokeDetected).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    it('answers with the latest reading', async () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.update(withAttributes(sensorNamed('Front Door'), { state: 2, openClosedStatus: 3 }))

      await expect(service().getCharacteristic(Characteristic.ContactSensorState).handleGetRequest())
        .resolves.toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    })

    it('answers with a state taken from a push event', async () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')
      accessory.update(sensorNamed('Front Door'))
      accessory.applyImmediateState(true)

      await expect(service().getCharacteristic(Characteristic.ContactSensorState).handleGetRequest())
        .resolves.toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    })
  })

  describe('applyImmediateState', () => {
    it('opens a contact sensor without waiting for a reading', () => {
      const accessory = mount(sensorNamed('Front Door'), 'contact')

      accessory.applyImmediateState(true)

      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
    })

    it('closes a contact sensor without waiting for a reading', () => {
      const resource = sensorNamed('Front Door')
      const accessory = mount(resource, 'contact')
      accessory.update(withAttributes(resource, { state: 2, openClosedStatus: 3 }))

      accessory.applyImmediateState(false)

      expect(valueOf(Characteristic.ContactSensorState))
        .toBe(Characteristic.ContactSensorState.CONTACT_DETECTED)
    })

    /**
     * Reads answer "No Response" for such a sensor, but a pushed value still
     * reaches the Home app and runs "door closed" automations. Only a read may
     * change what is shown.
     */
    describe('for a sensor whose state cannot be confirmed', () => {
      beforeEach(() => {
        jest.useFakeTimers()
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it.each([
        ['stale', (accessory: SensorAccessory, resource: Resource<SensorAttributes>): void => {
          accessory.update(resource)
          accessory.setStale(true)
        }],
        ['unreadable', (accessory: SensorAccessory, resource: Resource<SensorAttributes>): void => {
          accessory.update(resource)
          accessory.update(withAttributes(resource, { state: 42, openClosedStatus: 0 }))
        }],
      ])('ignores a push event while %s', async (_label, makeUnconfirmed) => {
        const resource = sensorNamed('Kitchen Window')
        const accessory = mount(resource, 'contact')
        makeUnconfirmed(accessory, resource)
        const infoBefore = messagesAt(log, 'info').length

        accessory.applyImmediateState(false)
        accessory.applyImmediateState(true, true)

        expect(valueOf(Characteristic.ContactSensorState))
          .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(jest.getTimerCount()).toBe(0)
        expect(messagesAt(log, 'info')).toHaveLength(infoBefore)
        await expect(service().getCharacteristic(Characteristic.ContactSensorState).handleGetRequest())
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })
    })

    /**
     * Alarm.com's API lags its event stream. Measured live, a close was pushed
     * at once while the API still read the contact as open seconds later, and
     * letting that read win showed a shut door as open for a minute.
     */
    describe('against reads that have not caught up', () => {
      const door = sensorNamed('Front Door')
      const open = withAttributes(door, { state: 2, openClosedStatus: 3 })

      beforeEach(() => {
        jest.useFakeTimers()
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it('keeps a pushed close through a read that still says open', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)

        accessory.notePush(null, CLOSED)
        accessory.applyImmediateState(false)
        accessory.update(open)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_DETECTED)
        expect(accessory.hasUnconfirmedPush).toBe(true)
        expect(messagesAt(log, 'info')).toEqual(['Front Door: Closed (Alarm.com)'])
      })

      it('confirms the pushed state once a read agrees', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.notePush(null, CLOSED)
        accessory.applyImmediateState(false)
        accessory.update(open)

        accessory.update(door)

        expect(accessory.hasUnconfirmedPush).toBe(false)
        expect(messagesAt(log, 'info')).toEqual(['Front Door: Closed (Alarm.com)'])
        expect(messagesAt(log, 'warn')).toEqual([])
      })

      // The read sent at the end of the window can fail; the latest held read must still win.
      it('shows the latest held read when no read arrives after the window', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.applyImmediateState(false)
        accessory.update(open)

        jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS)
        expect(accessory.hasUnconfirmedPush).toBe(true)
        jest.advanceTimersByTime(PUSH_SETTLE_GRACE_MS)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(accessory.hasUnconfirmedPush).toBe(false)
        expect(messagesAt(log, 'warn')).toEqual([
          `Front Door: Alarm.com still reports Open ${(PUSH_CONFIRM_WINDOW_MS + PUSH_SETTLE_GRACE_MS) / 1_000}s after its push event said Closed; showing Open.`,
        ])
      })

      // A door that reopened is open, whatever the held push says, so the arming check must see it.
      it('reports a held read that says open', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.applyImmediateState(false)
        accessory.update(open)

        expect(accessory.isOpenContact).toBe(false)
        expect(accessory.isHeldOpen).toBe(true)
      })

      it('lets the next read decide once the push is dropped', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.applyImmediateState(false)

        accessory.dropPushedState()
        accessory.update(open)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(messagesAt(log, 'warn')).toEqual([])
      })

      // An open-and-close pulse is not the state before the next event.
      it('treats a door as shut before an open that follows an open-and-close pulse', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.applyImmediateState(true, true)

        accessory.applyImmediateState(true)
        accessory.update(door)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(accessory.hasUnconfirmedPush).toBe(true)
      })

      it('forgets a push and its pulse once the reading cannot be interpreted', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.applyImmediateState(true, true)

        accessory.update(withAttributes(door, { state: 42, openClosedStatus: 0 }))
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(accessory.hasUnconfirmedPush).toBe(false)
        expect(messagesAt(log, 'info')).not.toContainEqual(expect.stringMatching(/^Front Door: Closed /))
      })

      it('does not end a pulse by publishing while the reading is stale', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.applyImmediateState(true, true)

        accessory.setStale(true)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(messagesAt(log, 'info')).not.toContainEqual(expect.stringMatching(/^Front Door: Closed /))
      })

      // A push from before an outage says nothing about the state after it.
      it('forgets a push once the reading goes stale', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.applyImmediateState(false)

        accessory.setStale(true)

        expect(accessory.hasUnconfirmedPush).toBe(false)
      })

      // The pulse ending is not a new event, so it must not restart the wait.
      it('times the wait from an open-and-close event, not from the end of its pulse', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.applyImmediateState(true, true)

        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)
        expect(accessory.hasUnconfirmedPush).toBe(true)

        jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS + PUSH_SETTLE_GRACE_MS - TRANSIENT_HINT_RESET_MS)
        expect(accessory.hasUnconfirmedPush).toBe(false)
      })

      // Only the state from before the event can be the API lagging; a door opened again is news.
      it('shows a read that differs from the state before the event at once', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.applyImmediateState(true, true)

        accessory.update(open)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(accessory.hasUnconfirmedPush).toBe(false)
      })

      it('lets a read that still disagrees win once the wait runs out, and warns', () => {
        const accessory = mount(door, 'contact')
        accessory.update(open)
        accessory.applyImmediateState(false)

        jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS)
        accessory.update(open)

        expect(valueOf(Characteristic.ContactSensorState)).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
        expect(accessory.hasUnconfirmedPush).toBe(false)
        expect(messagesAt(log, 'warn')).toEqual([
          `Front Door: Alarm.com still reports Open ${PUSH_CONFIRM_WINDOW_MS / 1_000}s after its push event said Closed; showing Open.`,
        ])
      })
    })

    /**
     * An open-and-close frame means the door has *already* shut. The confirming
     * read normally clears the pulse within a couple of seconds; if that read
     * fails, this timer is what stops a shut door showing open until the next
     * poll — up to a day at the maximum poll interval.
     */
    describe('a momentary pulse the confirming read never clears', () => {
      beforeEach(() => {
        jest.useFakeTimers()
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it('returns to rest on its own', () => {
        const accessory = mount(sensorNamed('Front Door'), 'contact')

        accessory.applyImmediateState(true, true)
        expect(valueOf(Characteristic.ContactSensorState))
          .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)

        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(valueOf(Characteristic.ContactSensorState))
          .toBe(Characteristic.ContactSensorState.CONTACT_DETECTED)
      })

      it('defers to a real reading rather than fighting it', () => {
        const resource = withAttributes(sensorNamed('Front Door'), { state: 2, openClosedStatus: 3 })
        const accessory = mount(resource, 'contact')

        accessory.applyImmediateState(true, true)
        accessory.update(resource)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(valueOf(Characteristic.ContactSensorState))
          .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
      })

      it('leaves no timer behind once disposed', () => {
        const accessory = mount(sensorNamed('Front Door'), 'contact')
        accessory.applyImmediateState(true, true)
        expect(jest.getTimerCount()).toBeGreaterThan(0)

        accessory.dispose()

        expect(jest.getTimerCount()).toBe(0)
      })

      it('does not reset a sustained open', () => {
        const accessory = mount(sensorNamed('Front Door'), 'contact')

        accessory.applyImmediateState(true, false)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(valueOf(Characteristic.ContactSensorState))
          .toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED)
      })
    })

    // One event, two changes: the door opened and shut again.
    describe('the change lines for an open-and-closed event', () => {
      beforeEach(() => {
        jest.useFakeTimers()
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it('names Alarm.com for the close a read confirms, without repeating the delivery time', () => {
        const accessory = mount(sensorNamed('Front Door'), 'contact')
        accessory.update(sensorNamed('Front Door'))

        accessory.notePush(820, OPENED_AND_CLOSED)
        accessory.applyImmediateState(true, true)
        jest.advanceTimersByTime(1_000)
        accessory.update(sensorNamed('Front Door'))

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 820ms)',
          'Front Door: Closed (Alarm.com)',
        ])
      })

      it('names Alarm.com for the close when the pulse ends with no read', () => {
        const accessory = mount(sensorNamed('Front Door'), 'contact')
        accessory.update(sensorNamed('Front Door'))

        accessory.notePush(820, OPENED_AND_CLOSED)
        accessory.applyImmediateState(true, true)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 820ms)',
          'Front Door: Closed (Alarm.com)',
        ])
      })

      // The open was already showing, so the close is the event's only change line, and nothing after it is the event's.
      it('names Alarm.com, with the delivery time, for the close when the door already showed open', () => {
        const door = sensorNamed('Front Door')
        const open = withAttributes(door, { state: 2, openClosedStatus: 3 })
        const accessory = mount(door, 'contact')
        accessory.update(open)

        accessory.notePush(820, OPENED_AND_CLOSED)
        accessory.applyImmediateState(true, true)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)
        accessory.update(door)
        accessory.update(open)

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Closed (Alarm.com | Delivery: 820ms)',
          'Front Door: Open (Plugin poll)',
        ])
      })

      // An open pushed while the pulse still shows open keeps the door open, and the pulse's close never comes.
      it('names the poll for a close after an open replaced the event before it ended', () => {
        const door = sensorNamed('Front Door')
        const open = withAttributes(door, { state: 2, openClosedStatus: 3 })
        const accessory = mount(door, 'contact')
        accessory.update(door)

        accessory.notePush(500, OPENED_AND_CLOSED)
        accessory.applyImmediateState(true, true)
        jest.advanceTimersByTime(1_000)
        accessory.notePush(300, OPENED)
        accessory.applyImmediateState(true)
        jest.advanceTimersByTime(TRANSIENT_HINT_RESET_MS)
        accessory.update(open)
        accessory.update(door)

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 500ms)',
          'Front Door: Closed (Plugin poll)',
        ])
      })

      // Alarm.com's word for the state can change while the tile stays open.
      it('names Alarm.com for the close after a read that words the open differently', () => {
        const door = sensorNamed('Front Door')
        const accessory = mount(door, 'contact')
        accessory.update(door)

        accessory.notePush(820, OPENED_AND_CLOSED)
        accessory.applyImmediateState(true, true)
        accessory.update(withAttributes(door, { state: 4, openClosedStatus: 3 }))
        accessory.update(door)

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 820ms)',
          'Front Door: Closed (Alarm.com)',
        ])
      })
    })

    // A push for the state already showing changes nothing, whatever Alarm.com called that state.
    describe('the change lines when Alarm.com words a state differently', () => {
      const door = sensorNamed('Front Door')
      const openWordedActive = withAttributes(door, { state: 4, openClosedStatus: 3 })

      it('logs no change for a push of the open a differently worded read already showed', () => {
        const accessory = mount(door, 'contact')
        accessory.update(openWordedActive)

        accessory.notePush(820, OPENED)
        accessory.applyImmediateState(true)
        accessory.update(openWordedActive)
        accessory.update(door)

        expect(messagesAt(log, 'info')).toEqual(['Front Door: Closed (Plugin poll)'])
      })
    })

    // The state is not shown at the push, so the read that follows is what finds it.
    describe('the change lines for a push the sensor cannot show', () => {
      const door = sensorNamed('Front Door')
      const open = withAttributes(door, { state: 2, openClosedStatus: 3 })

      it('names Alarm.com for the open a read finds after a push while the sensor was stale', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.setStale(true)

        accessory.notePush(820, OPENED)
        accessory.applyImmediateState(true)
        accessory.setStale(false)
        accessory.update(open)
        accessory.update(door)

        expect(messagesAt(log, 'info')).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 820ms)',
          'Front Door: Closed (Plugin poll)',
        ])
      })

      // A read that has not caught up shows the old state, which is not a change and says nothing about the push.
      it('names Alarm.com for the open a read finds after a lagging read, when the push came while the sensor was stale', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.setStale(true)

        accessory.notePush(820, OPENED)
        accessory.applyImmediateState(true)
        accessory.setStale(false)
        accessory.update(door)
        accessory.update(open)

        expect(messagesAt(log, 'info')).toEqual(['Front Door: Open (Alarm.com | Delivery: 820ms)'])
      })

      it('names Alarm.com for the open a read finds after a push while the sensor was unreadable', () => {
        const accessory = mount(door, 'contact')
        accessory.update(door)
        accessory.update(withAttributes(door, { state: 99, openClosedStatus: 0 }))

        accessory.notePush(820, OPENED)
        accessory.applyImmediateState(true)
        accessory.update(open)
        accessory.update(door)

        expect(messagesAt(log, 'info').filter((message) => message.startsWith('Front Door: '))).toEqual([
          'Front Door: Open (Alarm.com | Delivery: 820ms)',
          'Front Door: Closed (Plugin poll)',
        ])
      })
    })

    it('triggers a motion sensor', () => {
      const accessory = mount(sensorNamed('Hallway Motion'), 'motion')

      accessory.applyImmediateState(true)

      expect(valueOf(Characteristic.MotionDetected)).toBe(true)
    })

    it('triggers a smoke detector', () => {
      const accessory = mount(sensorNamed('Upstairs Smoke'), 'smoke')

      accessory.applyImmediateState(true)

      expect(valueOf(Characteristic.SmokeDetected))
        .toBe(Characteristic.SmokeDetected.SMOKE_DETECTED)
    })
  })
})
