"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared "log only when it changed" policy for accessories, and
 * the source each change line names.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_DELIVERY_MS = exports.SOURCE_PLUGIN_POLL = exports.SOURCE_ALARM_COM = void 0;
exports.measureDelivery = measureDelivery;
exports.createChangeLogger = createChangeLogger;
const settings_1 = require("../settings");
/** A change Alarm.com pushed over the WebSocket, or that a read made soon after one found. */
exports.SOURCE_ALARM_COM = 'Alarm.com';
/** A change found by a read with no push event before it. */
exports.SOURCE_PLUGIN_POLL = 'Plugin poll';
/**
 * The longest delivery time worth showing.
 *
 * Past this the event's clock, not the network, is the likely explanation,
 * and a number that large would mislead more than it helps.
 */
exports.MAX_DELIVERY_MS = 60 * settings_1.MS_PER_SECOND;
/**
 * How long a pushed event took to arrive, from Alarm.com's own timestamp.
 *
 * `null` when the timestamp is missing or unreadable, or when the result is
 * negative or over {@link MAX_DELIVERY_MS}: both mean the two clocks disagree,
 * not that delivery took that long.
 */
function measureDelivery(eventDateUtc, receivedAt) {
    if (typeof eventDateUtc !== 'string') {
        return null;
    }
    const sentAt = Date.parse(eventDateUtc);
    if (Number.isNaN(sentAt)) {
        return null;
    }
    const deliveryMs = receivedAt - sentAt;
    return deliveryMs >= 0 && deliveryMs <= exports.MAX_DELIVERY_MS ? Math.round(deliveryMs) : null;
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
function createChangeLogger(log) {
    let lastLabel = null;
    let lastPush = null;
    /** The push that can still account for a change: one inside the window. */
    const activePush = () => lastPush !== null && Date.now() - lastPush.at <= settings_1.PUSH_CONFIRM_WINDOW_MS ? lastPush : null;
    const sourceOf = (push) => {
        if (push === null) {
            return exports.SOURCE_PLUGIN_POLL;
        }
        return push.deliveryMs === null
            ? exports.SOURCE_ALARM_COM
            : `${exports.SOURCE_ALARM_COM} | Delivery: ${push.deliveryMs}ms`;
    };
    return {
        report(name, label) {
            const isChange = lastLabel !== null && lastLabel !== label;
            lastLabel = label;
            if (isChange) {
                const push = activePush();
                log.info(`${name}: ${label} (${sourceOf(push)})`);
                // A push accounts for as many changes as its event describes.
                lastPush = push !== null && push.changesLeft > 1
                    ? { at: push.at, deliveryMs: null, changesLeft: push.changesLeft - 1 }
                    : null;
            }
            else if (log.isDebugEnabled) {
                log.debug(`${name}: ${label} (${sourceOf(activePush())})`);
            }
        },
        markReported(label) {
            lastLabel = label;
        },
        notePush(deliveryMs, changeCount = 1) {
            lastPush = { at: Date.now(), deliveryMs, changesLeft: changeCount };
        },
    };
}
//# sourceMappingURL=change-log.js.map