/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared "log only when it changed" policy for accessories, and
 * the source each change line names.
 */

import { MS_PER_SECOND, PUSH_CONFIRM_WINDOW_MS } from '../settings'
import type { Logger } from '../utils/logger'

/** A change that a push event from Alarm.com accounts for. */
export const SOURCE_ALARM_COM = 'Alarm.com'
/** A change found by a read that no push event accounts for. */
export const SOURCE_PLUGIN_POLL = 'Plugin poll'

/**
 * The longest delivery time worth showing.
 *
 * Past this the event's clock, not the network, is the likely explanation,
 * and a number that large would mislead more than it helps.
 */
export const MAX_DELIVERY_MS = 60 * MS_PER_SECOND

/** Reports readings that differ from the last one, and accepts silent updates. */
export interface ChangeLogger {
  /**
   * Log this reading, at info if it differs from the previous one.
   *
   * @param label The words for the reading, as the log shows them.
   * @param state What the tile shows for the reading, which is what the states
   *   a push names are matched against. Defaults to the label. A sensor's
   *   label is Alarm.com's wording, which can differ for the same tile state.
   */
  report: (name: string, label: string, state?: string) => void
  /**
   * Record a reading as already reported, without logging it.
   *
   * For when a state change has been announced by other means and the confirming
   * poll would otherwise repeat it. Calling {@link report} to prime the state
   * emitted the very line it was trying to suppress, so a command that succeeded
   * logged its outcome twice. The label also stands for the tile state, as it
   * does in {@link report} by default.
   */
  markReported: (label: string) => void
  /**
   * Note that Alarm.com pushed an event for this device.
   *
   * Changes reported after it are labelled as Alarm.com's rather than the
   * poll's, for as long as the event can account for them and for at most
   * {@link PUSH_CONFIRM_WINDOW_MS}. The first change line that the event
   * accounts for carries its delivery time, and no later line does.
   *
   * When the event names the states it describes, it accounts for readings of
   * those states, in order. An open-and-closed event names `Open` then
   * `Closed`. A state that is already showing counts as seen, so a push for a
   * door that is already open has nothing left to label. A change to a state
   * that the event did not name was not pushed, and the event accounts for
   * nothing after it. An event that names its states says where the device is
   * now, so it replaces any earlier event.
   *
   * When the event does not name its states, it accounts for the first change
   * only. The stream says only that the device changed, and the reads that
   * follow are what find the new state. Such an event leaves an earlier
   * event's states in place, so a change to one of them is still credited to
   * the earlier event.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   * @param states The tile states the event describes, in order. Leave it out
   *   when the event does not say.
   */
  notePush: (deliveryMs: number | null, states?: readonly string[]) => void
}

/** A push event that can still account for changes. */
interface PendingPush {
  at: number
  /** Shown on the first change line that the event accounts for, and no other. */
  deliveryMs: number | null
}

/** A push event that names the states it describes. */
interface NamedPush extends PendingPush {
  /** The states that no reading has shown yet, in order. */
  statesLeft: readonly string[]
}

/**
 * How long a pushed event took to arrive, from Alarm.com's own timestamp.
 *
 * `null` when the timestamp is missing or unreadable, or when the result is
 * negative or over {@link MAX_DELIVERY_MS}: both mean the two clocks disagree,
 * not that delivery took that long.
 */
export function measureDelivery(eventDateUtc: unknown, receivedAt: number): number | null {
  if (typeof eventDateUtc !== 'string') {
    return null
  }
  const sentAt = Date.parse(eventDateUtc)
  if (Number.isNaN(sentAt)) {
    return null
  }
  const deliveryMs = receivedAt - sentAt
  return deliveryMs >= 0 && deliveryMs <= MAX_DELIVERY_MS ? Math.round(deliveryMs) : null
}

/**
 * Build a logger that reports a reading at info only when it differs from the
 * last one.
 *
 * Polling re-reads every device on every cycle, so logging each reading at info
 * would be thousands of identical lines a day. The first reading is debug too:
 * at startup every device reports for the first time, and that is not news.
 *
 * Each line names where the change came from:
 * `Zone One: Open (Alarm.com | Delivery: 820ms)` or `Zone One: Open (Plugin poll)`.
 *
 * Shared because partition and sensor implement the same policy, and a change to
 * it should not have to be made twice.
 */
export function createChangeLogger(log: Logger): ChangeLogger {
  let lastLabel: string | null = null
  let lastState: string | null = null
  /** The latest event that named its states, while it has some left. */
  let namedPush: NamedPush | null = null
  /** The latest event that did not name its states, until a change. */
  let unnamedPush: PendingPush | null = null

  /** A push that can still account for a reading: one inside the window. */
  const live = <T extends PendingPush>(push: T | null): T | null =>
    push !== null && Date.now() - push.at <= PUSH_CONFIRM_WINDOW_MS ? push : null

  /**
   * The push that a reading is credited to, or `null` for the poll. Uses up
   * what the reading accounts for.
   */
  const credit = (state: string, isChange: boolean, isNewState: boolean): PendingPush | null => {
    const named = live(namedPush)
    const unnamed = live(unnamedPush)
    let source: PendingPush | null = null
    namedPush = null
    if (named !== null) {
      const index = named.statesLeft.indexOf(state)
      if (index !== -1) {
        // This state has been seen, and so has any state the event named before it.
        source = named
        const statesLeft = named.statesLeft.slice(index + 1)
        if (statesLeft.length > 0) {
          namedPush = { at: named.at, deliveryMs: isChange ? null : named.deliveryMs, statesLeft }
        }
      } else if (!isNewState) {
        // The tile did not change, so this reading says nothing about the
        // event. A read that the API has not caught up on is one of these.
        namedPush = named
      }
    }
    // It accounts for the first change, whichever event the change is credited to.
    unnamedPush = isChange ? null : unnamed
    return source ?? unnamed
  }

  const sourceOf = (push: PendingPush | null): string => {
    if (push === null) {
      return SOURCE_PLUGIN_POLL
    }
    return push.deliveryMs === null
      ? SOURCE_ALARM_COM
      : `${SOURCE_ALARM_COM} | Delivery: ${push.deliveryMs}ms`
  }

  return {
    report(name, label, state = label) {
      const isChange = lastLabel !== null && lastLabel !== label
      const isNewState = lastState !== null && lastState !== state
      lastLabel = label
      lastState = state
      const source = credit(state, isChange, isNewState)

      if (isChange) {
        log.info(`${name}: ${label} (${sourceOf(source)})`)
      } else if (log.isDebugEnabled) {
        log.debug(`${name}: ${label} (${sourceOf(source)})`)
      }
    },

    markReported(label) {
      lastLabel = label
      lastState = label
    },

    notePush(deliveryMs, states) {
      const at = Date.now()
      if (states === undefined) {
        unnamedPush = { at, deliveryMs }
        return
      }
      namedPush = states.length > 0 ? { at, deliveryMs, statesLeft: states } : null
      unnamedPush = null
    },
  }
}
