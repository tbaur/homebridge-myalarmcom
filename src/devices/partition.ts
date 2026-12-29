/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Security panel accessory.
 */

import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import {
  ApiParseError,
  ApiResponseError,
  CommandNotSentError,
  NetworkError,
  OperationAbortedError,
  SessionRedirectedError,
  ReadOnlyPartitionError,
  TimeoutError,
} from '../errors'
import {
  MS_PER_SECOND,
  PARTITION_COMMAND_DEADLINE_MS,
  PARTITION_TARGET_SETTLE_MS,
} from '../settings'
import {
  ArmingModifier,
  acceptsArmingModifier,
  isNightArmed,
  supportsNightArming,
  type PartitionAttributes,
  type PartitionAction,
  type Resource,
} from '../types/alarm'
import type { Logger } from '../utils/logger'
import { createChangeLogger } from './change-log'
import type { ChangeLogger } from './change-log'
import { applyStatusFault } from './status-fault'
import {
  HomeKitSecurityState,
  HomeKitSecurityTarget,
  armingModeFor,
  toDisplayedSecurityState,
  toHomeKitSecurityState,
  toPartitionAction,
  toSecurityStateLabel,
} from '../utils/mappers'
import { sanitizeError, sanitizeString } from '../utils/sanitizers'
import type { MyAlarmComPlatform, OpenContact } from '../platform'

/** What the platform stores on a partition accessory between restarts. */
export interface PartitionAccessoryContext {
  deviceId: string
  kind: 'partition'
  displayName: string
}

/** How a command finished, once it eventually did. */
type CommandOutcome = { isOk: true } | { isOk: false, error: unknown }

/**
 * What a failed command means for the panel.
 *
 * Not every failure means nothing happened. Alarm.com holds an arming request
 * open until the panel acknowledges, so a reply that is lost or unreadable can
 * belong to a command the panel carried out. Saying "could not reach" there
 * told the user an arm failed when the house may well be armed. The reverse
 * is not assumed either: an unreadable reply is as often a lapsed session as
 * an acknowledgement, so nothing is reported as done without a read.
 */
interface CommandFailure {
  /** Whether the panel may have acted despite the failure. */
  isOutcomeUnknown: boolean
  detail: string
}

/** The innermost reason in a chain of wrapped errors, without the request URL. */
function rootCause(error: unknown): string {
  let current: unknown = error
  while (current instanceof Error && current.cause instanceof Error) {
    current = current.cause
  }
  return current instanceof Error ? sanitizeString(current.message) : sanitizeError(current)
}

/** A target requested while another command was still out at Alarm.com. */
interface QueuedRequest {
  action: PartitionAction
  target: number
  options: { nightArming: boolean, forceBypass: boolean }
  outcome: Promise<CommandOutcome>
  /** Hands the outcome to the HomeKit writes that asked, if they are still waiting. */
  settle: (outcome: CommandOutcome) => void
}

/**
 * One command attempt, carried so its outcome can be reported whenever it lands.
 *
 * These three travel together because a command outlives the reply to HomeKit:
 * by the time it finishes, the local variables that described it are long gone
 * and another command may have started.
 */
interface CommandAttempt {
  /** The HomeKit state this command is trying to reach. */
  target: number
  /** When the request left, for reporting how long the panel took. */
  startedAt: number
  /** Sequence value, so an attempt can recognise it has been superseded. */
  token: number
}

/** A HomeKit security system backed by one Alarm.com partition. */
export class PartitionAccessory {
  readonly #platform: MyAlarmComPlatform
  readonly #accessory: PlatformAccessory
  readonly #log: Logger
  readonly #service: Service

  /** Latest attributes seen, so characteristic reads never hit the network. */
  #attributes: PartitionAttributes | null = null
  /** What HomeKit last asked for, held until Alarm.com confirms the change. */
  #targetState: number | null = null
  /**
   * The last arming mode Alarm.com reported, for the target during an alarm.
   *
   * Only ever from a reading. It once held the last target shown, a request
   * included, so a disarm that failed during an alarm left "Disarm" standing on
   * a panel that was armed and sounding.
   */
  #lastReportedMode: number | undefined = undefined
  /**
   * Whether a command may have changed the panel since the last reading: it was
   * accepted, or its outcome is not known.
   *
   * An arm that went through, followed by a disarm that failed in an outage,
   * left "Disarmed" from before both on an armed panel.
   */
  #mayHaveChanged = false
  /**
   * The newest command that was accepted and that no reading has shown yet: the
   * mode before it, the one it asked for, and when it was sent.
   *
   * Alarm.com accepts an arm before the panel has carried it out. Measured
   * live, an arm was accepted at 18.4 s and reported at 20.0 s, and the read
   * after a command goes out within a second. Taken as news, that reading
   * brought "Disarmed" back just before the panel armed.
   */
  #accepted: { from: number | undefined, target: number, sentAt: number } | null = null
  /** When {@link #targetState} was set, so a never-confirmed target can expire. */
  #targetSetAt = 0
  /**
   * Counts commands, so a slow one can tell it has been superseded.
   *
   * A command outlives the HAP deadline by up to fifty seconds, and HomeKit is
   * free to send another the moment that deadline passes. Comparing this at the
   * end against the value taken at the start is how an outcome knows whether
   * the tile is still its to speak for.
   */
  #commandSequence = 0

  /**
   * The command currently out at Alarm.com, or null when nothing is running.
   *
   * Alarm.com applies commands in *completion* order, not request order, so two
   * in flight at once means the panel lands on whichever finishes last. Measured
   * live: an away arm and a disarm sent twelve seconds apart, the disarm
   * returning accepted in 1.1s against a panel still inside its exit delay — and
   * so still reporting disarmed — and the arm it was meant to replace landing
   * afterwards. The panel finished armed while HomeKit had been told disarmed.
   */
  #inFlight: Promise<CommandOutcome> | null = null
  /** The attempt behind {@link #inFlight}. */
  #inFlightAttempt: CommandAttempt | null = null

