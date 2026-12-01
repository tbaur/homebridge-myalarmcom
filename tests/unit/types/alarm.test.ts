/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Sensor state resolution is the one place where a wrong answer makes HomeKit
 * show a tripped detector as safe, so every pairing verified against the live
 * account is asserted individually rather than through a table.
 */

import {
  acceptsArmingModifier,
  ArmingModifier,
  isNightArmed,
  OpenClosedStatus,
  PartitionState,
  readSensorState,
  SensorDeviceType,
  SensorState,
  supportsNightArming,
  type PartitionAttributes,
} from '../../../src/types/alarm'
import partitionsFixture from '../../fixtures/partitions.json'
import { fixtureAt } from '../../helpers/fixtures'

const livePanel = fixtureAt(partitionsFixture.data, 0, 'partitions').attributes as PartitionAttributes

describe('readSensorState', () => {
  describe('pairings verified on live hardware', () => {
    it('reads a contact sensor in state 1 as closed and untripped', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, 1, OpenClosedStatus.CLOSED)).toEqual({
        label: 'Closed',
        isTriggered: false,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reads a contact sensor in state 2 as open and tripped', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, 2, OpenClosedStatus.OPEN)).toEqual({
        label: 'Open',
        isTriggered: true,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reads a motion sensor in state 3 as idle and untripped', () => {
      expect(readSensorState(SensorDeviceType.MOTION, 3, OpenClosedStatus.CLOSED)).toEqual({
        label: 'Idle',
        isTriggered: false,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reads a motion sensor in state 4 as activated and tripped', () => {
      expect(readSensorState(SensorDeviceType.MOTION, 4, OpenClosedStatus.OPEN)).toEqual({
        label: 'Activated',
        isTriggered: true,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reads a smoke detector in state 1 as "Not Reset" without treating it as tripped', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, 1, OpenClosedStatus.CLOSED)).toEqual({
        label: 'Not Reset',
        isTriggered: false,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reads a smoke detector in state 4 as activated and tripped', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, 4, OpenClosedStatus.OPEN)).toEqual({
        label: 'Activated',
        isTriggered: true,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('labels the same raw state differently per device type', () => {
      const contact = readSensorState(SensorDeviceType.CONTACT, 1, OpenClosedStatus.CLOSED)
      const smoke = readSensorState(SensorDeviceType.SMOKE, 1, OpenClosedStatus.CLOSED)

      expect(contact.label).toBe('Closed')
      expect(smoke.label).toBe('Not Reset')
      expect(contact.isTriggered).toBe(smoke.isTriggered)
    })
  })

  describe('openClosedStatus as a uniform scale', () => {
    const restingReadings = [
      [SensorDeviceType.CONTACT, SensorState.CLOSED],
      [SensorDeviceType.MOTION, SensorState.IDLE],
      [SensorDeviceType.SMOKE, SensorState.CLOSED],
    ] as const

    const trippedReadings = [
      [SensorDeviceType.CONTACT, SensorState.OPEN],
      [SensorDeviceType.MOTION, SensorState.ACTIVE],
      [SensorDeviceType.SMOKE, SensorState.ACTIVE],
    ] as const

    it.each(restingReadings)(
      'treats openClosedStatus 2 as at rest for device type %i in state %i',
      (deviceType, state) => {
        const reading = readSensorState(deviceType, state, 2)
        expect(reading.isTriggered).toBe(false)
        expect(reading.isAmbiguous).toBe(false)
      },
    )

    it.each(trippedReadings)(
      'treats openClosedStatus 3 as tripped for device type %i in state %i',
      (deviceType, state) => {
        const reading = readSensorState(deviceType, state, 3)
        expect(reading.isTriggered).toBe(true)
        expect(reading.isAmbiguous).toBe(false)
      },
    )
  })

  describe('states this plugin has never seen', () => {
    it('falls back to openClosedStatus and flags the reading as ambiguous', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, 42, OpenClosedStatus.OPEN)).toEqual({
        label: 'Unknown',
        isTriggered: true,
        isAmbiguous: true,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('reports a tripped smoke detector rather than a safe one when the state is unfamiliar', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, 42, OpenClosedStatus.OPEN).isTriggered).toBe(true)
    })

    it('reports at rest when the unfamiliar state comes with a resting openClosedStatus', () => {
      expect(readSensorState(SensorDeviceType.MOTION, 42, OpenClosedStatus.CLOSED)).toEqual({
        label: 'Unknown',
        isTriggered: false,
        isAmbiguous: true,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('names a state the enum knows but no device type labels', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, SensorState.UNKNOWN, OpenClosedStatus.CLOSED).label)
        .toBe('UNKNOWN')
    })

    /**
     * Not a reading at all. Reporting it as at rest showed a smoke detector in
     * an unrecognised state as clear.
     */
    it('is unknown when neither the state nor openClosedStatus is usable', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, 42, OpenClosedStatus.UNKNOWN)).toEqual({
        label: 'Unknown',
        isTriggered: false,
        isAmbiguous: true,
        isDisputed: false,
        isKnown: false,
      })
    })

    it('is unknown when the state is unfamiliar and openClosedStatus is absent', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, 42)).toMatchObject({ isAmbiguous: true, isKnown: false })
    })

    it('is unknown when the state is not a number and openClosedStatus is absent', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, 'tripped')).toMatchObject({ isKnown: false })
    })

    it('falls back to openClosedStatus when the state is not a number', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, null, OpenClosedStatus.OPEN))
        .toMatchObject({ isTriggered: true, isKnown: true })
    })

    it('does not treat an unrecognised openClosedStatus as a fallback', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, 42, 7)).toMatchObject({ isKnown: false })
    })
  })

  /**
   * One of Alarm.com's two fields says tripped. Showing the other one, "closed"
   * or "no smoke", would put a safe-looking value on a sensor that may not be
   * safe, so the tripped reading wins either way round.
   */
  describe('when state and openClosedStatus disagree', () => {
    it('shows the tripped reading when only openClosedStatus says tripped', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, SensorState.CLOSED, OpenClosedStatus.OPEN)).toEqual({
        label: 'Closed',
        isTriggered: true,
        isAmbiguous: true,
        isDisputed: true,
        isKnown: true,
      })
    })

    it('shows smoke on a detector at "Not Reset" whose openClosedStatus says tripped', () => {
      expect(readSensorState(SensorDeviceType.SMOKE, SensorState.CLOSED, OpenClosedStatus.OPEN)).toMatchObject({
        label: 'Not Reset',
        isTriggered: true,
        isAmbiguous: true,
        isDisputed: true,
      })
    })

    it('shows the tripped reading when only the state says tripped', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, SensorState.OPEN, OpenClosedStatus.CLOSED)).toEqual({
        label: 'Open',
        isTriggered: true,
        isAmbiguous: true,
        isDisputed: true,
        isKnown: true,
      })
    })
  })

  describe('when openClosedStatus is unavailable', () => {
    it('trusts a recognised state without flagging ambiguity', () => {
      expect(readSensorState(SensorDeviceType.MOTION, SensorState.ACTIVE)).toEqual({
        label: 'Activated',
        isTriggered: true,
        isAmbiguous: false,
        isDisputed: false,
        isKnown: true,
      })
    })

    it('treats openClosedStatus 0 the same as an absent one', () => {
      expect(readSensorState(SensorDeviceType.MOTION, SensorState.IDLE, OpenClosedStatus.UNKNOWN)).toEqual(
        readSensorState(SensorDeviceType.MOTION, SensorState.IDLE),
      )
    })

    it('classifies the inferred wet and dry states', () => {
      expect(readSensorState(SensorDeviceType.CONTACT, SensorState.WET).isTriggered).toBe(true)
      expect(readSensorState(SensorDeviceType.CONTACT, SensorState.DRY).isTriggered).toBe(false)
    })
  })
})

