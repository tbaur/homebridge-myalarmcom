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

/** A change Alarm.com pushed over the WebSocket, or that a read made soon after one found. */
export const SOURCE_ALARM_COM = 'Alarm.com'
/** A change found by a read with no push event before it. */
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
   * The first change reported within {@link PUSH_CONFIRM_WINDOW_MS} of it is
   * labelled as Alarm.com's rather than the poll's. The stream only says that
   * a device changed, and the reads that follow are what find the new state,
   * so the first change they find speaks for the event. Later changes were not
   * pushed, and showing the event's delivery time on them would mislead.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   */
  notePush: (deliveryMs: number | null) => void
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
  let lastPush: { at: number, deliveryMs: number | null } | null = null

  const source = (): string => {
    if (lastPush === null || Date.now() - lastPush.at > PUSH_CONFIRM_WINDOW_MS) {
      return SOURCE_PLUGIN_POLL
    }
    return lastPush.deliveryMs === null
      ? SOURCE_ALARM_COM
      : `${SOURCE_ALARM_COM} | Delivery: ${lastPush.deliveryMs}ms`
  }

  return {
    report(name, label) {
      const isChange = lastLabel !== null && lastLabel !== label
      lastLabel = label

      if (isChange) {
        log.info(`${name}: ${label} (${source()})`)
        // One push accounts for one change.
        lastPush = null
      } else if (log.isDebugEnabled) {
        log.debug(`${name}: ${label} (${source()})`)
      }
    },

    markReported(label) {
      lastLabel = label
    },

    notePush(deliveryMs) {
      lastPush = { at: Date.now(), deliveryMs }
    },
  }
}