  /**
   * The newest target requested while something was already running.
   *
   * One slot, latest wins. Nobody wants the third of four taps replayed; they
   * want the last one. The write that asked waits for the outcome like any
   * other, up to the HAP deadline, and one that is replaced before it was sent
   * is answered as failed, because nothing was done about it.
   */
  #queued: QueuedRequest | null = null
  /** Ends the wait of each HomeKit write that has not been answered yet. */
  readonly #waits = new Set<() => void>()
  /** Reports a state at info only when it differs from the previous one. */
  readonly #logChange: ChangeLogger
  /** Whether an active alarm was already reported, so it is warned about once. */
  #hasReportedAlarm = false
  /** Inputs behind the characteristic props, so they are only reapplied on change. */
  #propsSignature: string | null = null
  /** Set while a target value no longer offered is kept valid until it is replaced. */
  #isHoldingTarget = false
  /** Set while the platform considers the last reading too old to show. */
  #isStale = false

  constructor(
    platform: MyAlarmComPlatform,
    accessory: PlatformAccessory,
    log: Logger,
  ) {
    this.#platform = platform
    this.#accessory = accessory
    this.#log = log
    this.#logChange = createChangeLogger(log)

    const { Service: HapService, Characteristic } = platform
    this.#service = accessory.getService(HapService.SecuritySystem)
      ?? accessory.addService(HapService.SecuritySystem)

    this.#service.setCharacteristic(
      Characteristic.Name,
      (accessory.context as PartitionAccessoryContext).displayName,
    )

    this.#service
      .getCharacteristic(Characteristic.SecuritySystemCurrentState)
      .onGet(() => this.#readCurrentState())

    this.#service
      .getCharacteristic(Characteristic.SecuritySystemTargetState)
      .onGet(() => this.#readTargetState())
      .onSet((value) => this.#handleTargetState(value))
  }

  get deviceId(): string {
    return (this.#accessory.context as PartitionAccessoryContext).deviceId
  }

  /**
   * Whether Alarm.com reports this partition in alarm.
   *
   * False until the first reading. Only a literal `true` counts, which is the
   * same rule the HomeKit tile uses.
   */
  get hasActiveAlarm(): boolean {
    return this.#attributes?.hasActiveAlarm === true
  }

  /**
   * Note that Alarm.com pushed an event for this partition, so the change line
   * that the read after it produces names it as the source.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   */
  notePush(deliveryMs: number | null): void {
    this.#logChange.notePush(deliveryMs)
  }

  /**
   * Republish the name when Alarm.com reports a different one.
   *
   * The constructor sets it once, and the constructor does not re-run for an
   * existing handler — so a device renamed at the panel kept its old HomeKit
   * name until Homebridge restarted, even though the platform was already
   * writing the new one into the accessory context.
   */
  updateName(displayName: string): void {
    const { Characteristic } = this.#platform
    if (this.#service.getCharacteristic(Characteristic.Name).value !== displayName) {
      this.#service.updateCharacteristic(Characteristic.Name, displayName)
    }
  }

  /** The panel's name, falling back to its ID when Alarm.com omits one. */
  get #name(): string {
    return this.#attributes?.description ?? this.deviceId
  }

  /** The panel's name, for messages about it. */
  get name(): string {
    return this.#name
  }

  /**
   * The state to show, or `undefined` when there is no reading yet or the
   * panel's state is unrecognised.
   *
   * Kept separate from the characteristic write so an unmappable state can
   * leave the previous value alone. HAP needs *some* value to publish, so
   * {@link update} withholds the write rather than invent one. A read is under
   * no such constraint and refuses instead: see {@link #requireDisplayedState}.
   */
  #displayedState(): number | undefined {
    if (!this.#attributes) {
      return undefined
    }
    return toDisplayedSecurityState(this.#attributes)
  }

  /**
   * What to show as the *target* state, which HAP restricts to 0-3.
   *
   * `ALARM_TRIGGERED` (4) is a legal current state and an illegal target. Writing
   * it made HAP clamp silently to 3 — so during an alarm the tile read
   * "Triggered" while its control read "Disarm", and a characteristic warning was
   * emitted on every poll for the duration. During an alarm Alarm.com keeps
   * reporting the arming mode underneath, so that mode is the honest answer.
   */
  #targetToShow(displayedState: number): number | undefined {
    if (this.#targetState !== null) {
      return this.#targetState
    }
    if (displayedState === HomeKitSecurityState.ALARM_TRIGGERED) {
      return this.#lastReportedMode
    }
    return displayedState
  }

  /** Answer a HomeKit read of the panel's state, or refuse to answer at all. */
  #readCurrentState(): number {
    return this.#requireDisplayedState()
  }

  /**
   * Answer a HomeKit read of the arming mode, or refuse to answer at all.
   *
   * The undefined case is reachable and used to answer `DISARM`. It happens
   * when the very first reading has an alarm sounding and an arming mode this
   * plugin does not know: {@link update} rightly withholds the target write, and
   * {@link #targetToShow} has nothing to fall back on. Substituting "disarmed"
   * there told HomeKit a house with its alarm going off was unarmed — the exact
   * false-safety signal {@link #requireDisplayedState} exists to prevent, so it
   * refuses the same way.
   */
  #readTargetState(): number {
    const target = this.#targetToShow(this.#requireDisplayedState())
    if (target === undefined) {
      throw new this.#platform.api.hap.HapStatusError(this.#platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    return target
  }