describe('supportsNightArming', () => {
  it('is false for the live panel, which advertises no ArmedNight options', () => {
    expect(supportsNightArming(livePanel)).toBe(false)
  })

  it('is not swayed by supportsNightArmingSchedules being true', () => {
    expect(livePanel.supportsNightArmingSchedules).toBe(true)
    expect(supportsNightArming(livePanel)).toBe(false)
  })

  it('is true as soon as an ArmedNight entry exists, even with no modifiers listed', () => {
    const attributes: PartitionAttributes = {
      ...livePanel,
      extendedArmingOptions: { ...livePanel.extendedArmingOptions, ArmedNight: [] },
    }

    expect(supportsNightArming(attributes)).toBe(true)
  })

  it('is false when the panel reports no extended arming options at all', () => {
    const { extendedArmingOptions: _omitted, ...attributes } = livePanel

    expect(supportsNightArming(attributes)).toBe(false)
  })
})

/**
 * The distinction this pair exists to draw. Conflating them cost the tile its
 * ability to show a night-armed panel: the advertisement says what the API will
 * accept, and a panel set from its keypad answers a different question.
 */
describe('isNightArmed', () => {
  it('is true for a panel reporting state 4 that cannot be commanded there', () => {
    const attributes: PartitionAttributes = { ...livePanel, state: PartitionState.ARMED_NIGHT }

    expect(isNightArmed(attributes)).toBe(true)
    expect(supportsNightArming(attributes)).toBe(false)
  })

  it('is false for every other arming state', () => {
    const others = [
      PartitionState.UNKNOWN,
      PartitionState.DISARMED,
      PartitionState.ARMED_STAY,
      PartitionState.ARMED_AWAY,
    ]

    for (const state of others) {
      expect(isNightArmed({ ...livePanel, state })).toBe(false)
    }
  })

  /**
   * Read from `state`, not the displayed value. An active alarm shows as
   * "triggered" and would otherwise mask the arming mode underneath.
   */
  it('still reports night arming while an alarm is sounding', () => {
    const attributes: PartitionAttributes = {
      ...livePanel,
      state: PartitionState.ARMED_NIGHT,
      hasActiveAlarm: true,
    }

    expect(isNightArmed(attributes)).toBe(true)
  })
})

