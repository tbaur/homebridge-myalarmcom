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
import type { PlatformAccessory } from 'homebridge';
import type { Resource, SensorAttributes, SensorServiceKind } from '../types/alarm';
import type { ImmediateStateHint } from '../types/events';
import type { Logger } from '../utils/logger';
import type { MyAlarmComPlatform } from '../platform';
/** What the platform stores on a sensor accessory between restarts. */
export interface SensorAccessoryContext {
    deviceId: string;
    kind: SensorServiceKind;
    displayName: string;
}
/** A HomeKit accessory backed by one Alarm.com sensor. */
export declare class SensorAccessory {
    #private;
    constructor(platform: MyAlarmComPlatform, accessory: PlatformAccessory, kind: SensorServiceKind, log: Logger);
    get deviceId(): string;
    /** The device type established at discovery, which push frames misreport. */
    get kind(): SensorServiceKind;
    /** The name Alarm.com last reported, for messages about this sensor. */
    get name(): string;
    /**
     * Whether this is a contact standing open, which stops a panel arming.
     *
     * Only contacts. An active motion sensor does not prevent arming, and neither
     * does a smoke detector, so counting them would refuse arms that would have
     * worked. Unknown until the first reading, and unknown means no. A stale
     * reading is unknown too: refusing an arm because a door was open hours ago
     * names a fault that may not exist, so the panel is left to decide.
     */
    get isOpenContact(): boolean;
    /**
     * Whether Alarm.com's latest read flags this sensor as bypassed.
     *
     * Not yet checked on live hardware: a panel that bypassed two open windows
     * changed neither their `state` nor their `openClosedStatus`, and whether
     * this flag moved was not recorded. So it is used only to let an arm through
     * that would otherwise be refused, never to leave a contact out of a warning.
     */
    get isBypassed(): boolean;
    /**
     * Whether the latest read's `state` and `openClosedStatus` disagree.
     *
     * The tile shows the tripped one. The arming check does not refuse over it,
     * for the same reason it does not refuse over a stale reading: the door may
     * well be shut, and the panel knows.
     */
    get isReadingDisputed(): boolean;
    /** Whether a push event's state is still waiting for a read that agrees with it. */
    get hasUnconfirmedPush(): boolean;
    /**
     * Whether this contact shows a pushed close while Alarm.com's latest read says
     * it is open. The arming check treats it as open but disputed, so an arm is
     * warned about rather than bypassing a door nobody has confirmed shut.
     */
    get isHeldOpen(): boolean;
    /**
     * Stop waiting for a read that agrees with the last push event, so the next
     * read decides. Called when a later frame for this sensor could not be
     * decoded, other than a bypass frame: the state may have changed again, and
     * holding the old event would hide it.
     */
    dropPushedState(): void;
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
    notePush(deliveryMs: number | null, hint?: ImmediateStateHint): void;
    /**
     * Latest reading, or null before the first one and while the latest reading
     * cannot be interpreted.
     *
     * The smoke PagerDuty signal follows this value, which is also what HomeKit
     * is showing. A missing reading is not a clear.
     */
    get isTriggered(): boolean | null;
    /** Whether HomeKit is told this sensor's latest reading cannot be interpreted. */
    get isUnreadable(): boolean;
    /**
     * Republish the name when Alarm.com reports a different one.
     *
     * The constructor sets it once and does not re-run for an existing handler, so
     * a sensor renamed at the panel kept its old HomeKit name until Homebridge
     * restarted. Tracking it here also keeps the push and poll log lines using the
     * same name — they previously read from different sources and could disagree.
     */
    updateName(displayName: string): void;
    /** Release any timer this accessory owns, so shutdown is clean. */
    dispose(): void;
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
    applyImmediateState(isTriggered: boolean, isTransient?: boolean): void;
    /**
     * Push a fresh Alarm.com reading into HomeKit.
     *
     * A reading that cannot be used (a type this plugin does not handle, a
     * different type than was published, or a state it cannot interpret) leaves
     * the previous value in place rather than substituting a default. Reads
     * answer "No Response" with a fault until a usable reading arrives, so a
     * sensor never quietly reports "all clear".
     */
    update(resource: Resource<SensorAttributes>): void;
    /**
     * Mark the last reading as too old to show, or current again.
     *
     * While stale, HomeKit reads answer "No Response" and StatusFault is raised,
     * because "closed" or "no smoke" from an hour ago is not a safe answer. The
     * platform decides when the reading is too old.
     */
    setStale(isStale: boolean): void;
}
//# sourceMappingURL=sensor.d.ts.map