  /**
   * The state to answer a read with, or a refusal to answer.
   *
   * Three situations leave the panel's real state unknown: no reading has
   * arrived yet; a reading whose state Alarm.com describes in terms this plugin
   * cannot map, which {@link update} has already flagged as a fault; and a
   * reading that a later command may have overtaken. The first is mostly
   * covered before this handler exists: a cached accessory refuses reads from
   * startup until discovery reads it (see `refuseUntilFirstRead`). Answering
   * "disarmed" for any of them is a false-safety signal on a physical alarm, because neither the
   * Home app nor an automation can tell it apart from a panel that genuinely is
   * disarmed. HomeKit is told the accessory cannot be reached instead, and
   * shows "No Response".
   *
   * Refusing also protects what {@link update} was already trying to do. It
   * withholds the write on an unmappable state so the last known value stays
   * put; a read that answered "disarmed" would be written straight back into
   * that cached value by HAP, undoing it.
   */
  #requireDisplayedState(): number {
    const displayedState = this.#displayedState()
    if (displayedState === undefined || this.#isStale || this.#isOvertaken(displayedState)) {
      throw new this.#platform.api.hap.HapStatusError(this.#platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    return displayedState
  }

  /**
   * Whether the last reading can no longer be shown, because of a command since.
   *
   * It still can while the tile shows the way to a different state, as in
   * "Arming...". On its own, or as proof that the request was met, it cannot.
   * An alarm stays on show until a reading says that it is over.
   */
  #isOvertaken(displayedState: number): boolean {
    return this.#mayHaveChanged
      && displayedState !== HomeKitSecurityState.ALARM_TRIGGERED
      && (this.#targetState === null || this.#targetState === displayedState)
  }

  /**
   * Restrict the modes HomeKit offers to those the panel actually accepts.
   *
   * Alarm.com signals night arming by the presence of an `ArmedNight` entry in
   * its extended arming options. Offering the mode when the panel lacks it
   * produces a command the panel rejects, which the user experiences as the
   * Home app silently snapping back.
   *
   * The list must also cover any state the panel can *report*, which is not the
   * same set. Night arming is generally available at the keypad whatever the
   * options advertise, and a panel night-armed that way reports state 4 to an
   * account that cannot command it. Withholding the value then left the tile
   * unable to describe the panel at all: HAP refused the matching target as out
   * of range and the Home app showed a system stuck mid-transition. This is the
   * same trap {@link #targetToShow} documents for `ALARM_TRIGGERED`.
   */
  #applyValidTargetStates(attributes: PartitionAttributes): void {
    const { Characteristic } = this.#platform

    const validValues = [
      HomeKitSecurityTarget.STAY_ARM,
      HomeKitSecurityTarget.AWAY_ARM,
      HomeKitSecurityTarget.DISARM,
    ]

    if (supportsNightArming(attributes) || isNightArmed(attributes)) {
      validValues.push(HomeKitSecurityTarget.NIGHT_ARM)
    }

    const { Perms } = this.#platform.api.hap
    const readOnly = [Perms.PAIRED_READ, Perms.NOTIFY]

    // hap-nodejs moves a value that drops out of `validValues` to the first one
    // left, which is Stay, and tells HomeKit. Leaving night mode flashed a Stay
    // target, and if no new target could be written, Stay remained. The value
    // HomeKit holds stays valid until update() writes the new target, then the
    // list narrows.
    const characteristic = this.#service.getCharacteristic(Characteristic.SecuritySystemTargetState)
    const current = characteristic.value
    this.#isHoldingTarget = typeof current === 'number' && !validValues.includes(current)

