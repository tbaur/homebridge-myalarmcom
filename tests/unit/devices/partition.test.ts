/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Arming requests are driven through HAP's own write path, so the HAP status
 * codes the Home app would see are what these tests assert on.
 */

import { Accessory, Characteristic, HAPStatus, Service } from '@homebridge/hap-nodejs'
import { PartitionAccessory, type PartitionAccessoryContext } from '../../../src/devices/partition'
import {
  ApiParseError,
  ApiResponseError,
  CommandNotSentError,
  NetworkError,
  OperationAbortedError,
  SessionRedirectedError,
  TimeoutError,
} from '../../../src/errors'
import type { PartitionAttributes, Resource } from '../../../src/types/alarm'
import { HomeKitSecurityState, HomeKitSecurityTarget } from '../../../src/utils/mappers'
import {
  characteristicValue,
  createPlatformTestBed,
  servicesOf,
  type PlatformTestBed,
} from '../../helpers/homekit'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'
import partitionsFixture from '../../fixtures/partitions.json'
import { fixtureAt } from '../../helpers/fixtures'
import { PARTITION_COMMAND_DEADLINE_MS, PARTITION_TARGET_SETTLE_MS } from '../../../src/settings'

const livePartition = partitionsFixture.data[0] as unknown as Resource<PartitionAttributes>

function withAttributes(overrides: Partial<PartitionAttributes>): Resource<PartitionAttributes> {
  return { ...livePartition, attributes: { ...livePartition.attributes, ...overrides } }
}

/** A panel the account may control, unlike the read-only one in the fixture. */
const controllable = withAttributes({ hasPermissionToChangeState: true })

