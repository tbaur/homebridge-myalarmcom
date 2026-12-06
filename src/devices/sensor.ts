/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Contact, motion, and smoke sensor accessories.
 *
 * One class covers all three because they differ only in which HomeKit service
 * they publish and which characteristic carries the reading. The state
 * resolution behind them is identical.
 */

import type { Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge'
import {
  MS_PER_SECOND,
  PUSH_CONFIRM_WINDOW_MS,
  PUSH_SETTLE_GRACE_MS,
  TRANSIENT_HINT_RESET_MS,
} from '../settings'
import type { Resource, SensorAttributes, SensorServiceKind } from '../types/alarm'
import type { ImmediateStateHint } from '../types/events'
import type { Logger } from '../utils/logger'
import {
  toCharacteristicValue,
  toHomeKitSensorState,
  toImmediateSensorLabel,
  type MappedSensorState,
  type SensorCharacteristicValue,
} from '../utils/mappers'
import { createChangeLogger } from './change-log'
import type { ChangeLogger } from './change-log'
import { applyStatusFault } from './status-fault'
import type { MyAlarmComPlatform } from '../platform'

/** What the platform stores on a sensor accessory between restarts. */
export interface SensorAccessoryContext {
  deviceId: string
  kind: SensorServiceKind
  displayName: string
}

/** A push event's state, waiting for a read that agrees with it. */
interface PushedState {
  /** The state a read has to agree with. */
  isTriggered: boolean
  /** The state shown before the event, which is what a lagging read repeats. */
  before: boolean | null
  /** When the event arrived. */
  at: number
}

/** A HomeKit accessory backed by one Alarm.com sensor. */
export class SensorAccessory {
  readonly #platform: MyAlarmComPlatform
  readonly #accessory: PlatformAccessory
  readonly #log: Logger
  readonly #kind: SensorServiceKind
  readonly #service: Service
  /** Reports a reading at info only when the tile state differs from the previous one. */
  readonly #logChange: ChangeLogger
  /** Latest name Alarm.com reported, so push and poll lines agree. */
  #name: string
  /** Latest reading, or `null` before the first one. Read when arming. */
  #isTriggered: boolean | null = null
  /**
   * Whether a type that cannot be shown has been reported: one this plugin does
   * not handle, or a different one than was published. Neither clears without a
   * restart, so it is reported once per process.
   */
  #hasReportedUnsupportedType = false
  /** Whether the current run of state/openClosedStatus mismatches has been reported. */
  #hasReportedAmbiguity = false
  /** Whether the current run of readings that cannot be interpreted has been reported. */
  #hasReportedUnknown = false
  /** Clears a momentary event pulse if the confirming read never arrives. */
  #transientResetTimer: NodeJS.Timeout | null = null
  /** Alarm.com's malfunction flag from the latest reading. */
  #isMalfunctioning: boolean | undefined = undefined
  /** Set while the platform considers the last reading too old to show. */
  #isStale = false
  /**
   * Set while the latest reading could not be interpreted: a state with no
   * usable fallback, a type this plugin does not handle, or a different type
   * than the one published. The previous value is no longer known to hold.
   */
  #isUnreadable = false
  /** Alarm.com's `isBypassed` flag from the latest read. */
  #isBypassed = false
  /** Set while the latest read's `state` and `openClosedStatus` disagree. */
  #isDisputed = false
  /**
   * The state a push event showed, until a read agrees with it, a read after
   * {@link PUSH_CONFIRM_WINDOW_MS} decides, or {@link PUSH_SETTLE_GRACE_MS}
   * more has passed with no such read. Alarm.com's API lags its event stream,
   * so a read soon after an event can still report the old state.
   */
  #pushed: PushedState | null = null
  /** The latest read held back while {@link #pushed} waits, applied when the wait ends. */
  #heldRead: MappedSensorState | null = null
  /** Ends the wait for a read that agrees, even if no read arrives after it. */
  #pushWindowTimer: NodeJS.Timeout | null = null

  constructor(
    platform: MyAlarmComPlatform,
    accessory: PlatformAccessory,
    kind: SensorServiceKind,
    log: Logger,
  ) {
    this.#platform = platform
    this.#accessory = accessory
    this.#kind = kind
    this.#log = log
    this.#logChange = createChangeLogger(log)
    this.#name = (accessory.context as SensorAccessoryContext).displayName
    this.#service = this.#resolveService()

    // Replaces the cached-accessory guard (see `refuseUntilFirstRead`), which
    // would otherwise go on refusing reads after real readings arrive.
    this.#service
      .getCharacteristic(this.#primaryCharacteristic())
      .onGet(() => this.#readPrimary())
  }

  get deviceId(): string {
    return (this.#accessory.context as SensorAccessoryContext).deviceId
  }

  /** The device type established at discovery, which push frames misreport. */
  get kind(): SensorServiceKind {
    return this.#kind
  }

  /** The name Alarm.com last reported, for messages about this sensor. */
  get name(): string {
    return this.#name
  }

  /**
   * Whether this is a contact standing open, which stops a panel arming.
   *
   * Only contacts. An active motion sensor does not prevent arming, and neither
   * does a smoke detector, so counting them would refuse arms that would have
   * worked. Unknown until the first reading, and unknown means no. A stale
   * reading is unknown too: refusing an arm because a door was open hours ago
   * names a fault that may not exist, so the panel is left to decide.
   */
  get isOpenContact(): boolean {
    return this.#kind === 'contact' && !this.#isStale && !this.#isUnreadable && this.#isTriggered === true
  }

  /**
   * Whether Alarm.com's latest read flags this sensor as bypassed.
   *
   * Not yet checked on live hardware: a panel that bypassed two open windows
   * changed neither their `state` nor their `openClosedStatus`, and whether
   * this flag moved was not recorded. So it is used only to let an arm through
   * that would otherwise be refused, never to leave a contact out of a warning.
   */
  get isBypassed(): boolean {
    return this.#isBypassed
  }

  /**
   * Whether the latest read's `state` and `openClosedStatus` disagree.
   *
   * The tile shows the tripped one. The arming check does not refuse over it,
   * for the same reason it does not refuse over a stale reading: the door may
   * well be shut, and the panel knows.
   */
  get isReadingDisputed(): boolean {
    return this.#isDisputed
  }

  /** Whether a push event's state is still waiting for a read that agrees with it. */
  get hasUnconfirmedPush(): boolean {
    return this.#pushed !== null
  }

  /**
   * Whether this contact shows a pushed close while Alarm.com's latest read says
   * it is open. The arming check treats it as open but disputed, so an arm is
   * warned about rather than bypassing a door nobody has confirmed shut.
   */
  get isHeldOpen(): boolean {
    return this.#kind === 'contact'
      && !this.#isStale
      && !this.#isUnreadable
      && this.#heldRead?.isTriggered === true
  }

  /**
   * Stop waiting for a read that agrees with the last push event, so the next
   * read decides. Called when a later frame for this sensor could not be
   * decoded, other than a bypass frame: the state may have changed again, and
   * holding the old event would hide it.
   */
  dropPushedState(): void {
    this.#endPush()
  }

  /**
   * Note that Alarm.com pushed an event for this sensor, so the change lines
   * that follow name it as the source.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   * @param hint The states the event describes, when it was decoded. Only a
   *   change to one of them names the push. {@link applyImmediateState} shows
   *   them when it can; while the sensor is stale or unreadable it cannot, and
   *   the read that follows finds them instead. Leave it out when the event
   *   was not decoded.
   */
  notePush(deliveryMs: number | null, hint?: ImmediateStateHint): void {
    const label = (isTriggered: boolean): string => toImmediateSensorLabel(this.#kind, isTriggered)
    let states: readonly string[] | undefined
    if (hint !== undefined) {
      // An open-and-closed event shows "open", then the door shut again.
      states = hint.isTransient && hint.isTriggered
        ? [label(true), label(false)]
        : [label(hint.isTriggered)]
    }
    this.#logChange.notePush(deliveryMs, states)
  }

  /**
   * Latest reading, or null before the first one and while the latest reading
   * cannot be interpreted.
   *
   * The smoke PagerDuty signal follows this value, which is also what HomeKit
   * is showing. A missing reading is not a clear.
   */
  get isTriggered(): boolean | null {
    return this.#isUnreadable ? null : this.#isTriggered
  }

  /** Whether HomeKit is told this sensor's latest reading cannot be interpreted. */
  get isUnreadable(): boolean {
    return this.#isUnreadable
  }

  /**
   * Republish the name when Alarm.com reports a different one.
   *
   * The constructor sets it once and does not re-run for an existing handler, so
   * a sensor renamed at the panel kept its old HomeKit name until Homebridge
   * restarted. Tracking it here also keeps the push and poll log lines using the
   * same name — they previously read from different sources and could disagree.
   */
  updateName(displayName: string): void {
    this.#name = displayName
    const { Characteristic } = this.#platform
    if (this.#service.getCharacteristic(Characteristic.Name).value !== displayName) {
      this.#service.updateCharacteristic(Characteristic.Name, displayName)
    }
  }

  /** Release any timer this accessory owns, so shutdown is clean. */
  dispose(): void {
    this.#clearTransientReset()
    this.#endPush()
  }

  /**
   * Find or create the HomeKit service matching this sensor's kind.
   *
   * Services of the other two kinds are removed. A device id that Alarm.com
   * now reports as a different kind keeps its old service in the cache, where
   * it went on showing a frozen reading, and since the cached-accessory guard
   * it would refuse every read for good.
   */
  #resolveService(): Service {
    const { Service: HapService, Characteristic } = this.#platform
    const serviceTypes = {
      contact: HapService.ContactSensor,
      motion: HapService.MotionSensor,
      smoke: HapService.SmokeSensor,
    }

    for (const [kind, type] of Object.entries(serviceTypes)) {
      const stale = kind === this.#kind ? undefined : this.#accessory.getService(type)
      if (stale) {
        this.#accessory.removeService(stale)
      }
    }

    const serviceType = serviceTypes[this.#kind]
    const service = this.#accessory.getService(serviceType)
      ?? this.#accessory.addService(serviceType)

    service.setCharacteristic(Characteristic.Name, this.#name)

    return service
  }

  /** The characteristic carrying this sensor's primary reading. */
  #primaryCharacteristic(): WithUUID<new () => Characteristic> {
    const { Characteristic } = this.#platform
    if (this.#kind === 'contact') {
      return Characteristic.ContactSensorState
    }
    if (this.#kind === 'motion') {
      return Characteristic.MotionDetected
    }
    return Characteristic.SmokeDetected
  }

  /**
   * Answer a HomeKit read with the latest reading, or "No Response" before one.
   *
   * A sensor with no reading yet must not report "closed" or "no smoke".
   */
  #readPrimary(): SensorCharacteristicValue {
    if (this.#isStale || this.#isUnreadable || this.#isTriggered === null) {
      const { HapStatusError, HAPStatus } = this.#platform.api.hap
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    return toCharacteristicValue(this.#kind, this.#isTriggered)
  }

  /**
   * Publish a state inferred from a push event, ahead of the confirming read.
   *
   * This exists so a door that is opened and shut within a second or two still
   * registers in HomeKit. Alarm.com's API lags its event stream, so a read soon
   * after the event can still report the old state. Such a read does not undo
   * the event until {@link PUSH_CONFIRM_WINDOW_MS} has passed; the platform
   * keeps reading until one agrees. Letting the first read win put a door that
   * had just shut back to "open" until the next poll.
   *
   * Ignored while the reading is stale or cannot be interpreted. HomeKit reads
   * answer "No Response" then, and pushing a value would still reach the Home
   * app and run automations on a state that no read has confirmed. The read
   * that follows the event decides.
   *
   * @param isTransient The event already implies a return to rest, so the pulse
   *   is cleared on a timer if the confirming read never lands. Without that,
   *   a failed re-read leaves a door that has already shut showing open until
   *   the next poll — up to a day at the maximum poll interval.
   */
  applyImmediateState(isTriggered: boolean, isTransient = false): void {
    // A momentary open-and-close pulse is not the state before this event: the
    // door it describes had already shut again.
    const before = this.#transientResetTimer === null ? this.#isTriggered : false
    this.#clearTransientReset()
    if (this.#isStale || this.#isUnreadable) {
      this.#log.debug(`${this.#name}: not showing a push event while its state cannot be confirmed`)
      return
    }
    // An open-and-closed event shows "open" briefly but settles closed, so that
    // is the state a read has to agree with.
    this.#startPush(isTransient ? false : isTriggered, before)
    this.#publish(isTriggered)

    if (isTransient && isTriggered) {
      this.#transientResetTimer = setTimeout(() => {
        this.#transientResetTimer = null
        this.#log.debug(
          `${this.#name}: clearing a momentary event that was never confirmed by a read`,
        )
        // The pulse ends, but the wait for a read that agrees runs on from the
        // event, not from here.
        this.#publish(false)
      }, TRANSIENT_HINT_RESET_MS)
      this.#transientResetTimer.unref?.()
    }
  }

  /** Show a state in HomeKit and log the change. */
  #publish(isTriggered: boolean): void {
    this.#isTriggered = isTriggered
    this.#service.updateCharacteristic(
      this.#primaryCharacteristic(),
      toCharacteristicValue(this.#kind, isTriggered),
    )
    this.#logChange.report(this.#name, toImmediateSensorLabel(this.#kind, isTriggered))
  }

  /** Wait for a read that agrees with a push event, for at most the window plus the grace. */
  #startPush(isTriggered: boolean, before: boolean | null): void {
    this.#endPush()
    const pushed: PushedState = { isTriggered, before, at: Date.now() }
    this.#pushed = pushed
    this.#pushWindowTimer = setTimeout(() => {
      this.#pushWindowTimer = null
      const held = this.#heldRead
      this.#endPush()
      // The reads kept disagreeing and the last one never arrived: show the
      // latest of them rather than keep a push nothing has confirmed.
      if (held !== null && held.isTriggered !== pushed.isTriggered) {
        this.#warnPushOverruled(held.isTriggered, pushed)
        this.#showReading(held)
      }
    }, PUSH_CONFIRM_WINDOW_MS + PUSH_SETTLE_GRACE_MS)
    this.#pushWindowTimer.unref?.()
  }

  #endPush(): void {
    this.#pushed = null
    this.#heldRead = null
    if (this.#pushWindowTimer) {
      clearTimeout(this.#pushWindowTimer)
      this.#pushWindowTimer = null
    }
  }

  #clearTransientReset(): void {
    if (this.#transientResetTimer) {
      clearTimeout(this.#transientResetTimer)
      this.#transientResetTimer = null
    }
  }

  /**
   * Push a fresh Alarm.com reading into HomeKit.
   *
   * A reading that cannot be used (a type this plugin does not handle, a
   * different type than was published, or a state it cannot interpret) leaves
   * the previous value in place rather than substituting a default. Reads
   * answer "No Response" with a fault until a usable reading arrives, so a
   * sensor never quietly reports "all clear".
   */
  update(resource: Resource<SensorAttributes>): void {
    const attributes = resource.attributes
    const name = this.#name
    const mapped = toHomeKitSensorState(attributes)

    // Each unreadable case keeps the previous value but stops vouching for it:
    // reads answer "No Response" and a fault shows until a reading can be used.
    // Each is warned once, not once per poll.
    if (!mapped) {
      if (!this.#hasReportedUnsupportedType) {
        this.#hasReportedUnsupportedType = true
        this.#log.warn(
          `Sensor "${name}" reported an unsupported device type ${String(attributes.deviceType)}; `
          + 'showing it as not responding.',
        )
      }
      this.#markUnreadable()
      return
    }

    // The service was chosen from the device type at construction and does not
    // change afterwards. If Alarm.com reports a different type for this id — a
    // reassigned device — writing the new reading to the old service would put a
    // motion value on a contact characteristic. Keep the value and stop vouching
    // for it instead.
    if (mapped.kind !== this.#kind) {
      if (!this.#hasReportedUnsupportedType) {
        this.#hasReportedUnsupportedType = true
        this.#log.warn(
          `Sensor "${name}" is now reporting as a ${mapped.kind} sensor but was published as ${this.#kind}; `
          + 'showing it as not responding. Restart Homebridge to republish it.',
        )
      }
      this.#markUnreadable()
      return
    }

    if (!mapped.isKnown) {
      if (!this.#hasReportedUnknown) {
        this.#hasReportedUnknown = true
        this.#log.warn(
          `Sensor "${name}" reported state ${String(attributes.state)} with openClosedStatus ${String(attributes.openClosedStatus)}, `
          + 'neither of which this plugin recognises; showing it as not responding. Please report this.',
        )
      }
      this.#markUnreadable()
      return
    }

    this.#reportAmbiguity(attributes, mapped)
    this.#noteReadable()
    if (this.#acceptsRead(mapped)) {
      this.#showReading(mapped)
    }

    const { Characteristic } = this.#platform

    // StatusActive is how HomeKit expresses "this sensor exists but is not
    // currently supervised", which is exactly what disabled monitoring means.
    this.#service.updateCharacteristic(
      Characteristic.StatusActive,
      attributes.isMonitoringEnabled !== false,
    )

    this.#isMalfunctioning = attributes.isMalfunctioning
    this.#isBypassed = attributes.isBypassed === true
    this.#applyFault()
  }

  /** Show a read in HomeKit. A read that is shown ends any momentary event pulse. */
  #showReading(mapped: MappedSensorState): void {
    this.#clearTransientReset()
    this.#service.updateCharacteristic(this.#primaryCharacteristic(), mapped.value)
    this.#isTriggered = mapped.isTriggered
    this.#isDisputed = mapped.isDisputed
    // A disputed or fallback reading is logged as the value the tile shows.
    // Alarm.com's own text for `state` would contradict the tile, and the
    // ambiguity warning already names both raw values.
    const shown = toImmediateSensorLabel(this.#kind, mapped.isTriggered)
    this.#logChange.report(this.#name, mapped.isAmbiguous ? shown : mapped.label, shown)
  }

  /** Warn once per run of readings whose two fields do not match. */
  #reportAmbiguity(attributes: SensorAttributes, mapped: MappedSensorState): void {
    if (!mapped.isAmbiguous) {
      this.#hasReportedAmbiguity = false
      return
    }
    if (this.#hasReportedAmbiguity) {
      return
    }
    this.#hasReportedAmbiguity = true
    this.#log.warn(
      `Sensor "${this.#name}" reported state ${String(attributes.state)} with openClosedStatus ${String(attributes.openClosedStatus)}, which this plugin does not recognise as a matched pair. Treating it as "${toImmediateSensorLabel(this.#kind, mapped.isTriggered)}"; please report this.`,
    )
  }

  /** Clear the unreadable state, and say so if it was set. */
  #noteReadable(): void {
    if (this.#isUnreadable) {
      this.#log.info(`Sensor "${this.#name}" is sending readings this plugin can use again.`)
    }
    this.#isUnreadable = false
    this.#hasReportedUnknown = false
  }

  /**
   * Whether a read may replace the state a push event showed.
   *
   * A read that agrees confirms the event. One that disagrees is held back
   * while the event is recent, because Alarm.com's API has not caught up yet.
   * Once {@link PUSH_CONFIRM_WINDOW_MS} has passed, the read wins and the
   * disagreement is logged.
   */
  #acceptsRead(mapped: MappedSensorState): boolean {
    const pushed = this.#pushed
    if (pushed === null) {
      return true
    }
    if (pushed.isTriggered === mapped.isTriggered) {
      this.#endPush()
      return true
    }
    // Only the state from before the event can be the API lagging behind. Any
    // other reading is news, such as a door opened again after an open-and-
    // close event, and is shown at once.
    if (mapped.isTriggered !== pushed.before) {
      this.#endPush()
      return true
    }
    if (Date.now() - pushed.at < PUSH_CONFIRM_WINDOW_MS) {
      this.#heldRead = mapped
      this.#log.debug(
        `${this.#name}: Alarm.com still reports ${toImmediateSensorLabel(this.#kind, mapped.isTriggered)}; `
        + 'waiting for it to catch up with the push event',
      )
      return false
    }

    this.#endPush()
    this.#warnPushOverruled(mapped.isTriggered, pushed)
    return true
  }

  #warnPushOverruled(isTriggered: boolean, pushed: PushedState): void {
    const read = toImmediateSensorLabel(this.#kind, isTriggered)
    this.#log.warn(
      `${this.#name}: Alarm.com still reports ${read} ${Math.round((Date.now() - pushed.at) / MS_PER_SECOND)}s `
      + `after its push event said ${toImmediateSensorLabel(this.#kind, pushed.isTriggered)}; showing ${read}.`,
    )
  }

  /**
   * Mark the last reading as too old to show, or current again.
   *
   * While stale, HomeKit reads answer "No Response" and StatusFault is raised,
   * because "closed" or "no smoke" from an hour ago is not a safe answer. The
   * platform decides when the reading is too old.
   */
  setStale(isStale: boolean): void {
    if (this.#isStale === isStale) {
      return
    }
    this.#isStale = isStale
    // A push from before the outage says nothing about the state after it, and
    // a pulse must not end by publishing "closed" while reads answer No Response.
    if (isStale) {
      this.#clearTransientReset()
      this.#endPush()
    }
    this.#applyFault()
  }

  #markUnreadable(): void {
    this.#clearTransientReset()
    this.#endPush()
    this.#isUnreadable = true
    this.#applyFault()
  }

  #applyFault(): void {
    const { Characteristic } = this.#platform
    if (this.#isStale || this.#isUnreadable) {
      this.#service.updateCharacteristic(
        Characteristic.StatusFault,
        Characteristic.StatusFault.GENERAL_FAULT,
      )
      return
    }
    applyStatusFault(this.#service, Characteristic, this.#isMalfunctioning)
  }
}