    // A partition HomeKit may not command gets a read-only tile rather than
    // controls that always fail. The test matches the one guarding the write
    // deliberately: anything other than a literal `true` refuses the command,
    // so anything other than a literal `true` must also present as read-only.
    //
    // Both branches state the permissions. Omitting them on the writable branch
    // left a tile read-only for the life of the process once it had been set
    // that way, so an account later granted permission to arm never regained it.
    characteristic.setProps({
      validValues: this.#isHoldingTarget && typeof current === 'number' ? [...validValues, current] : validValues,
      perms: this.#canChangeState(attributes)
        ? [...readOnly, Perms.PAIRED_WRITE]
        : readOnly,
    })
  }

  /**
   * Whether HomeKit may arm or disarm this partition.
   *
   * Both gates must pass: `allowHomeKitArming` (the install opted into a keypad)
   * and a literal `hasPermissionToChangeState: true` from Alarm.com. Fails
   * closed. Responses are parsed without runtime validation, so an absent, null
   * or renamed field arrives as `undefined`, and the safe answer to "may this
   * account disarm a physical alarm?" when nobody knows is no.
   */
  #canChangeState(attributes: PartitionAttributes): boolean {
    return this.#platform.isHomeKitArmingAllowed && attributes.hasPermissionToChangeState === true
  }

  /**
   * Refresh the HomeKit characteristic properties when their inputs change.
   *
   * Computing them only on the first reading meant a panel that later gained
   * night arming, or an account that was granted permission to arm, kept the
   * first reading's properties for the life of the process.
   */
  #syncTargetStateProps(attributes: PartitionAttributes): void {
    const canChangeState = this.#canChangeState(attributes)
    // Every input to the properties belongs in the signature. Night arming is
    // two of them, because the panel entering that state changes the offered
    // values just as advertising it does.
    const signature = [
      canChangeState,
      supportsNightArming(attributes),
      isNightArmed(attributes),
    ].map(String).join(':')

    if (signature === this.#propsSignature && !this.#isHoldingTarget) {
      return
    }

    const isFirstApply = this.#propsSignature === null
    this.#propsSignature = signature
    this.#applyValidTargetStates(attributes)

    if (isFirstApply && !canChangeState) {
      if (!this.#platform.isHomeKitArmingAllowed) {
        this.#log.info(
          `HomeKit arming is turned off for "${this.#name}"; the tile is display-only.`,
        )
      } else {
        this.#log.warn(
          `The Alarm.com account used cannot change the arming state of "${this.#name}".`,
        )
      }
    }
  }

  /** Push fresh partition attributes into HomeKit. */
  update(resource: Resource<PartitionAttributes>): void {
    const attributes = resource.attributes
    this.#attributes = attributes
    this.#lastReportedMode = toHomeKitSecurityState(attributes.state) ?? this.#lastReportedMode
    if (!this.#isFromBeforeCommand(this.#lastReportedMode)) {
      this.#accepted = null
      this.#mayHaveChanged = false
    }

    this.#syncTargetStateProps(attributes)

    const { Characteristic } = this.#platform
    const displayedState = this.#displayedState()

    // Reported before the unrecognised-state branch below, so an unmappable
    // reading cannot swallow the edge into or out of an active alarm.
    this.#reportAlarmState(attributes)

    if (displayedState === undefined) {
      // Never guess. Showing a green, safe-looking tile for a panel whose real
      // state is unknown is the one failure mode a security integration must
      // not have, so the previous value stands and the tile is flagged faulty.
      this.#log.warn(
        `"${this.#name}" reported an arming state this plugin does not recognise (${String(attributes.state)}); `
        + 'leaving the previous state in place and flagging a fault.',
      )
      this.#service.updateCharacteristic(
        Characteristic.StatusFault,
        Characteristic.StatusFault.GENERAL_FAULT,
      )
      // Still expire a pending target. Otherwise a panel stuck on an unmapped
      // state leaves the Home app showing "Arming…" indefinitely.
      this.#expireUnconfirmedTarget()
      return
    }

    this.#service.updateCharacteristic(
      Characteristic.SecuritySystemCurrentState,
      displayedState,
    )

    this.#resolveTargetState(attributes, displayedState)
    this.#publishTarget(displayedState)
    // Narrows the valid values now that the target they were held for is replaced.
    this.#syncTargetStateProps(attributes)

    this.#applyFault()

    this.#logChange.report(this.#name, toSecurityStateLabel(displayedState))
  }

  /** Whether a reading can still be from before the panel carried out an accepted command. */
  #isFromBeforeCommand(mode: number | undefined): boolean {
    return this.#accepted !== null
      && mode === this.#accepted.from
      && mode !== this.#accepted.target
      && Date.now() - this.#accepted.sentAt < PARTITION_TARGET_SETTLE_MS
  }

  /** Write the target to show into HomeKit, when there is one. */
  #publishTarget(displayedState: number): void {
    const target = this.#targetToShow(displayedState)
    if (target !== undefined) {
      this.#service.updateCharacteristic(
        this.#platform.Characteristic.SecuritySystemTargetState,
        target,
      )
    }
  }

  /**
   * Mark the last reading as too old to show, or current again.
   *
   * While stale, HomeKit reads answer "No Response" and StatusFault is raised.
   * An old reading is no more trustworthy than none: a panel shown as disarmed
   * from an hour ago is the false-safety signal {@link #requireDisplayedState}
   * exists to prevent. The platform decides when the reading is too old.
   */
  setStale(isStale: boolean): void {
    if (this.#isStale === isStale) {
      return
    }
    this.#isStale = isStale
    this.#applyFault()
  }

  /** StatusFault from what is known: stale, overtaken, unrecognised, or Alarm.com's own flag. */
  #applyFault(): void {
    const { Characteristic } = this.#platform
    const displayedState = this.#displayedState()
    if (displayedState === undefined || this.#isStale || this.#isOvertaken(displayedState)) {
      this.#service.updateCharacteristic(
        Characteristic.StatusFault,
        Characteristic.StatusFault.GENERAL_FAULT,
      )
      return
    }
    applyStatusFault(this.#service, Characteristic, this.#attributes?.isMalfunctioning)
  }

  /**
   * Stop overriding the target once the panel confirms it, or gives up.
   *
   * The expiry matters because confirmation is not guaranteed: a night arm is
   * sent as a stay command, so the panel lands on a state that never equals the
   * requested target, and an arm the user aborts at the keypad never arrives at
   * all. Without it the Home app shows "Arming…" indefinitely.
   *
   * Compared with the arming mode rather than the state shown, because the
   * alarm flag can still be up after a disarm and hides that the panel obeyed.
   */
  #resolveTargetState(attributes: PartitionAttributes, displayedState: number): void {
    if (this.#targetState === null) {
      return
    }

    // A held request has not been sent, so no reading confirms it yet. Tapping
    // Disarm during an Away exit delay holds the Disarm while the panel still
    // reads disarmed; taking that as confirmation dropped the target, and the
    // tile then showed Armed Away while the Disarm was still to be sent.
    if (this.#queued !== null && this.#queued.target === this.#targetState) {
      return
    }

    if (this.#targetState === toHomeKitSecurityState(attributes.state)) {
      this.#targetState = null
      return
    }

    this.#expireUnconfirmedTarget(displayedState)
  }

  /** Drop a pending target the panel has had long enough to confirm. */
  #expireUnconfirmedTarget(currentState?: number): void {
    if (this.#targetState === null || Date.now() - this.#targetSetAt < PARTITION_TARGET_SETTLE_MS) {
      return
    }

    const reached = currentState === undefined
      ? 'a state this plugin does not recognise'
      : toSecurityStateLabel(currentState)
    this.#log.info(
      `"${this.#name}" did not reach ${toSecurityStateLabel(this.#targetState)}; showing ${reached} instead.`,
    )
    this.#targetState = null
  }

  /** Warn on the edge into alarm, and say so plainly when it clears. */
  #reportAlarmState(attributes: PartitionAttributes): void {
    const hasActiveAlarm = attributes.hasActiveAlarm === true

    if (hasActiveAlarm && !this.#hasReportedAlarm) {
      this.#log.warn(`Alarm.com reports an active alarm on "${this.#name}"`)
    } else if (!hasActiveAlarm && this.#hasReportedAlarm) {
      this.#log.info(`The alarm on "${this.#name}" has cleared`)
    }

    this.#hasReportedAlarm = hasActiveAlarm
  }


  /**
   * Send an arming change requested from HomeKit.
   *
   * `forceBypass` is gated on the panel advertising it for the mode being
   * requested. `nightArming` is not gated here. The tile offers night arming
   * when the panel advertises it, and also while the panel is night-armed from
   * the keypad, so a night request can reach a panel that does not advertise
   * it. If Alarm.com refuses it, the failure is logged like any other.
   *
   * An unadvertised modifier is not necessarily fatal — `forceBypass: true` was
   * measured accepted by a panel advertising only `BYPASS_SENSORS` — but the
   * gate stays, because sending a flag the panel never offered is not something
   * to do on a guess with someone's alarm.
   */
  async #handleTargetState(value: CharacteristicValue): Promise<void> {
    const attributes = this.#assertCanCommand()
    const target = Number(value)
    const action = toPartitionAction(target)

    if (!action) {
      throw new this.#platform.api.hap.HapStatusError(this.#platform.api.hap.HAPStatus.INVALID_VALUE_IN_REQUEST)
    }

    if (action !== 'disarm') {
      this.#checkOpenContacts(attributes, target)
    }

    this.#targetState = target
    this.#targetSetAt = Date.now()

    await this.#sendCommand(
      action,
      target,
      buildCommandOptions(attributes, target, this.#platform.isSensorBypassAllowed),
    )
  }

  /**
   * Name the open contacts an arm will bypass, or refuse an arm the panel is
   * certain to reject, before spending a minute on it.
   *
   * A panel asked to arm over an open contact does not answer at all. The
   * request stays open until the client's own ceiling expires, so the user
   * waited a full minute to be told something the plugin already knew the
   * moment they tapped. Answering now costs nothing and reverts the tile at
   * once.
   *
   * An arm that will bypass them goes ahead with a warning. The Alarm.com app
   * asks before it bypasses an open door and HomeKit cannot ask, so without the
   * warning nothing said that a door had been left unmonitored.
   *
   * The open sensors are named because "close the sensor" is not usable advice
   * when the whole question is which one.
   *
   * A contact Alarm.com flags as bypassed does not cause a refusal, because a
   * panel arms over a bypassed zone. Nor does one whose two readings disagree,
   * because it may be shut, and the panel knows. Neither is left out of the
   * warning: the bypass flag is not yet checked on live hardware, and a wrong
   * guess here should cost at most the one-minute wait, never a silent bypass.
   *
   * Asks {@link willBypassOpenSensors} rather than the setting, because the
   * setting alone is not enough for a bypass to happen. Waving the arm through
   * on the setting while the command builder withheld the flag left the setting
   * switched on, no bypass sent, and the full sixty-second hang back — the very
   * thing this check exists to remove.
   */
  #checkOpenContacts(attributes: PartitionAttributes, target: number): void {
    const open = this.#platform.listOpenContacts()
    const isBypassAllowed = this.#platform.isSensorBypassAllowed
    if (open.length > 0 && willBypassOpenSensors(attributes, target, isBypassAllowed)) {
      this.#warnOfBypass(open.map((contact) => contact.name), target)
      return
    }

    const blocking = namesOf(open, false)
    const unsure = namesOf(open, true)
    if (unsure.length > 0) {
      const isSingle = unsure.length === 1
      this.#log.debug(
        `${this.#name}: leaving ${formatNameList(unsure)} to the panel for ${toSecurityStateLabel(target)}, `
        + `because Alarm.com flags ${isSingle ? 'it' : 'them'} as bypassed or ${isSingle ? 'its' : 'their'} readings disagree`,
      )
    }
    if (blocking.length > 0) {
      this.#refuseArm(blocking, target, isBypassAllowed)
    }
  }

  #warnOfBypass(open: readonly string[], target: number): void {
    const isSingle = open.length === 1
    this.#log.warn(
      `${this.#name}: ${formatNameList(open)} ${isSingle ? 'is' : 'are'} open, so the panel is asked `
      + `to bypass ${isSingle ? 'it' : 'them'} for ${toSecurityStateLabel(target)}. `
      + `${isSingle ? 'It' : 'They'} will not be monitored.`,
    )
  }

  #refuseArm(open: readonly string[], target: number, isBypassAllowed: boolean): never {
    const isSingle = open.length === 1
    // Which advice to give depends on why no bypass is coming. Telling someone
    // to switch on a setting they already switched on reads as the plugin not
    // listening, when the real answer is that their panel will not do it.
    const remedy = isBypassAllowed
      ? `This panel does not offer sensor bypass for that mode, so ${isSingle ? 'it has' : 'they have'} to be closed.`
      : `Close ${isSingle ? 'it' : 'them'}, or turn on "Allow arming with open sensors" `
        + `to have the panel bypass ${isSingle ? 'it' : 'them'}.`

    this.#log.error(
      `${this.#name}: cannot reach ${toSecurityStateLabel(target)} because `
      + `${formatNameList(open)} ${isSingle ? 'is' : 'are'} open. ${remedy}`,
    )

    throw new this.#platform.api.hap.HapStatusError(this.#platform.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
  }

  /**
   * Refuse the command unless HomeKit is allowed to arm this partition.
   *
   * Both `allowHomeKitArming` and a known Alarm.com arm permission must pass.
   * Fails closed. Responses are parsed without runtime validation, so an
   * absent, null or renamed field arrives as `undefined` here. Testing for
   * literal `false` would let a read-only account silently regain the ability
   * to disarm a physical alarm the moment Alarm.com changed a name. A partition
   * with no reading yet is refused for the same reason: nobody knows whether
   * this account may disarm it.
   */
  #assertCanCommand(): PartitionAttributes {
    const attributes = this.#attributes

    if (attributes === null || !this.#canChangeState(attributes)) {
      if (attributes !== null && !this.#platform.isHomeKitArmingAllowed) {
        this.#log.error(`HomeKit arming is turned off; "${this.#name}" is display-only.`)
      } else {
        this.#log.error(new ReadOnlyPartitionError(this.#name).message)
      }
      throw new this.#platform.api.hap.HapStatusError(this.#platform.api.hap.HAPStatus.INSUFFICIENT_PRIVILEGES)
    }

    return attributes
  }

  /**
   * Send an arming command without making HomeKit wait for the panel.
   *
   * Alarm.com holds the command request open until the panel acknowledges,
   * measured at 17-19 seconds for a real state change against 1.4 seconds for a
   * no-op. HAP abandons a set handler at 9 seconds, so waiting for the answer
   * reported a failure for every arm that was about to succeed. The deadline
   * therefore ends the *wait*, not the command: HomeKit is told the request was
   * accepted, the pending target keeps the Home app on the requested state, and
   * the real outcome is logged and reconciled whenever it arrives.
   *
   * A write that joins the running command, or is held behind it, waits the
   * same way, so one that fails inside the window is reported as failed.
   */
  async #sendCommand(
    action: PartitionAction,
    target: number,
    options: { nightArming: boolean, forceBypass: boolean },
  ): Promise<void> {
    if (this.#inFlight !== null && this.#inFlightAttempt?.target === target) {
      // Already being sent. A second arm can restart the exit delay. Asking for
      // it again also cancels any different request held behind it, because
      // the latest tap is what the panel should end on. Holding that request
      // had taken the tile from the running command, so the running command
      // owns the tile again, and its target is timed from when it was sent.
      // No later attempt exists to own it.
      this.#dropQueued()
      this.#commandSequence = this.#inFlightAttempt.token
      this.#targetSetAt = this.#inFlightAttempt.startedAt
      this.#log.info(`${this.#name}: ${toSecurityStateLabel(target)} is already being requested`)
      this.#throwIfFailed(await this.#awaitWithinHapWindow(this.#inFlight))
      return
    }

    if (this.#inFlight !== null && this.#queued?.target === target) {
      // Already held, from another phone or a second tap. One command goes out
      // for both. Replacing the first with the second told the first phone that
      // a disarm had failed that was about to be sent.
      this.#log.info(`${this.#name}: ${toSecurityStateLabel(target)} is already waiting to be sent`)
      this.#throwIfFailed(await this.#awaitWithinHapWindow(this.#queued.outcome))
      return
    }

    if (this.#inFlight !== null) {
      // Held rather than sent. Sending both is what let the panel finish on the
      // countermanded one; sending them in order makes the panel land on what
      // was asked for last, which is the only ordering that matches intent.
      this.#answerEarlierWrites()
      let settle: QueuedRequest['settle'] = () => undefined
      const outcome = new Promise<CommandOutcome>((resolve) => {
        settle = resolve
      })
      this.#queued = { action, target, options, outcome, settle }
      // Claiming a token here retires the running command's ownership of the
      // tile, so it cannot report "confirmed" for a state the user has since
      // changed their mind about.
      this.#commandSequence++
      this.#log.info(
        `${this.#name}: holding ${toSecurityStateLabel(target)} until the command already `
        + 'running finishes, so the panel ends where you last asked',
      )
      this.#throwIfFailed(await this.#awaitWithinHapWindow(outcome))
      return
    }

    // The token is claimed before anything is sent. Answering HomeKit at the
    // deadline frees it to accept another write while this command is still
    // running, so an outcome landing later has to be able to tell whether it is
    // still the one the user is waiting on.
    const attempt: CommandAttempt = {
      target,
      startedAt: Date.now(),
      token: ++this.#commandSequence,
    }

    // Announced here rather than when the wait gives up, so its timestamp is
    // the moment the request left. Logging it at the deadline instead put a
    // "sent" line nine seconds late, and the duration on the following line
    // then disagreed with the gap between the two.
    this.#log.info(`${this.#name}: requesting ${toSecurityStateLabel(target)}`)

    // A held command's target was set when it was tapped, but the panel only
    // starts on it now. If the clock kept the tap time, the target could be
    // given up as "did not reach" while its command was still running.
    this.#targetSetAt = attempt.startedAt

    const outcome = this.#startCommand(action, options, attempt)
    this.#inFlight = outcome
    this.#inFlightAttempt = attempt
    const settled = await this.#awaitWithinHapWindow(outcome)

    if (settled === null) {
      this.#log.debug(
        `${this.#name}: ${action} still in flight, answering HomeKit without it`,
      )
      // Both the command's rejection and the handler's are owned. The handler
      // logs, refreshes and records, any of which can throw; an unhandled
      // rejection from here has no caller left to catch it and takes the
      // process down, which for a child bridge means every accessory on it.
      void outcome
        .then((late) => this.#settle(late, attempt))
        .catch((error: unknown) => {
          this.#log.debug(`${this.#name}: failed to record a late ${action}: ${String(error)}`)
          // #settle releases in a `finally`, and may already have started the
          // held command. Releasing again would free its slot while it runs.
          if (this.#inFlight === outcome) {
            this.#releaseAndDrain()
          }
        })
      return
    }

    this.#settle(settled, attempt)
    this.#throwIfFailed(settled)
  }

  /** Fail the HomeKit write when its command is known to have failed. */
  #throwIfFailed(outcome: CommandOutcome | null): void {
    if (outcome === null || outcome.isOk) {
      return
    }
    throw new this.#platform.api.hap.HapStatusError(
      outcome.error instanceof TimeoutError
        ? this.#platform.api.hap.HAPStatus.OPERATION_TIMED_OUT
        : this.#platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    )
  }

  /**
   * Answer every write still waiting, before a newer one takes the tile.
   *
   * HAP stores a written value when its handler returns, and tells every other
   * phone. An Away handler that returned after the one for a later Disarm put
   * them all back to Away. So the earlier writes are answered now, as they
   * would be at the deadline, and the newer one, which waits, is stored last.
   */
  #answerEarlierWrites(): void {
    this.#dropQueued()
    for (const endWait of [...this.#waits]) {
      endWait()
    }
  }

  /** Forget the held request, and tell the write that asked that it was not sent. */
  #dropQueued(): void {
    const dropped = this.#queued
    this.#queued = null
    dropped?.settle({
      isOk: false,
      error: new CommandNotSentError(new Error('a newer request replaced it')),
    })
  }

  /**
   * Report an outcome, then let whatever was waiting behind it go.
   *
   * Reporting is wrapped so that a throw on the way out — the logger and the
   * refresh both call into Homebridge — cannot strand `#inFlight` and leave the
   * partition unable to send anything for the rest of the process's life.
   */
  #settle(outcome: CommandOutcome, attempt: CommandAttempt): void {
    try {
      this.#recordOutcome(outcome, attempt)
    } finally {
      this.#releaseAndDrain()
    }
  }

  /** Mark the slot free and send the newest target that was held for it. */
  #releaseAndDrain(): void {
    this.#inFlight = null
    this.#inFlightAttempt = null

    const next = this.#queued
    if (next === null) {
      return
    }
    this.#queued = null

    // #recordOutcome puts the outcome in the log either way. The write that
    // asked is told too, if HomeKit has not stopped waiting for it by then.
    void this.#sendCommand(next.action, next.target, next.options).then(
      () => next.settle({ isOk: true }),
      (error: unknown) => next.settle({ isOk: false, error }),
    )
  }

  /**
   * Start the command and give it a handler, once, here.
   *
   * Its single caller consumes the returned promise twice — once in the race
   * against the deadline, once in the late handler — so a rejection arriving
   * long after the deadline is still owned and never surfaces as an unhandled
   * rejection.
   *
   * The call is wrapped because it can throw *synchronously*, before any
   * promise exists: reading `platform.client` raises `ConfigurationError` when
   * the configuration is unusable. Left uncaught that escaped the set handler
   * as a bare error, so HomeKit reverted the tile with nothing written to the
   * log to say why.
   */
  #startCommand(
    action: PartitionAction,
    options: { nightArming: boolean, forceBypass: boolean },
    attempt: CommandAttempt,
  ): Promise<CommandOutcome> {
    try {
      return this.#platform.client
        .commandPartition(this.deviceId, action, options)
        .then(
          (): CommandOutcome => ({ isOk: true }),
          (error: unknown): CommandOutcome => ({ isOk: false, error }),
        )
    } catch (error) {
      this.#recordOutcome({ isOk: false, error }, attempt)
      throw new this.#platform.api.hap.HapStatusError(
        this.#platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      )
    }
  }

  /**
   * Wait for a command, or stop waiting before HAP cuts the handler off or
   * when a newer request takes over (see {@link #answerEarlierWrites}).
   *
   * @returns The outcome, or `null` when the wait ended first.
   */
  async #awaitWithinHapWindow(outcome: Promise<CommandOutcome>): Promise<CommandOutcome | null> {
    let timer: NodeJS.Timeout | undefined
    let endWait = (): void => undefined

    const waitOver = new Promise<null>((resolve) => {
      endWait = () => resolve(null)
      timer = setTimeout(endWait, PARTITION_COMMAND_DEADLINE_MS)
      timer.unref?.()
    })
    this.#waits.add(endWait)

    try {
      return await Promise.race([outcome, waitOver])
    } finally {
      clearTimeout(timer)
      this.#waits.delete(endWait)
    }
  }

  /** Remember that a command may have moved the panel, so the last reading may no longer be true. */
  #notePossibleChange(attempt: CommandAttempt, isAccepted: boolean): void {
    if (attempt.target !== this.#lastReportedMode) {
      this.#mayHaveChanged = true
    }
    if (isAccepted && this.#mayHaveChanged) {
      this.#accepted = {
        from: this.#accepted === null ? this.#lastReportedMode : this.#accepted.from,
        target: attempt.target,
        sentAt: attempt.startedAt,
      }
    }
    this.#applyFault()
  }

  /** Log a finished command and reconcile the pending target against it. */
  #recordOutcome(outcome: CommandOutcome, attempt: CommandAttempt): void {
    const elapsedMs = Date.now() - attempt.startedAt
    const label = toSecurityStateLabel(attempt.target)
    const failure = outcome.isOk ? null : describeCommandFailure(outcome.error, elapsedMs)

    // Before the check below, because a replaced command moves the panel too.
    if (failure === null || failure.isOutcomeUnknown) {
      this.#notePossibleChange(attempt, failure === null)
    }

    // A command the user has already replaced must not speak for the one that
    // replaced it. Tapping Away and then Disarm a few seconds later left the
    // Away command still running; when it finished it cleared the pending
    // Disarm and reported "could not reach Armed Away", so the tile the user
    // was watching snapped back with an error about a command they had
    // abandoned. Its result is still worth a debug line, and nothing more.
    if (attempt.token !== this.#commandSequence) {
      this.#log.debug(
        `${this.#name}: superseded ${label} request settled after ${toSeconds(elapsedMs)} `
        + `(${outcome.isOk ? 'accepted' : 'failed'}); a newer request owns the tile`,
      )
      // Deliberately no read here, unlike every other exit from this method.
      // A command can only be superseded by a newer target being held, and
      // that held command is sent the moment this returns, so it reads back on
      // its own. Reading now would be reading a panel that is still moving:
      // measured live, an away arm returned accepted at 18.4s and the panel
      // did not report armed until 20.0s. A reading taken in that gap can
      // match the pending target by coincidence and retire it while the real
      // command is still running.
      return
    }

    if (failure !== null) {
      this.#targetState = null
      this.#log.error(
        failure.isOutcomeUnknown
          ? `${this.#name}: no confirmation for ${label} — ${failure.detail}`
          : `${this.#name}: could not reach ${label} — ${failure.detail}`,
      )
      // HomeKit may have stored the requested target already, and the read
      // below can fail as well. Left to the read, an outage kept the tile on
      // "Arming..." for as long as it lasted. The old target goes back only when
      // the panel is known not to have moved. Otherwise a read answers "No
      // Response" until the next reading.
      const displayedState = this.#displayedState()
      if (displayedState !== undefined && !this.#isOvertaken(displayedState)) {
        this.#publishTarget(displayedState)
      }
      this.#applyFault()
      // Read back even on failure. HomeKit may already have been told the
      // request was accepted, so the panel's real state is the only thing that
      // corrects the tile before the next poll comes round. Nothing can be
      // held at this point: holding one bumps the sequence, which would have
      // sent this outcome down the superseded branch above.
      this.#platform.requestDeviceRefresh(this.deviceId)
      return
    }

    // "Accepted", not "confirmed by the panel". The response says Alarm.com
    // took the request, and measured live it says that in 1.1s for a disarm
    // the panel never carried out. The poll is what confirms; if the panel
    // ends somewhere else, the change logger reports that state instead.
    this.#log.info(`${this.#name}: ${label} (HomeKit | ${toSeconds(elapsedMs)}, accepted)`)
    // Marked without logging so the confirming poll, which reports this same
    // state, does not repeat it. Priming by reporting emitted a second, nearly
    // identical line immediately after this one.
    this.#logChange.markReported(label)
    this.#platform.recordCommand()
    this.#platform.requestDeviceRefresh(this.deviceId)
  }
}

