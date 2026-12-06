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
  /** Log this reading, at info if it differs from the previous one. */
  report: (name: string, label: string) => void
  /**
   * Record a reading as already reported, without logging it.
   *
   * For when a state change has been announced by other means and the confirming
   * poll would otherwise repeat it. Calling {@link report} to prime the state
   * emitted the very line it was trying to suppress, so a command that succeeded
   * logged its outcome twice.
   */
  markReported: (label: string) => void
  /**
   * Note that Alarm.com pushed an event for this device.
   *
   * Changes reported after it are labelled as Alarm.com's rather than the
   * poll's, for as long as the event can account for them and for at most
   * {@link PUSH_CONFIRM_WINDOW_MS}. Only the first state that the event
   * accounts for carries the delivery time. Any later ones are shown after
   * the event arrived, not when it arrived.
   *
   * When the event names the states it describes, it accounts for readings of
   * those states, in order. An open-and-closed event names `Open` then
   * `Closed`. A state that is already showing counts as seen, so a push for a
   * door that is already open has nothing left to label. A change to a state
   * that the event did not name was not pushed, and the event accounts for
   * nothing after it.
   *
   * When the event does not name its states, it accounts for the first change
   * only. The stream says only that the device changed, and the reads that
   * follow are what find the new state.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   * @param states The labels of the states the event describes, in order.
   *   Leave it out when the event does not say.
   */
  notePush: (deliveryMs: number | null, states?: readonly string[]) => void
}

/** A push event that can still account for changes. */
interface PendingPush {
  at: number
  /** Shown on the first state that the event accounts for, and no other. */
  deliveryMs: number | null
  /**
   * The states the event describes that no reading has shown yet, in order,
   * or `null` when the event does not name them.
   */
  statesLeft: readonly string[] | null
}

/** What one reading does to the push before it. */
interface Settled {
  /** The push that the reading is credited to, or `null` for the poll. */
  source: PendingPush | null
  /** The push after the reading, or `null` once it accounts for nothing more. */
  next: PendingPush | null
}

/** Credit one reading to the push before it, if the push accounts for it. */
function settle(push: PendingPush | null, label: string, isChange: boolean): Settled {
  if (push === null) {
    return { source: null, next: null }
  }
  if (push.statesLeft === null) {
    return { source: push, next: isChange ? null : push }
  }
  const index = push.statesLeft.indexOf(label)
  if (index === -1) {
    return { source: null, next: isChange ? null : push }
  }
  // This state has been seen, and so has any state the event named before it.
  const statesLeft = push.statesLeft.slice(index + 1)
  return {
    source: push,
    next: statesLeft.length > 0 ? { at: push.at, deliveryMs: null, statesLeft } : null,
  }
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
  let lastPush: PendingPush | null = null

  /** The push that can still account for a reading: one inside the window. */
  const activePush = (): PendingPush | null =>
    lastPush !== null && Date.now() - lastPush.at <= PUSH_CONFIRM_WINDOW_MS ? lastPush : null

  const sourceOf = (push: PendingPush | null): string => {
    if (push === null) {
      return SOURCE_PLUGIN_POLL
    }
    return push.deliveryMs === null
      ? SOURCE_ALARM_COM
      : `${SOURCE_ALARM_COM} | Delivery: ${push.deliveryMs}ms`
  }

  return {
    report(name, label) {
      const isChange = lastLabel !== null && lastLabel !== label
      lastLabel = label
      const { source, next } = settle(activePush(), label, isChange)
      lastPush = next

      if (isChange) {
        log.info(`${name}: ${label} (${sourceOf(source)})`)
      } else if (log.isDebugEnabled) {
        log.debug(`${name}: ${label} (${sourceOf(source)})`)
      }
    },

    markReported(label) {
      lastLabel = label
    },

    notePush(deliveryMs, states) {
      lastPush = { at: Date.now(), deliveryMs, statesLeft: states ?? null }
    },
  }
}
