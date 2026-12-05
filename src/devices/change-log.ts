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
   * An event can describe more than one change: an open-and-closed event says
   * the door opened and shut again. Each change it describes is labelled as
   * Alarm.com's, but only the first carries the delivery time. The rest are
   * shown when a read confirms them, not when the event arrived.
   *
   * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
   * @param changeCount How many changes the event describes.
   */
  notePush: (deliveryMs: number | null, changeCount?: number) => void
}

/** A push event that can still account for changes. */
interface PendingPush {
  at: number
  /** Shown on the first change only. */
  deliveryMs: number | null
  /** How many more changes it accounts for. */
  changesLeft: number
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

  /** The push that can still account for a change: one inside the window. */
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

      if (isChange) {
        const push = activePush()
        log.info(`${name}: ${label} (${sourceOf(push)})`)
        // A push accounts for as many changes as its event describes.
        lastPush = push !== null && push.changesLeft > 1
          ? { at: push.at, deliveryMs: null, changesLeft: push.changesLeft - 1 }
          : null
      } else if (log.isDebugEnabled) {
        log.debug(`${name}: ${label} (${sourceOf(activePush())})`)
      }
    },

    markReported(label) {
      lastLabel = label
    },

    notePush(deliveryMs, changeCount = 1) {
      lastPush = { at: Date.now(), deliveryMs, changesLeft: changeCount }
    },
  }
}
