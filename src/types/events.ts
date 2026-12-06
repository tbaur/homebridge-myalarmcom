/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Alarm.com push event frames, and the narrow subset this plugin decodes.
 */

import type { SensorServiceKind } from './alarm'

/** A single frame from the Alarm.com event stream. */
export interface AlarmComEvent {
  EventDateUtc: string
  /** Panel identifier. Device resource IDs are `${UnitId}-${DeviceId}`. */
  UnitId: number
  DeviceId: number
  EventType: number
  EventValue: number
  CorrelatedId: number | null
  /** Query-string-encoded extras. May contain account detail; never logged raw. */
  QstringForExtraData: string | null
  /**
   * Unreliable. Observed as `-1` on live frames that plainly concerned a
   * contact sensor, so it must not be used to decide what a device is. Resolve
   * the type from discovery instead.
   */
  DeviceType: number
}

/**
 * Event type indicating a user signed in to Alarm.com.
 *
 * Carries no device state and fires on this plugin's own logins, so it is
 * filtered out rather than triggering a pointless refresh.
 */
export const EVENT_TYPE_USER_LOGGED_IN = 55

/**
 * The only event types this plugin interprets.
 *
 * Alarm.com's enumeration runs to several hundred values and is undocumented.
 * `CLOSED` and `OPENED_AND_CLOSED` were observed on live hardware; `OPENED` is
 * inferred from its pairing with them. Everything else is deliberately left
 * alone; see {@link readSensorEventHint} and docs/PROTOCOL.md.
 */
export enum ContactEventType {
  CLOSED = 0,
  OPENED = 15,
  /** A single frame meaning the sensor opened *and* closed again. */
  OPENED_AND_CLOSED = 100,
}

/**
 * Event types a sensor sends when it is bypassed or the bypass is cleared.
 *
 * Verified live: two open windows each sent a `13` as an arm-stay bypassed
 * them and a `35` on the disarm, and neither changed its own `state` or
 * `openClosedStatus`. See docs/PROTOCOL.md.
 */
export enum SensorBypassEventType {
  BYPASSED = 13,
  BYPASS_CLEARED = 35,
}

/** Whether an event only reports a bypass, which changes no device's state. */
export function isBypassEvent(event: AlarmComEvent): boolean {
  return event.EventType === SensorBypassEventType.BYPASSED
    || event.EventType === SensorBypassEventType.BYPASS_CLEARED
}

/** An immediate state change inferred from an event, ahead of the re-read. */
export interface ImmediateStateHint {
  /** State to publish right now. */
  isTriggered: boolean
  /**
   * Whether the event already implies a return to rest.
   *
   * True for an open-and-close, where publishing "open" is correct only as a
   * momentary pulse. The confirming re-read normally clears it; this flag is
   * what guarantees the pulse ends even when that read fails.
   */
  isTransient: boolean
}

/**
 * Decode an event into an immediate state change, when it is safe to do so.
 *
 * Re-reading the device after an event is the plugin's normal path and is
 * strictly more trustworthy, but it costs one to two seconds. A door opened
 * and shut inside that window reports `Closed` by the time the read lands, so
 * HomeKit never sees it open and automations on "door opens" never fire.
 *
 * Decoding these three contact events closes that hole without giving up the
 * safety argument: the re-reads still run, and if Alarm.com still disagrees
 * after `PUSH_CONFIRM_WINDOW_MS` its reading wins, so a wrong guess
 * cannot persist. Anything not listed
 * returns `undefined` and takes the re-read-only path unchanged.
 *
 * `kind` is the device's type as established at discovery, deliberately not
 * `event.DeviceType`. Live frames were observed carrying `DeviceType: -1` on a
 * real panel, so trusting the frame silently disabled this decoding for the
 * cases it exists to serve. What the API said the device is does not change
 * between frames; what the frame claims does.
 */
export function readSensorEventHint(
  event: AlarmComEvent,
  kind: SensorServiceKind | undefined,
): ImmediateStateHint | undefined {
  // Scoped to contact sensors. The same numeric codes are not known to carry
  // the same meaning on other device types, and guessing is what this avoids.
  if (kind !== 'contact') {
    return undefined
  }

  const hint = hintForContactEvent(event.EventType)
  // A frame whose own open/closed word contradicts its type is not decoded.
  // The type mapping is partly inferred, and a push event now stands against
  // disagreeing reads for a while, so it must not rest on a contradiction.
  const settled = hint && (hint.isTransient ? false : hint.isTriggered)
  const word = readOpenClosedWord(event.QstringForExtraData)
  if (hint && word !== undefined && word !== settled) {
    return undefined
  }
  return hint
}

function hintForContactEvent(eventType: number): ImmediateStateHint | undefined {
  switch (eventType) {
    case ContactEventType.OPENED:
      return { isTriggered: true, isTransient: false }
    case ContactEventType.CLOSED:
      return { isTriggered: false, isTransient: false }
    case ContactEventType.OPENED_AND_CLOSED:
      return { isTriggered: true, isTransient: true }
    default:
      return undefined
  }
}

/**
 * The frame's own `openClosedStatusWord`, as tripped (true) or at rest (false).
 *
 * Undefined when the frame does not carry one, or carries a word this plugin
 * does not know. The extras may hold account detail, so only this key is read.
 */
function readOpenClosedWord(extras: string | null): boolean | undefined {
  if (typeof extras !== 'string') {
    return undefined
  }
  const word = new URLSearchParams(extras).get('openClosedStatusWord')
  if (word === 'open') {
    return true
  }
  if (word === 'closed') {
    return false
  }
  return undefined
}
