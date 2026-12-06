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
/** A change that a push event from Alarm.com accounts for. */
exports.SOURCE_ALARM_COM = 'Alarm.com';
/** A change found by a read that no push event accounts for. */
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
    let lastState = null;
    /** The latest event that named its states, while it has some left. */
    let namedPush = null;
    /** The latest event that did not name its states, until a change. */
    let unnamedPush = null;
    /** A push that can still account for a reading: one inside the window. */
    const live = (push) => push !== null && Date.now() - push.at <= settings_1.PUSH_CONFIRM_WINDOW_MS ? push : null;
    /**
     * The push that a reading is credited to, or `null` for the poll. Uses up
     * what the reading accounts for.
     */
    const credit = (state, isChange, isNewState) => {
        const named = live(namedPush);
        const unnamed = live(unnamedPush);
        let source = null;
        namedPush = null;
        if (named !== null) {
            const index = named.statesLeft.indexOf(state);
            if (index !== -1) {
                // This state has been seen, and so has any state the event named before it.
                source = named;
                const statesLeft = named.statesLeft.slice(index + 1);
                if (statesLeft.length > 0) {
                    namedPush = { at: named.at, deliveryMs: isChange ? null : named.deliveryMs, statesLeft };
                }
            }
            else if (!isNewState) {
                // The tile did not change, so this reading says nothing about the
                // event. A read that the API has not caught up on is one of these.
                namedPush = named;
            }
        }
        // It accounts for the first change, whichever event the change is credited to.
        unnamedPush = isChange ? null : unnamed;
        return source ?? unnamed;
    };
    const sourceOf = (push) => {
        if (push === null) {
            return exports.SOURCE_PLUGIN_POLL;
        }
        return push.deliveryMs === null
            ? exports.SOURCE_ALARM_COM
            : `${exports.SOURCE_ALARM_COM} | Delivery: ${push.deliveryMs}ms`;
    };
    return {
        report(name, label, state = label) {
            const isChange = lastLabel !== null && lastLabel !== label;
            const isNewState = lastState !== null && lastState !== state;
            lastLabel = label;
            lastState = state;
            const source = credit(state, isChange, isNewState);
            if (isChange) {
                log.info(`${name}: ${label} (${sourceOf(source)})`);
            }
            else if (log.isDebugEnabled) {
                log.debug(`${name}: ${label} (${sourceOf(source)})`);
            }
        },
        markReported(label) {
            lastLabel = label;
            lastState = label;
        },
        notePush(deliveryMs, states) {
            const at = Date.now();
            if (states === undefined) {
                unnamedPush = { at, deliveryMs };
                return;
            }
            namedPush = states.length > 0 ? { at, deliveryMs, statesLeft: states } : null;
            unnamedPush = null;
        },
    };
}
//# sourceMappingURL=change-log.js.map