describe('PartitionAccessory', () => {
  let log: RecordingLogger
  let bed: PlatformTestBed
  let accessory: PartitionAccessory

  function mount(
    options: {
      isSensorBypassAllowed?: boolean
      isHomeKitArmingAllowed?: boolean
      openContacts?: string[]
      bypassedContacts?: string[]
      disputedContacts?: string[]
    } = {},
  ): PartitionAccessory {
    const context: PartitionAccessoryContext = {
      deviceId: livePartition.id,
      kind: 'partition',
      displayName: 'Home',
    }
    bed = createPlatformTestBed(context as unknown as Record<string, unknown>, options)
    accessory = new PartitionAccessory(bed.platform, bed.accessory, log)
    return accessory
  }

  /** Re-mount as a user who has opted in to bypassing open sensors. */
  function mountWithBypassAllowed(): void {
    mount({ isSensorBypassAllowed: true })
    bed.commandPartition.mockResolvedValue(livePartition)
  }

  function service(): Service {
    return fixtureAt(servicesOf(bed.accessory), 0, 'published services')
  }

  function targetCharacteristic(): Characteristic {
    return service().getCharacteristic(Characteristic.SecuritySystemTargetState)
  }

  function currentCharacteristic(): Characteristic {
    return service().getCharacteristic(Characteristic.SecuritySystemCurrentState)
  }

  async function expectNoResponse(): Promise<void> {
    for (const characteristic of [currentCharacteristic(), targetCharacteristic()]) {
      await expect(characteristic.handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }

  /** Write a target state the way HAP does when the Home app asks. */
  async function requestTarget(value: number): Promise<unknown> {
    return targetCharacteristic().handleSetRequest(value)
  }

  beforeEach(() => {
    log = createRecordingLogger()
    mount()
    bed.commandPartition.mockResolvedValue(livePartition)
  })

  /**
   * A reading from long ago is no more trustworthy than none. A panel shown as
   * disarmed from an hour back looks exactly like one that is disarmed now.
   */
  describe('when the platform marks the reading stale', () => {
    function faultValue(): unknown {
      return characteristicValue(service(), Characteristic.StatusFault)
    }

    it('answers "No Response" and raises a fault', async () => {
      accessory.update(withAttributes({ state: 1 }))

      accessory.setStale(true)

      await expect(service().getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await expect(targetCharacteristic().handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(faultValue()).toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('keeps the fault through a reading that arrives while still stale', () => {
      accessory.setStale(true)
      accessory.update(withAttributes({ state: 1 }))

      expect(faultValue()).toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('answers again, with Alarm.com\'s own fault flag, once current', async () => {
      accessory.update(withAttributes({ state: 3, isMalfunctioning: true }))
      accessory.setStale(true)

      accessory.setStale(false)

      await expect(service().getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
        .resolves.toBe(HomeKitSecurityState.AWAY_ARM)
      expect(faultValue()).toBe(Characteristic.StatusFault.GENERAL_FAULT)

      accessory.update(withAttributes({ state: 3, isMalfunctioning: false }))
      expect(faultValue()).toBe(Characteristic.StatusFault.NO_FAULT)
    })
  })

  describe('publishing the service', () => {
    it('publishes a security system named after the partition', () => {
      expect(service().UUID).toBe(Service.SecuritySystem.UUID)
      expect(characteristicValue(service(), Characteristic.Name)).toBe('Home')
    })

    it('answers a state read from the last known attributes', async () => {
      accessory.update(withAttributes({ state: 3 }))

      const current = service().getCharacteristic(Characteristic.SecuritySystemCurrentState)

      await expect(current.handleGetRequest()).resolves.toBe(HomeKitSecurityState.AWAY_ARM)
    })

    /**
     * The alarm is sounding and no target has ever been published, because the
     * very first reading arrived mid-alarm. The fallback once supplied "Disarm",
     * telling the Home app and any automation reading it that a house with its
     * alarm going off was unarmed. Refusing instead turned the whole tile to
     * "No Response" for as long as the alarm lasted, although Alarm.com keeps
     * reporting the arming mode underneath.
     */
    it('answers with the panel\'s own arming mode when an alarm arrives before any target', async () => {
      accessory.update(withAttributes({ state: 2, hasActiveAlarm: true }))

      await expect(targetCharacteristic().handleGetRequest())
        .resolves.toBe(HomeKitSecurityTarget.STAY_ARM)
      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.STAY_ARM)
    })

    // With no arming mode to go on there is genuinely no honest answer.
    it('refuses the arming mode read when that first alarm comes with a mode it does not know', async () => {
      accessory.update(withAttributes({ state: 0, hasActiveAlarm: true }))

      await expect(targetCharacteristic().handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    it('answers an arming mode read from the last known attributes', async () => {
      accessory.update(withAttributes({ state: 2 }))

      await expect(targetCharacteristic().handleGetRequest())
        .resolves.toBe(HomeKitSecurityTarget.STAY_ARM)
    })

    /**
     * The one answer a security accessory must never invent. A restart during
     * an Alarm.com outage leaves the panel's real state unknown, and answering
     * "disarmed" told the Home app, and any automation reading this accessory,
     * that a possibly-armed panel was safe. Refusing the read is what makes
     * HomeKit show "No Response" instead of a fabricated state.
     */
    describe('before Alarm.com has reported anything', () => {
      it('refuses to answer the panel state rather than reporting disarmed', async () => {
        const current = service().getCharacteristic(Characteristic.SecuritySystemCurrentState)

        await expect(current.handleGetRequest())
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })

      it('refuses to answer the arming mode rather than reporting disarm', async () => {
        await expect(targetCharacteristic().handleGetRequest())
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      })
    })

    it('exposes the device id it was configured with', () => {
      expect(accessory.deviceId).toBe('1234567-127')
    })
  })

  describe('update', () => {
    it('pushes the arming state into HomeKit', () => {
      accessory.update(withAttributes({ state: 2 }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.STAY_ARM)
    })

    it('shows a triggered alarm even while the panel still reports armed away', () => {
      accessory.update(withAttributes({ state: 3, hasActiveAlarm: true }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.ALARM_TRIGGERED)
      expect(messagesAt(log, 'warn').join('\n')).toMatch(/active alarm on "Home"/)
    })

    /**
     * `ALARM_TRIGGERED` is 4, which is a legal *current* state and an illegal
     * *target*: HAP caps the target at 3 and silently rewrote 4 to 3. So during an
     * alarm the Home app tile read "Triggered" while its own control read
     * "Disarm", and HAP emitted a characteristic warning on every poll for the
     * duration of the alarm. The panel is still armed in whatever mode it was, so
     * that is what the target has to keep showing.
     */
    it('keeps showing the armed target during an alarm rather than an out-of-range value', () => {
      accessory.update(withAttributes({ state: 3 }))
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)

      accessory.update(withAttributes({ state: 3, hasActiveAlarm: true }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.ALARM_TRIGGERED)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)
    })

    /**
     * The target a user asked for is not a reading. A poll during the disarm
     * recorded "Disarm" as the last mode shown, so when the disarm then failed
     * the tile went on saying "Disarm" while the panel was armed and sounding.
     */
    it('goes back to the armed target when a disarm fails during an alarm', async () => {
      const alarm = withAttributes({ hasPermissionToChangeState: true, state: 3, hasActiveAlarm: true })
      accessory.update(alarm)
      let fail: (error: Error) => void = () => undefined
      bed.commandPartition.mockReturnValue(new Promise((_resolve, reject) => {
        fail = reject
      }))

      const disarm = requestTarget(HomeKitSecurityTarget.DISARM)
      accessory.update(alarm)
      fail(new ApiResponseError(500, 'Alarm.com returned 500'))
      await expect(disarm).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      accessory.update(alarm)

      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.AWAY_ARM)
      await expect(targetCharacteristic().handleGetRequest()).resolves.toBe(HomeKitSecurityTarget.AWAY_ARM)
    })

    // The alarm flag can outlast the disarm, and hid that the panel had obeyed.
    it('accepts a disarm as reached while the alarm flag is still up', async () => {
      jest.useFakeTimers()
      try {
        accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 3, hasActiveAlarm: true }))
        await requestTarget(HomeKitSecurityTarget.DISARM)

        const disarmed = withAttributes({ hasPermissionToChangeState: true, state: 1, hasActiveAlarm: true })
        accessory.update(disarmed)
        jest.advanceTimersByTime(PARTITION_TARGET_SETTLE_MS)
        accessory.update(disarmed)

        expect(messagesAt(log, 'info')).not.toContainEqual(expect.stringContaining('did not reach'))
        expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.DISARM)
      } finally {
        jest.useRealTimers()
      }
    })

    /** The alarm-cleared edge must survive a reading the plugin cannot map. */
    it('reports an alarm clearing even when the next state is unrecognised', () => {
      accessory.update(withAttributes({ state: 3, hasActiveAlarm: true }))

      accessory.update(withAttributes({ state: 99, hasActiveAlarm: false }))

      expect(messagesAt(log, 'info').join('\n')).toMatch(/alarm on "Home" has cleared/)
    })

    it('logs arming changes at info after the first reading', () => {
      accessory.update(withAttributes({ state: 1 }))
      expect(messagesAt(log, 'debug')).toContain('Home: Disarmed (Plugin poll)')

      accessory.update(withAttributes({ state: 3 }))
      expect(messagesAt(log, 'info')).toContain('Home: Armed Away (Plugin poll)')
    })

    /**
     * The one failure a security integration must not have. A green,
     * safe-looking tile for a panel whose real state is unknown is
     * indistinguishable from a genuinely disarmed system, so the last known
     * state stands and the tile is visibly faulted instead.
     */
    it('keeps the last known state and raises a fault on an unknown panel state', () => {
      accessory.update(withAttributes({ state: 3 }))

      accessory.update(withAttributes({ state: 99 }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.AWAY_ARM)
      expect(characteristicValue(service(), Characteristic.StatusFault))
        .toBe(Characteristic.StatusFault.GENERAL_FAULT)
      expect(messagesAt(log, 'warn').join('\n')).toMatch(/does not recognise \(99\)/)
    })

    /**
     * HAP will not publish an absent value, so a bound characteristic carries a
     * legal one before any reading arrives. That constraint belongs to the push
     * path alone, which is why refusing the *read* does not break it: the tile
     * is bound and valid while a read of the same characteristic still declines
     * to answer for a panel nobody has heard from.
     */
    it('publishes a legal value at bind time while a read still refuses', async () => {
      const current = service().getCharacteristic(Characteristic.SecuritySystemCurrentState)

      expect(current.props.validValues).toContain(current.value)
      await expect(current.handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      accessory.update(withAttributes({ state: 3 }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.AWAY_ARM)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)
    })

    /**
     * A reading whose state the plugin cannot map leaves the panel's real state
     * just as unknown as no reading at all. `update` already withholds the write
     * so the last known value survives — but HAP writes a getter's answer back
     * into the cached value, so answering "disarmed" here would erase the very
     * value that withholding was protecting, and call an armed panel disarmed.
     */
    it('refuses a read of an unmappable state instead of reporting disarmed', async () => {
      accessory.update(withAttributes({ state: 3 }))
      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.AWAY_ARM)

      accessory.update(withAttributes({ state: 99 }))

      await expect(service().getCharacteristic(Characteristic.SecuritySystemCurrentState)
        .handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await expect(service().getCharacteristic(Characteristic.SecuritySystemTargetState)
        .handleGetRequest()).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      // The armed value the panel last reported is still what HomeKit holds.
      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.AWAY_ARM)
    })

    it('raises a fault for a malfunctioning panel', () => {
      accessory.update(withAttributes({ isMalfunctioning: true }))

      expect(characteristicValue(service(), Characteristic.StatusFault))
        .toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('offers only the modes the panel supports', () => {
      accessory.update(livePartition)

      expect(targetCharacteristic().props.validValues).toEqual([
        HomeKitSecurityTarget.STAY_ARM,
        HomeKitSecurityTarget.AWAY_ARM,
        HomeKitSecurityTarget.DISARM,
      ])
    })

    it('offers night arming to a panel that advertises it', () => {
      accessory.update(withAttributes({
        extendedArmingOptions: { ArmedStay: [1, 0, 4], ArmedAway: [0, 4], ArmedNight: [0] },
      }))

      expect(targetCharacteristic().props.validValues).toContain(HomeKitSecurityTarget.NIGHT_ARM)
    })

    /**
     * A panel can be in a state its API will not command. Night arming is
     * usually available at the keypad whatever `extendedArmingOptions` says,
     * and Alarm.com then reports state 4 regardless.
     *
     * Withholding NIGHT_ARM from `validValues` on that basis left the tile
     * unable to describe the panel in front of it: the current state said
     * Night, HAP rejected the matching target as out of range, and the Home app
     * showed a system stuck mid-transition. What the panel accepts as a command
     * and what it can report are different questions, and only the first of
     * them is what the advertisement answers.
     */
    it('can still show a panel night-armed from the keypad', () => {
      accessory.update({
        ...controllable,
        attributes: { ...controllable.attributes, state: 4 },
      })

      expect(targetCharacteristic().props.validValues).toContain(HomeKitSecurityTarget.NIGHT_ARM)
      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.NIGHT_ARM)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.NIGHT_ARM)
    })

    /**
     * hap-nodejs moves a target that drops out of the valid values to the first
     * one left, Stay, and tells HomeKit. Leaving night mode flashed a Stay
     * target before the real one was written.
     */
    it('never shows a Stay target when the panel leaves keypad night mode', () => {
      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 4 } })
      const shown: unknown[] = []
      targetCharacteristic().on('change', (change: { newValue: unknown }) => shown.push(change.newValue))

      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 1 } })

      expect(shown).toEqual([HomeKitSecurityTarget.DISARM])
      expect(targetCharacteristic().props.validValues).not.toContain(HomeKitSecurityTarget.NIGHT_ARM)
    })

    // With no target it can show, the night target stays rather than turning into Stay.
    it('keeps the night target when the next reading cannot be shown', () => {
      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 4 } })

      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 42 } })

      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.NIGHT_ARM)
    })

    it('makes a panel the account cannot control read-only, and says why once', () => {
      accessory.update(livePartition)
      accessory.update(livePartition)

      expect(targetCharacteristic().props.perms).toEqual(['pr', 'ev'])
      expect(messagesAt(log, 'warn')).toEqual([
        'The Alarm.com account used cannot change the arming state of "Home".',
      ])
    })

    it('leaves a controllable panel writable', () => {
      accessory.update(controllable)

      expect(targetCharacteristic().props.perms).toContain('pw')
      expect(log.warn).not.toHaveBeenCalled()
    })

    it('makes a controllable panel read-only when HomeKit arming is turned off', () => {
      mount({ isHomeKitArmingAllowed: false })
      accessory.update(controllable)

      expect(targetCharacteristic().props.perms).toEqual(['pr', 'ev'])
      expect(messagesAt(log, 'info')).toEqual([
        'HomeKit arming is turned off for "Home"; the tile is display-only.',
      ])
      expect(log.warn).not.toHaveBeenCalled()
    })

    /**
     * The tile must agree with the guard on the write path. That guard refuses
     * anything but a literal `true`, so presenting controls for anything less
     * would offer buttons that reject every press.
     */
    it.each([
      ['the field is missing', {}],
      ['the field is null', { hasPermissionToChangeState: null }],
      ['the field is a string', { hasPermissionToChangeState: 'true' }],
    ])('is read-only when %s', (_label, overrides) => {
      accessory.update(withAttributes(overrides as Partial<PartitionAttributes>))

      expect(targetCharacteristic().props.perms).not.toContain('pw')
    })

    it('holds the requested target until the panel confirms it', async () => {
      accessory.update(controllable)
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 1 } })
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)

      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 3 } })
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)
      expect(characteristicValue(service(), Characteristic.SecuritySystemCurrentState))
        .toBe(HomeKitSecurityState.AWAY_ARM)
    })

    /**
     * Confirmation is not guaranteed. Night arming is sent as a stay command, so
     * the panel lands on a state that never equals the requested target, and a
     * user can abort an arm at the keypad. Either left the Home app showing
     * "Arming…" for the life of the process.
     */
    it('gives up on a target the panel never reaches', async () => {
      jest.useFakeTimers()
      try {
        accessory.update(controllable)
        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        jest.advanceTimersByTime(PARTITION_TARGET_SETTLE_MS)
        accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 1 } })

        expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
          .toBe(HomeKitSecurityTarget.DISARM)
        expect(messagesAt(log, 'info').join('\n')).toMatch(/did not reach Armed Away/)
      } finally {
        jest.useRealTimers()
      }
    })

    /**
     * Computing these only once meant a panel that later gained night arming,
     * or an account that was granted permission to arm, kept the first
     * reading's properties until Homebridge restarted.
     */
    it('re-offers the modes when the panel starts advertising a new one', () => {
      accessory.update(controllable)
      expect(targetCharacteristic().props.validValues)
        .not.toContain(HomeKitSecurityTarget.NIGHT_ARM)

      accessory.update({
        ...controllable,
        attributes: {
          ...controllable.attributes,
          extendedArmingOptions: { ArmedStay: [0], ArmedNight: [0] },
        },
      })

      expect(targetCharacteristic().props.validValues).toContain(HomeKitSecurityTarget.NIGHT_ARM)
    })

    it('makes the tile writable when the account is granted permission', () => {
      accessory.update(livePartition)
      expect(targetCharacteristic().props.perms).not.toContain('pw')

      accessory.update(controllable)

      expect(targetCharacteristic().props.perms).toContain('pw')
    })

    /**
     * A siren that starts is reported; one that stops used to be reported
     * nowhere, so a log could show when an alarm began but never when it ended.
     */
    it('warns once on the edge into alarm and says plainly when it clears', () => {
      const inAlarm = withAttributes({ hasActiveAlarm: true })

      accessory.update(inAlarm)
      accessory.update(inAlarm)
      expect(messagesAt(log, 'warn').filter((line) => line.includes('active alarm'))).toHaveLength(1)

      accessory.update(withAttributes({ hasActiveAlarm: false }))

      expect(messagesAt(log, 'info').join('\n')).toMatch(/alarm on "Home" has cleared/)
    })
  })

  describe('arming from HomeKit', () => {
    beforeEach(() => {
      accessory.update(controllable)
    })

    it('refuses a HomeKit write when HomeKit arming is turned off', async () => {
      mount({ isHomeKitArmingAllowed: false })
      accessory.update(controllable)

      await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
        .rejects.toBe(HAPStatus.INSUFFICIENT_PRIVILEGES)
      expect(bed.commandPartition).not.toHaveBeenCalled()
      expect(messagesAt(log, 'error')).toEqual([
        'HomeKit arming is turned off; "Home" is display-only.',
      ])
    })

    it('sends the matching command verb', async () => {
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith('1234567-127', 'armAway', expect.any(Object))
      expect(bed.recordCommand).toHaveBeenCalledTimes(1)
      // Asserted as the whole list rather than "some line matches". The latter
      // is blind to anything printed alongside, which is how one arm came to
      // log three lines, two of them near-duplicates, past a green suite.
      expect(messagesAt(log, 'info')).toEqual([
        'Home: requesting Armed Away',
        expect.stringMatching(/^Home: Armed Away \(HomeKit \| [\d.]+s, accepted\)$/),
      ])
    })

    /**
     * Regression. One arm produced three info lines: the announcement, the
     * outcome, and then a bare repeat of the outcome. The repeat came from
     * priming the change logger by *reporting* to it, which logs — so the call
     * meant to stop the confirming poll duplicating the line emitted the
     * duplicate itself, immediately, before the poll even ran.
     */
    it('reports a completed arm exactly once, including the confirming read', async () => {
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      accessory.update({ ...controllable, attributes: { ...controllable.attributes, state: 3 } })

      const armedLines = messagesAt(log, 'info').filter((message) => message.includes('Armed Away'))

      expect(armedLines).toEqual(['Home: requesting Armed Away', expect.stringContaining(
        'Home: Armed Away (HomeKit | ',
      )])
    })

    /**
     * A panel asked to arm over an open contact never answers, so the request
     * ran to the client's 60-second ceiling before reporting a failure the
     * plugin could have predicted the moment the tile was tapped. Waiting a
     * minute to be told no is the complaint that prompted this.
     */
    describe('with a contact standing open and bypass turned off', () => {
      it('refuses immediately instead of sending a command that cannot succeed', async () => {
        mount({ openContacts: ['Zone One'] })
        accessory.update(controllable)

        await expect(requestTarget(HomeKitSecurityTarget.STAY_ARM))
          .rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

        expect(bed.commandPartition).not.toHaveBeenCalled()
      })

      it('names the sensor, because "close the sensor" does not say which', async () => {
        mount({ openContacts: ['Zone One'] })
        accessory.update(controllable)

        await expect(requestTarget(HomeKitSecurityTarget.STAY_ARM)).rejects.toBeDefined()

        expect(messagesAt(log, 'error')).toEqual([
          'Home: cannot reach Armed Stay because Zone One is open. '
          + 'Close it, or turn on "Allow arming with open sensors" to have the panel bypass it.',
        ])
      })

      it('lists several of them as a person would', async () => {
        mount({ openContacts: ['Zone One', 'Zone Three', 'Zone Two'] })
        accessory.update(controllable)

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM)).rejects.toBeDefined()

        expect(messagesAt(log, 'error').join('')).toContain(
          'because Zone One, Zone Three and Zone Two are open. Close them,',
        )
      })

      // Disarming over an open sensor is exactly how someone gets back in.
      it('still allows a disarm', async () => {
        mount({ openContacts: ['Zone One'] })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.DISARM)

        expect(bed.commandPartition).toHaveBeenCalledWith('1234567-127', 'disarm', expect.any(Object))
      })

      it('sends the command anyway once bypass is turned on', async () => {
        mount({ openContacts: ['Zone One'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.STAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armStay',
          expect.objectContaining({ forceBypass: true }),
        )
      })

      /**
       * Turning the setting on is not enough for a bypass to happen; the panel
       * has to offer it for the mode being requested. The refusal check and the
       * command builder each decided this separately, and only the builder
       * asked the panel — so on a panel that does not advertise `BYPASS_SENSORS`
       * the arm was waved through with no bypass flag and hung for the full
       * sixty seconds, which is the failure the refusal exists to prevent.
       */
      it('still refuses when the panel will not bypass, however the setting is set', async () => {
        mount({ openContacts: ['Zone One'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update({
          ...controllable,
          attributes: {
            ...controllable.attributes,
            extendedArmingOptions: { ArmedStay: [], ArmedAway: [] },
          },
        })

        await expect(requestTarget(HomeKitSecurityTarget.STAY_ARM))
          .rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

        expect(bed.commandPartition).not.toHaveBeenCalled()
        expect(messagesAt(log, 'warn')).toEqual([])
      })

      // A panel arms over a bypassed zone, so refusing would block an arm that works.
      it('does not refuse over a contact that Alarm.com reports as bypassed', async () => {
        mount({ bypassedContacts: ['Zone One'] })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.STAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith('1234567-127', 'armStay', expect.any(Object))
        expect(messagesAt(log, 'error')).toEqual([])
        expect(messagesAt(log, 'debug').join('\n')).toContain('leaving Zone One to the panel for Armed Stay')
      })

      // Shown open because one reading says so, but it may be shut, and the panel knows.
      it('does not refuse over a contact whose two readings disagree', async () => {
        mount({ disputedContacts: ['Zone One'] })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.STAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith('1234567-127', 'armStay', expect.any(Object))
        expect(messagesAt(log, 'error')).toEqual([])
      })

      it('names only the open contacts that are not bypassed', async () => {
        mount({ openContacts: ['Zone Two'], bypassedContacts: ['Zone One'] })
        accessory.update(controllable)

        await expect(requestTarget(HomeKitSecurityTarget.STAY_ARM))
          .rejects.toBe(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)

        expect(messagesAt(log, 'error')).toEqual([
          'Home: cannot reach Armed Stay because Zone Two is open. '
          + 'Close it, or turn on "Allow arming with open sensors" to have the panel bypass it.',
        ])
      })

      // "Turn on the setting you already turned on" reads as the plugin not
      // listening. The reason it cannot bypass is the panel, so say that.
      it('does not advise turning on a setting that is already on', async () => {
        mount({ openContacts: ['Zone Two'], isSensorBypassAllowed: true })
        accessory.update({
          ...controllable,
          attributes: { ...controllable.attributes, extendedArmingOptions: { ArmedAway: [] } },
        })

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM)).rejects.toBeDefined()

        const message = messagesAt(log, 'error').join('')
        expect(message).toContain('does not offer sensor bypass')
        expect(message).not.toContain('Allow arming with open sensors')
      })
    })

    /**
     * The Alarm.com app asks before it bypasses an open door. HomeKit cannot
     * ask, so the log is the only place left that says a door was left
     * unmonitored, and it has to name which.
     */
    describe('with a contact standing open and a bypass the panel offers', () => {
      it('warns which contacts the arm asks the panel to bypass, and sends the bypass', async () => {
        mount({ openContacts: ['Zone One', 'Zone Two'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armAway',
          expect.objectContaining({ forceBypass: true }),
        )
        expect(messagesAt(log, 'warn')).toEqual([
          'Home: Zone One and Zone Two are open, so the panel is asked to bypass them for Armed Away. '
          + 'They will not be monitored.',
        ])
        expect(messagesAt(log, 'error')).toEqual([])
      })

      // The flag is not checked on live hardware, so it must not hide a bypass.
      it('still names a contact that Alarm.com already reports as bypassed', async () => {
        mount({ openContacts: ['Zone Two'], bypassedContacts: ['Zone One'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        expect(messagesAt(log, 'warn')).toEqual([
          'Home: Zone Two and Zone One are open, so the panel is asked to bypass them for Armed Away. '
          + 'They will not be monitored.',
        ])
      })

      it('still names a contact whose two readings disagree', async () => {
        mount({ disputedContacts: ['Zone One'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.STAY_ARM)

        expect(messagesAt(log, 'warn')).toEqual([
          'Home: Zone One is open, so the panel is asked to bypass it for Armed Stay. It will not be monitored.',
        ])
      })

      it('words the warning for a single contact', async () => {
        mount({ openContacts: ['Zone One'], isSensorBypassAllowed: true })
        bed.commandPartition.mockResolvedValue(livePartition)
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.STAY_ARM)

        expect(messagesAt(log, 'warn')).toEqual([
          'Home: Zone One is open, so the panel is asked to bypass it for Armed Stay. It will not be monitored.',
        ])
      })

      it('says nothing about a bypass when no contact is open', async () => {
        mountWithBypassAllowed()
        accessory.update(controllable)

        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armAway',
          expect.objectContaining({ forceBypass: true }),
        )
        expect(messagesAt(log, 'warn')).toEqual([])
      })
    })

    it('disarms', async () => {
      await requestTarget(HomeKitSecurityTarget.DISARM)

      expect(bed.commandPartition).toHaveBeenCalledWith('1234567-127', 'disarm', expect.any(Object))
      expect(messagesAt(log, 'info')).toEqual([
        'Home: requesting Disarmed',
        expect.stringMatching(/^Home: Disarmed \(HomeKit \| [\d.]+s, accepted\)$/),
      ])
    })

    it('sends night arming as a stay command carrying the modifier', async () => {
      await requestTarget(HomeKitSecurityTarget.NIGHT_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ nightArming: true }),
      )
    })

    it('does not set the night modifier on an ordinary stay command', async () => {
      await requestTarget(HomeKitSecurityTarget.STAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ nightArming: false }),
      )
    })

    it('asks to bypass when the user allows it and the panel advertises it', async () => {
      mountWithBypassAllowed()
      accessory.update(withAttributes({
        hasPermissionToChangeState: true,
        extendedArmingOptions: { ArmedStay: [0], ArmedAway: [] },
      }))

      await requestTarget(HomeKitSecurityTarget.STAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ forceBypass: true }),
      )
    })

    it('never asks to bypass while the user has not opted in', async () => {
      accessory.update(withAttributes({
        hasPermissionToChangeState: true,
        extendedArmingOptions: { ArmedStay: [0] },
      }))

      await requestTarget(HomeKitSecurityTarget.STAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ forceBypass: false }),
      )
    })

    it('does not ask to bypass when the panel does not advertise it', async () => {
      mountWithBypassAllowed()
      accessory.update(withAttributes({
        hasPermissionToChangeState: true,
        extendedArmingOptions: { ArmedStay: [1] },
      }))

      await requestTarget(HomeKitSecurityTarget.STAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ forceBypass: false }),
      )
    })

    /**
     * Regression. The decision used to require `hasOpenBypassableSensors`, and
     * a live panel reported it false while holding an open contact that it then
     * bypassed on request. Gating on it suppressed the flag exactly when it was
     * needed, so arming over an open zone hung until the request timed out.
     */
    it('ignores hasOpenBypassableSensors, which a panel reported false while bypassing', async () => {
      mountWithBypassAllowed()
      accessory.update(withAttributes({
        hasPermissionToChangeState: true,
        hasOpenBypassableSensors: false,
        extendedArmingOptions: { ArmedStay: [0] },
      }))

      await requestTarget(HomeKitSecurityTarget.STAY_ARM)

      expect(bed.commandPartition).toHaveBeenCalledWith(
        '1234567-127',
        'armStay',
        expect.objectContaining({ forceBypass: true }),
      )
    })

    /**
     * Regression. Bypass was read off `ArmedStay` whatever mode was requested,
     * so a panel offering it only for away arming never received the flag and
     * away arming failed with open sensors that the Alarm.com app would have
     * bypassed.
     */
    describe('bypass is read from the mode actually being requested', () => {
      it('asks to bypass for away arming when only ArmedAway allows it', async () => {
        mountWithBypassAllowed()
        accessory.update(withAttributes({
          hasPermissionToChangeState: true,
          extendedArmingOptions: { ArmedStay: [], ArmedAway: [0] },
        }))

        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armAway',
          expect.objectContaining({ forceBypass: true }),
        )
      })

      it('does not ask to bypass for away arming when only ArmedStay allows it', async () => {
        mountWithBypassAllowed()
        accessory.update(withAttributes({
          hasPermissionToChangeState: true,
          extendedArmingOptions: { ArmedStay: [0], ArmedAway: [] },
        }))

        await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armAway',
          expect.objectContaining({ forceBypass: false }),
        )
      })

      it('reads night arming from ArmedNight, not from the armStay verb it is sent as', async () => {
        mountWithBypassAllowed()
        accessory.update(withAttributes({
          hasPermissionToChangeState: true,
          extendedArmingOptions: { ArmedStay: [], ArmedNight: [0] },
        }))

        await requestTarget(HomeKitSecurityTarget.NIGHT_ARM)

        expect(bed.commandPartition).toHaveBeenCalledWith(
          '1234567-127',
          'armStay',
          expect.objectContaining({ nightArming: true, forceBypass: true }),
        )
      })
    })

    it('asks for a confirming read rather than trusting the command', async () => {
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)

      expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
    })
  })

  /**
   * Alarm.com holds an arming request open until the panel acknowledges: 17.6s
   * for an arm and 19.4s for a disarm when measured against a live panel, where
   * HAP abandons a set handler at 10. Treating the deadline as a timeout
   * therefore reported a failure for every arm that was seconds from
   * succeeding, so it now ends the wait rather than the command.
   */
  describe('when the panel is slow to confirm', () => {
    /** A command whose settlement this test controls. */
    function deferCommand(): { resolve: () => void, reject: (error: Error) => void } {
      let onResolve: (value: unknown) => void = () => undefined
      let onReject: (error: Error) => void = () => undefined

      bed.commandPartition.mockReturnValue(new Promise((resolve, reject) => {
        onResolve = resolve
        onReject = reject
      }))

      return {
        resolve: () => onResolve(livePartition),
        reject: (error: Error) => onReject(error),
      }
    }

    /** Hand HomeKit its answer without letting the command finish. */
    async function armPastTheDeadline(): Promise<void> {
      const write = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await write
    }

    beforeEach(() => {
      jest.useFakeTimers()
      accessory.update(controllable)
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('answers HomeKit without reporting a failure', async () => {
      deferCommand()

      await armPastTheDeadline()

      expect(messagesAt(log, 'error')).toEqual([])
      // Announced when the request went out, not when the wait gave up: the
      // deadline line landed nine seconds late and made the duration reported
      // afterwards disagree with the gap between the two timestamps.
      expect(messagesAt(log, 'info')).toContain('Home: requesting Armed Away')
    })

    it('holds the requested state while the panel is still settling', async () => {
      deferCommand()

      await armPastTheDeadline()
      // A reading that still says disarmed, as the next poll would bring.
      accessory.update(controllable)

      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.AWAY_ARM)
    })

    it('logs the latency once a slow command finally succeeds', async () => {
      const command = deferCommand()
      await armPastTheDeadline()

      command.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(messagesAt(log, 'info')).toEqual([
        'Home: requesting Armed Away',
        expect.stringMatching(/^Home: Armed Away \(HomeKit \| [\d.]+s, accepted\)$/),
      ])
      expect(bed.recordCommand).toHaveBeenCalledTimes(1)
      expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
    })

    it('says the panel may still be acting when Alarm.com does not reply in time', async () => {
      const command = deferCommand()
      await armPastTheDeadline()

      command.reject(new TimeoutError('Request timed out after 60000ms'))
      await jest.advanceTimersByTimeAsync(0)

      expect(messagesAt(log, 'error').join('\n'))
        .toMatch(/^Home: no confirmation for Armed Away — Alarm.com did not reply within [\d.]+s\. The panel may still be acting/)
    })

    // The request was out when Homebridge stopped; the panel may still act on it.
    it('says the panel may still act when Homebridge stops mid-request', async () => {
      const command = deferCommand()
      await armPastTheDeadline()

      command.reject(new OperationAbortedError('Request was cancelled'))
      await jest.advanceTimersByTimeAsync(0)

      expect(messagesAt(log, 'error').join('\n'))
        .toMatch(/^Home: no confirmation for Armed Away — Homebridge stopped while the request was out/)
    })

    it('forgets the pending target when a slow command finally fails', async () => {
      const command = deferCommand()
      await armPastTheDeadline()

      command.reject(new Error('Alarm.com returned 500'))
      await jest.advanceTimersByTimeAsync(0)

      accessory.update(controllable)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.DISARM)
      expect(messagesAt(log, 'error').join('\n')).toMatch(/^Home: could not reach Armed Away — /)
      // HomeKit was already told the request was accepted, so only a re-read
      // can correct the tile before the next poll.
      expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
    })

    /**
     * Answering HomeKit at the deadline lets it send another command while the
     * first is still running, so two can be in flight at once. The first to
     * finish is not necessarily the one the user is waiting on.
     *
     * Tapping Away and then Disarm used to end with the Away command clearing
     * the pending Disarm and reporting "could not reach Armed Away" — an error
     * about a request the user had already replaced, on a tile that then
     * snapped back.
     */
    it('lets a superseded command fail without disturbing the one that replaced it', async () => {
      const away = deferCommand()
      await armPastTheDeadline()

      const disarm = deferCommand()
      const secondWrite = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await secondWrite

      away.reject(new Error('Alarm.com returned 500'))
      await jest.advanceTimersByTimeAsync(0)

      expect(messagesAt(log, 'error')).toEqual([])
      accessory.update(controllable)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.DISARM)

      disarm.resolve()
      await jest.advanceTimersByTimeAsync(0)
      expect(messagesAt(log, 'info')).toContain('Home: requesting Disarmed')
    })

    it('does not credit a superseded command that succeeds late', async () => {
      const away = deferCommand()
      await armPastTheDeadline()

      deferCommand()
      const secondWrite = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await secondWrite

      away.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(messagesAt(log, 'info')).not.toContain(
        expect.stringContaining('Armed Away, confirmed'),
      )
      expect(bed.recordCommand).not.toHaveBeenCalled()
    })

    /**
     * The incident this serialising exists for, as measured on a real panel.
     *
     * An away arm and a disarm went out twelve seconds apart. The disarm
     * returned accepted in 1.1s, because the panel was still inside its exit
     * delay and so still reporting disarmed, and the plugin reported it. The
     * arm it was meant to replace came back accepted at 17.3s and the panel
     * reached armed-away at 25.2s. Alarm.com applies commands in completion
     * order, so the panel finished on the countermanded one while HomeKit had
     * been told disarmed — the false-safety case.
     *
     * Holding the second command until the first finishes is what makes the
     * panel land on the target the user asked for last.
     */
    it('holds a second command instead of racing it against the first', async () => {
      deferCommand()
      await armPastTheDeadline()
      expect(bed.commandPartition).toHaveBeenCalledTimes(1)

      const secondWrite = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await secondWrite

      // The disarm must not be out at Alarm.com yet. Sending it here is what
      // let the panel finish on whichever command completed last.
      expect(bed.commandPartition).toHaveBeenCalledTimes(1)
      expect(messagesAt(log, 'info')).toContainEqual(
        expect.stringContaining('holding Disarmed until the command already running finishes'),
      )
    })

    it('sends the held command once the running one finishes', async () => {
      const away = deferCommand()
      await armPastTheDeadline()

      const secondWrite = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await secondWrite

      bed.commandPartition.mockResolvedValue(livePartition)
      away.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(bed.commandPartition).toHaveBeenCalledTimes(2)
      expect(bed.commandPartition).toHaveBeenLastCalledWith(
        '1234567-127',
        'disarm',
        expect.anything(),
      )
    })

    it('keeps only the newest of several held targets', async () => {
      const away = deferCommand()
      await armPastTheDeadline()

      for (const target of [HomeKitSecurityTarget.DISARM, HomeKitSecurityTarget.STAY_ARM]) {
        const write = requestTarget(target)
        await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
        await write
      }

      bed.commandPartition.mockResolvedValue(livePartition)
      away.resolve()
      await jest.advanceTimersByTimeAsync(0)

      // Two, not three: nobody wants the tap they already changed their mind
      // about replayed at their panel.
      expect(bed.commandPartition).toHaveBeenCalledTimes(2)
      expect(bed.commandPartition).toHaveBeenLastCalledWith(
        '1234567-127',
        'armStay',
        expect.anything(),
      )
    })

    /**
     * Recording a late outcome can throw, since it logs and asks for a read.
     * The slot was already released and the held command started by then, so
     * releasing it a second time let the next tap race that command.
     */
    it('keeps the slot held when recording a late outcome throws', async () => {
      const away = deferCommand()
      await armPastTheDeadline()
      deferCommand()
      const second = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await second
      log.debug.mockImplementation((message: unknown) => {
        if (String(message).includes('superseded')) {
          throw new Error('logger failed')
        }
      })

      away.resolve()
      await jest.advanceTimersByTimeAsync(0)
      expect(bed.commandPartition).toHaveBeenCalledTimes(2)

      const third = requestTarget(HomeKitSecurityTarget.STAY_ARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await third

      expect(bed.commandPartition).toHaveBeenCalledTimes(2)
    })

    /**
     * A held command starts when it is sent, not when it was tapped. Timing it
     * from the tap gave it up as "did not reach" while it was still running.
     */
    it('times a held command\'s target from when it is sent', async () => {
      const away = deferCommand()
      await armPastTheDeadline()
      const second = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await second

      await jest.advanceTimersByTimeAsync(PARTITION_TARGET_SETTLE_MS / 2)
      deferCommand()
      away.resolve()
      await jest.advanceTimersByTimeAsync(PARTITION_TARGET_SETTLE_MS / 2 + 1_000)
      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 3 }))

      expect(messagesAt(log, 'info')).not.toContainEqual(expect.stringContaining('did not reach'))
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.DISARM)
    })

    // A reading taken before the held command is sent cannot confirm it.
    it('keeps a held target that the panel happens to read already', async () => {
      const away = deferCommand()
      await armPastTheDeadline()
      const disarm = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await disarm

      // Still inside Away's exit delay, so the panel reads disarmed.
      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 1 }))
      deferCommand()
      away.resolve()
      await jest.advanceTimersByTimeAsync(0)
      // Away lands before the held Disarm has reached the panel.
      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 3 }))

      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.DISARM)
    })

    // The running command owns the tile again, and is timed from when it was sent.
    it('times a repeated request from when its command was sent', async () => {
      deferCommand()
      await armPastTheDeadline()
      await jest.advanceTimersByTimeAsync(PARTITION_TARGET_SETTLE_MS - 20_000)
      const again = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await again
      await jest.advanceTimersByTimeAsync(20_000)

      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 1 }))

      expect(messagesAt(log, 'info')).toContainEqual(expect.stringContaining('did not reach Armed Away'))
    })

    // A second arm can restart the exit delay, so asking again sends nothing new.
    it('does not send a target that is already being sent, and drops what was held', async () => {
      const away = deferCommand()
      await armPastTheDeadline()
      const disarm = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await disarm

      const again = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await again
      bed.commandPartition.mockResolvedValue(livePartition)
      away.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(bed.commandPartition).toHaveBeenCalledTimes(1)
      expect(messagesAt(log, 'info')).toContain('Home: Armed Away is already being requested')
      // The running command owns the tile again, so its result is reported and read back.
      expect(messagesAt(log, 'info')).toContainEqual(expect.stringMatching(/^Home: Armed Away \(HomeKit \| /))
      expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
    })

    /**
     * HAP stores a written value when its handler returns, and tells the other
     * phones. The Away handler was still waiting when Disarm was tapped, and it
     * returned after the Disarm one, so every other phone went back to Away.
     */
    it('leaves the newest target in HomeKit when an earlier write is still waiting', async () => {
      deferCommand()
      const away = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      await jest.advanceTimersByTimeAsync(3_000)
      const disarm = requestTarget(HomeKitSecurityTarget.DISARM)

      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await Promise.all([away, disarm])

      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.DISARM)
    })

    it('reports a repeated request as failed when the command it joined fails', async () => {
      const command = deferCommand()
      const first = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      const again = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      const outcomes = Promise.allSettled([first, again])
      await jest.advanceTimersByTimeAsync(1_000)

      command.reject(new ApiResponseError(500, 'Alarm.com returned 500'))
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)

      expect(await outcomes).toEqual([
        { status: 'rejected', reason: HAPStatus.SERVICE_COMMUNICATION_FAILURE },
        { status: 'rejected', reason: HAPStatus.SERVICE_COMMUNICATION_FAILURE },
      ])
      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.DISARM)
    })

    it('reports a held request as failed when it is sent and fails', async () => {
      const away = deferCommand()
      const first = requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      const held = requestTarget(HomeKitSecurityTarget.STAY_ARM)
      const outcomes = Promise.allSettled([first, held])
      await jest.advanceTimersByTimeAsync(1_000)

      bed.commandPartition.mockRejectedValue(new CommandNotSentError(new Error('Circuit breaker is open')))
      away.resolve()
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)

      expect(await outcomes).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: HAPStatus.SERVICE_COMMUNICATION_FAILURE },
      ])
    })

    // It was never sent, so it must not be answered as done.
    it('reports a held request as failed when a newer one replaces it', async () => {
      deferCommand()
      const outcomes = Promise.allSettled([
        requestTarget(HomeKitSecurityTarget.AWAY_ARM),
        requestTarget(HomeKitSecurityTarget.DISARM),
        requestTarget(HomeKitSecurityTarget.STAY_ARM),
      ])

      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)

      expect(await outcomes).toEqual([
        { status: 'fulfilled', value: undefined },
        { status: 'rejected', reason: HAPStatus.SERVICE_COMMUNICATION_FAILURE },
        { status: 'fulfilled', value: undefined },
      ])
      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.STAY_ARM)
    })

    /**
     * HomeKit was told the arm was accepted and has stored it. The read that
     * should correct it can fail too, and in an outage it usually does, so the
     * tile said "Arming..." until Alarm.com was back.
     */
    it('puts the target back as soon as a slow command fails, without waiting for a read', async () => {
      const command = deferCommand()
      await armPastTheDeadline()
      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.AWAY_ARM)

      command.reject(new ApiResponseError(500, 'Alarm.com returned 500'))
      await jest.advanceTimersByTimeAsync(0)

      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.DISARM)
    })

    /**
     * The arm went through and the disarm after it did not. With no reading in
     * between, the last one still says "Disarmed" about an armed panel.
     */
    it('does not show the reading from before an accepted arm when the disarm after it fails', async () => {
      const away = deferCommand()
      const outcomes = Promise.allSettled([
        requestTarget(HomeKitSecurityTarget.AWAY_ARM),
        requestTarget(HomeKitSecurityTarget.DISARM),
      ])
      bed.commandPartition.mockRejectedValue(new CommandNotSentError(new Error('Circuit breaker is open')))
      away.resolve()
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await outcomes

      await expectNoResponse()
      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 3 }))
      await expect(currentCharacteristic().handleGetRequest()).resolves.toBe(HomeKitSecurityState.AWAY_ARM)
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
    })

    /**
     * Alarm.com accepts an arm before the panel has carried it out, and the read
     * that follows is faster than the panel. Its "Disarmed" was taken as news.
     */
    it('does not take the reading right after an accepted arm as the state after it', async () => {
      bed.commandPartition.mockResolvedValue(livePartition)
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      accessory.update(controllable)
      expect(targetCharacteristic().value).toBe(HomeKitSecurityTarget.AWAY_ARM)

      bed.commandPartition.mockRejectedValue(new CommandNotSentError(new Error('Circuit breaker is open')))
      await requestTarget(HomeKitSecurityTarget.DISARM).catch(() => undefined)
      await expectNoResponse()
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)

      // The panel has had its time, so a reading that still says so is the truth.
      await jest.advanceTimersByTimeAsync(PARTITION_TARGET_SETTLE_MS)
      accessory.update(controllable)
      await expect(currentCharacteristic().handleGetRequest()).resolves.toBe(HomeKitSecurityState.DISARMED)
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
    })

    it('believes the first reading after an arm and a disarm that both went through', async () => {
      bed.commandPartition.mockResolvedValue(livePartition)
      await requestTarget(HomeKitSecurityTarget.AWAY_ARM)
      await requestTarget(HomeKitSecurityTarget.DISARM)
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)

      accessory.update(controllable)
      await expect(currentCharacteristic().handleGetRequest()).resolves.toBe(HomeKitSecurityState.DISARMED)
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.NO_FAULT)
    })

    it('shows neither the old state nor the old target when the panel may have acted', async () => {
      const command = deferCommand()
      await armPastTheDeadline()
      const pushed: unknown[] = []
      targetCharacteristic().on('change', ({ newValue }) => pushed.push(newValue))

      command.reject(new TimeoutError('Request timed out after 60000ms'))
      await jest.advanceTimersByTimeAsync(0)

      expect(pushed).toEqual([])
      expect(characteristicValue(service(), Characteristic.StatusFault)).toBe(Characteristic.StatusFault.GENERAL_FAULT)
      await expectNoResponse()
    })

    it('keeps an alarm on show when the outcome of a disarm is not known', async () => {
      accessory.update(withAttributes({ hasPermissionToChangeState: true, state: 3, hasActiveAlarm: true }))
      bed.commandPartition.mockRejectedValue(new TimeoutError('Request timed out after 60000ms'))

      await requestTarget(HomeKitSecurityTarget.DISARM).catch(() => undefined)

      await expect(currentCharacteristic().handleGetRequest()).resolves.toBe(HomeKitSecurityState.ALARM_TRIGGERED)
    })

    it('answers two requests for the same held target with its one outcome', async () => {
      const away = deferCommand()
      const outcomes = Promise.allSettled([
        requestTarget(HomeKitSecurityTarget.AWAY_ARM),
        requestTarget(HomeKitSecurityTarget.DISARM),
        requestTarget(HomeKitSecurityTarget.DISARM),
      ])
      bed.commandPartition.mockResolvedValue(livePartition)
      away.resolve()
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)

      expect((await outcomes).map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
      expect(bed.commandPartition.mock.calls.map(([, action]) => action)).toEqual(['armAway', 'disarm'])
    })

    it('answers HomeKit well before HAP gives up on the write', () => {
      // Read from HAP itself, so an update that shortens its limit fails here.
      const hapLimitMs = Number(Reflect.get(Accessory, 'TIMEOUT_WARNING'))
        + Number(Reflect.get(Accessory, 'TIMEOUT_AFTER_WARNING'))

      expect(PARTITION_COMMAND_DEADLINE_MS).toBeLessThanOrEqual(hapLimitMs - 1_000)
    })

    it('still sends the held command when the running one fails', async () => {
      const away = deferCommand()
      await armPastTheDeadline()

      const secondWrite = requestTarget(HomeKitSecurityTarget.DISARM)
      await jest.advanceTimersByTimeAsync(PARTITION_COMMAND_DEADLINE_MS)
      await secondWrite

      bed.commandPartition.mockResolvedValue(livePartition)
      away.reject(new Error('panel unreachable'))
      await jest.advanceTimersByTimeAsync(0)

      // A failed arm is the case where reaching the requested state matters
      // most; the slot must not stay stuck behind it.
      expect(bed.commandPartition).toHaveBeenCalledTimes(2)
    })
  })

  describe('when the command cannot be sent', () => {
    it('refuses a write on a panel the account may not control', async () => {
      accessory.update(livePartition)

      await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
        .rejects.toBe(HAPStatus.INSUFFICIENT_PRIVILEGES)
      expect(bed.commandPartition).not.toHaveBeenCalled()
      expect(messagesAt(log, 'error').join('\n')).toMatch(/account used cannot change the arming state/)
    })

    it('rejects a target state that maps to no command', async () => {
      accessory.update(controllable)

      await expect(requestTarget(42)).rejects.toBe(HAPStatus.INVALID_VALUE_IN_REQUEST)
      expect(bed.commandPartition).not.toHaveBeenCalled()
    })

    /**
     * Regression. Reading `platform.client` throws synchronously when the
     * configuration is unusable, and that call sat outside the try, so the
     * error left the set handler as a bare throw. HomeKit reverted the tile and
     * the log said nothing at all, which is indistinguishable from the plugin
     * having never received the tap.
     */
    it('logs and converts a failure raised before the request is sent', async () => {
      accessory.update(controllable)
      Object.defineProperty(bed.platform, 'client', {
        configurable: true,
        get() {
          throw new Error('MyAlarmCom has no usable configuration')
        },
      })

      await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      expect(messagesAt(log, 'error').join('\n')).toMatch(/^Home: could not reach Armed Away — /)
    })

    /**
     * Not every failure means nothing happened. A lost or unreadable reply can
     * belong to a command the panel carried out, and "could not reach" told
     * the user an arm failed when the house may well have been armed.
     */
    describe('when the outcome is not a refusal', () => {
      // An unreadable reply is as often a lapsed session as an acknowledgement,
      // so a disarm at the door must not be reported to Siri as done.
      it.each([
        [HomeKitSecurityTarget.AWAY_ARM, 'Armed Away'],
        [HomeKitSecurityTarget.DISARM, 'Disarmed'],
      ])('reports %p as unknown, and as failed to HomeKit, when the reply cannot be read', async (target, label) => {
        accessory.update(withAttributes({ state: 3, hasPermissionToChangeState: true }))
        bed.commandPartition.mockRejectedValue(new ApiParseError('Alarm.com returned a non-JSON response'))

        await expect(requestTarget(target)).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

        expect(messagesAt(log, 'error').join('\n'))
          .toMatch(new RegExp(`^Home: no confirmation for ${label} — Alarm.com's reply could not be read`))
        expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
      })

      it('says the outcome is unknown when the connection fails, naming only the root cause', async () => {
        accessory.update(controllable)
        bed.commandPartition.mockRejectedValue(new NetworkError(
          'Request to https://www.alarm.com/web/api/devices/partitions/1234567-127/armAway failed: fetch failed',
          { cause: new Error('other side closed') },
        ))

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

        const error = messagesAt(log, 'error').join('\n')
        expect(error).toMatch(/^Home: no confirmation for Armed Away — the connection failed \(other side closed\) after the request was sent/)
        expect(error).not.toContain('https://')
        accessory.update(controllable)
        expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
          .toBe(HomeKitSecurityTarget.DISARM)
        expect(bed.requestDeviceRefresh).toHaveBeenCalledWith('1234567-127')
      })

      // A gateway can give up while Alarm.com still holds the request for the panel.
      it('says the outcome is unknown for a gateway timeout', async () => {
        accessory.update(controllable)
        bed.commandPartition.mockRejectedValue(new ApiResponseError(504, 'Alarm.com returned 504'))

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM)).rejects.toBeDefined()

        expect(messagesAt(log, 'error').join('\n')).toMatch(/^Home: no confirmation for Armed Away — Alarm.com's gateway gave up \(HTTP 504\)/)
      })

      // Not repeated, so not known to have been refused either.
      it('says the outcome is unknown for a redirected command', async () => {
        accessory.update(controllable)
        bed.commandPartition.mockRejectedValue(new SessionRedirectedError('Alarm.com redirected the command'))

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM)).rejects.toBeDefined()

        expect(messagesAt(log, 'error').join('\n'))
          .toMatch(/^Home: no confirmation for Armed Away — Alarm.com redirected the request, so whether the panel acted is unknown/)
      })

      it('says could not reach when the command never left', async () => {
        accessory.update(controllable)
        bed.commandPartition.mockRejectedValue(new CommandNotSentError(new Error('Circuit breaker is open')))

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM)).rejects.toBeDefined()

        expect(messagesAt(log, 'error').join('\n'))
          .toMatch(/^Home: could not reach Armed Away — it was not sent \(Circuit breaker is open\)/)
      })

      it('still says could not reach for a refusal', async () => {
        accessory.update(controllable)
        bed.commandPartition.mockRejectedValue(new ApiResponseError(500, 'Alarm.com returned 500'))

        await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
          .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

        expect(messagesAt(log, 'error').join('\n')).toMatch(/^Home: could not reach Armed Away — Alarm.com returned 500/)
      })
    })

    it('reports a communication failure and forgets the pending target', async () => {
      accessory.update(controllable)
      bed.commandPartition.mockRejectedValue(new Error('Alarm.com returned 500'))

      await expect(requestTarget(HomeKitSecurityTarget.AWAY_ARM))
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      accessory.update(controllable)
      expect(characteristicValue(service(), Characteristic.SecuritySystemTargetState))
        .toBe(HomeKitSecurityTarget.DISARM)
      expect(messagesAt(log, 'error').join('\n')).toMatch(/^Home: could not reach Armed Away — /)
    })

    /**
     * Fails closed. Permission is unknown until a reading arrives, and the
     * safe answer to "may this account disarm the alarm?" when nobody knows is
     * no. This previously sent the command, because the guard tested for a
     * literal `false` that an unread partition never produces.
     */
    it('refuses the command when no state has been read yet', async () => {
      await expect(requestTarget(HomeKitSecurityTarget.DISARM))
        .rejects.toBe(HAPStatus.INSUFFICIENT_PRIVILEGES)

      expect(bed.commandPartition).not.toHaveBeenCalled()
    })

    it.each([
      ['the field is missing', {}],
      ['the field is null', { hasPermissionToChangeState: null }],
      ['the field is a string', { hasPermissionToChangeState: 'false' }],
      ['the field is zero', { hasPermissionToChangeState: 0 }],
    ])('refuses the command when %s', async (_label, overrides) => {
      // Responses are parsed with no runtime validation, so any of these can
      // arrive from a panel or an API change. Only a literal `true` may pass.
      accessory.update(withAttributes(overrides as Partial<PartitionAttributes>))

      await expect(requestTarget(HomeKitSecurityTarget.DISARM))
        .rejects.toBe(HAPStatus.INSUFFICIENT_PRIVILEGES)

      expect(bed.commandPartition).not.toHaveBeenCalled()
    })
  })
})