describe('acceptsArmingModifier', () => {
  it('accepts the modifiers the live panel advertises for stay arming', () => {
    expect(acceptsArmingModifier(livePanel, 'ArmedStay', ArmingModifier.NO_ENTRY_DELAY)).toBe(true)
    expect(acceptsArmingModifier(livePanel, 'ArmedStay', ArmingModifier.BYPASS_SENSORS)).toBe(true)
    expect(acceptsArmingModifier(livePanel, 'ArmedStay', ArmingModifier.SELECTIVELY_BYPASS_SENSORS)).toBe(true)
  })

  it('rejects silent arming, which the live panel never advertised', () => {
    expect(acceptsArmingModifier(livePanel, 'ArmedStay', ArmingModifier.SILENT_ARMING)).toBe(false)
    expect(acceptsArmingModifier(livePanel, 'ArmedAway', ArmingModifier.SILENT_ARMING)).toBe(false)
  })

  it('distinguishes modifiers per arming mode', () => {
    expect(acceptsArmingModifier(livePanel, 'ArmedAway', ArmingModifier.NO_ENTRY_DELAY)).toBe(false)
    expect(acceptsArmingModifier(livePanel, 'ArmedAway', ArmingModifier.BYPASS_SENSORS)).toBe(true)
  })

  it('rejects every modifier for a mode the panel does not offer', () => {
    expect(acceptsArmingModifier(livePanel, 'ArmedNight', ArmingModifier.NIGHT_ARMING)).toBe(false)
    expect(acceptsArmingModifier(livePanel, 'Disarmed', ArmingModifier.BYPASS_SENSORS)).toBe(false)
  })

  it('rejects every modifier when the panel reports no extended arming options', () => {
    const { extendedArmingOptions: _omitted, ...attributes } = livePanel

    expect(acceptsArmingModifier(attributes, 'ArmedStay', ArmingModifier.FORCE_ARM)).toBe(false)
  })
})