/** A duration as someone reading a log would say it, not a millisecond count. */
function toSeconds(ms: number): string {
  return `${(ms / MS_PER_SECOND).toFixed(1).replace(/\.0$/, '')}s`
}

/** Names as a person would list them: "A", "A and B", "A, B and C". */
function formatNameList(names: readonly string[]): string {
  if (names.length <= 1) {
    return names[0] ?? ''
  }

  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** The names of the open contacts the panel may, or may not, arm over. */
function namesOf(contacts: readonly OpenContact[], mayArmOver: boolean): string[] {
  return contacts
    .filter((contact) => (contact.isBypassed || contact.isDisputed) === mayArmOver)
    .map((contact) => contact.name)
}

/**
 * Say what a failed command means for the panel, in terms the user can act on.
 *
 * A lost reply (timeout, dropped connection, shutdown) leaves the outcome
 * unknown, and an unreadable reply to a request Alarm.com accepted means it
 * was very likely carried out; neither is "could not reach". The refusal the
 * plugin can see coming, an open contact with bypass off, is answered before
 * the request is sent, so what reaches here is otherwise unexplained.
 */
function describeCommandFailure(error: unknown, elapsedMs: number): CommandFailure {
  const checkTheApp = 'Check the Alarm.com app before retrying.'
  if (error instanceof CommandNotSentError) {
    return { isOutcomeUnknown: false, detail: `it was not sent (${rootCause(error)}).` }
  }
  if (error instanceof TimeoutError) {
    return {
      isOutcomeUnknown: true,
      detail: `Alarm.com did not reply within ${toSeconds(elapsedMs)}. The panel may still be acting on the request. ${checkTheApp}`,
    }
  }
  if (error instanceof ApiParseError) {
    return {
      isOutcomeUnknown: true,
      detail: `Alarm.com's reply could not be read, so whether the panel acted is unknown. ${checkTheApp}`,
    }
  }
  if (error instanceof NetworkError) {
    return {
      isOutcomeUnknown: true,
      detail: `the connection failed (${rootCause(error)}) after the request was sent. ${checkTheApp}`,
    }
  }
  if (error instanceof OperationAbortedError) {
    return {
      isOutcomeUnknown: true,
      detail: 'Homebridge stopped while the request was out. The panel may still act on it.',
    }
  }
  // Usually an ended session, but where it pointed is not known, so it is not
  // proof the panel did nothing. Not repeated for the same reason.
  if (error instanceof SessionRedirectedError) {
    return {
      isOutcomeUnknown: true,
      detail: `Alarm.com redirected the request, so whether the panel acted is unknown. ${checkTheApp}`,
    }
  }
  // A gateway that gives up can do so while Alarm.com holds the request open
  // for the panel, so the panel may still act. A 500 is the endpoint refusing.
  if (error instanceof ApiResponseError && (error.status === 502 || error.status === 504)) {
    return {
      isOutcomeUnknown: true,
      detail: `Alarm.com's gateway gave up (HTTP ${error.status}) while the panel may still have been acting. ${checkTheApp}`,
    }
  }
  return { isOutcomeUnknown: false, detail: sanitizeError(error) }
}

/**
 * Whether an arm to this mode will actually bypass anything left open.
 *
 * Both the user's setting and the panel's advertisement have to agree, and the
 * single source of that answer lives here. It was previously decided twice —
 * once to gate the fail-fast refusal, once to build the command — and the two
 * copies did not ask the same question, so a panel that does not advertise
 * `BYPASS_SENSORS` skipped the refusal *and* sent no bypass flag.
 */
function willBypassOpenSensors(
  attributes: PartitionAttributes,
  target: number,
  isBypassAllowed: boolean,
): boolean {
  return isBypassAllowed
    && acceptsArmingModifier(attributes, armingModeFor(target), ArmingModifier.BYPASS_SENSORS)
}

/**
 * Choose the modifiers to send with an arming command.
 *
 * Force-bypass is asked about for the mode actually being requested. Reading
 * the flag off `ArmedStay` for every mode meant a panel offering it only under
 * `ArmedAway` never received it, and away arming failed with open sensors that
 * the Alarm.com app would have bypassed.
 *
 * The capability checked is BYPASS_SENSORS, which is what panels actually
 * advertise. FORCE_ARM was checked before and no observed panel offers it, so
 * the flag never went out and arming over an open zone hung until the request
 * timed out. `hasOpenBypassableSensors` is deliberately not consulted either:
 * it read false on a live panel that had an open bypassable contact and did
 * bypass it when asked, so gating on it suppressed the flag just as reliably.
 *
 * Sending the flag with nothing open is a no-op, which is why the decision is
 * the user's standing preference rather than a guess at the current state.
 */
function buildCommandOptions(
  attributes: PartitionAttributes,
  target: number,
  isBypassAllowed: boolean,
): { nightArming: boolean, forceBypass: boolean } {
  return {
    nightArming: target === HomeKitSecurityTarget.NIGHT_ARM,
    forceBypass: willBypassOpenSensors(attributes, target, isBypassAllowed),
  }
}
