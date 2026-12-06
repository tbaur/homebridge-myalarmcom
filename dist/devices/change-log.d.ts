/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Shared "log only when it changed" policy for accessories, and
 * the source each change line names.
 */
import type { Logger } from '../utils/logger';
/** A change that a push event from Alarm.com accounts for. */
export declare const SOURCE_ALARM_COM = "Alarm.com";
/** A change found by a read that no push event accounts for. */
export declare const SOURCE_PLUGIN_POLL = "Plugin poll";
/**
 * The longest delivery time worth showing.
 *
 * Past this the event's clock, not the network, is the likely explanation,
 * and a number that large would mislead more than it helps.
 */
export declare const MAX_DELIVERY_MS: number;
/** Reports readings that change the tile, and accepts silent updates. */
export interface ChangeLogger {
    /**
     * Log this reading, at info if the tile state differs from the previous one.
     *
     * @param label The words for the reading, as the log shows them.
     * @param state What the tile shows for the reading. A change is a change to
     *   this, and the states a push names are matched against it. Defaults to
     *   the label. A sensor's label is Alarm.com's wording, which can change
     *   while the tile stays the same.
     */
    report: (name: string, label: string, state?: string) => void;
    /**
     * Record a reading as already reported, without logging it.
     *
     * For when a state change has been announced by other means and the confirming
     * poll would otherwise repeat it. Calling {@link report} to prime the state
     * emitted the very line it was trying to suppress, so a command that succeeded
     * logged its outcome twice. The label also stands for the tile state, as it
     * does in {@link report} by default.
     */
    markReported: (label: string) => void;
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
     * the earlier event. That change is still the first change, so the later
     * event accounts for nothing after it, and its delivery time is not shown.
     *
     * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
     * @param states The tile states the event describes, in order. Leave it out
     *   when the event does not say.
     */
    notePush: (deliveryMs: number | null, states?: readonly string[]) => void;
}
/**
 * How long a pushed event took to arrive, from Alarm.com's own timestamp.
 *
 * `null` when the timestamp is missing or unreadable, or when the result is
 * negative or over {@link MAX_DELIVERY_MS}: both mean the two clocks disagree,
 * not that delivery took that long.
 */
export declare function measureDelivery(eventDateUtc: unknown, receivedAt: number): number | null;
/**
 * Build a logger that reports a reading at info only when the tile state
 * differs from the last one.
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
export declare function createChangeLogger(log: Logger): ChangeLogger;
//# sourceMappingURL=change-log.d.ts.map