/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Security panel accessory.
 */
import type { PlatformAccessory } from 'homebridge';
import { type PartitionAttributes, type Resource } from '../types/alarm';
import type { Logger } from '../utils/logger';
import type { MyAlarmComPlatform } from '../platform';
/** What the platform stores on a partition accessory between restarts. */
export interface PartitionAccessoryContext {
    deviceId: string;
    kind: 'partition';
    displayName: string;
}
/** A HomeKit security system backed by one Alarm.com partition. */
export declare class PartitionAccessory {
    #private;
    constructor(platform: MyAlarmComPlatform, accessory: PlatformAccessory, log: Logger);
    get deviceId(): string;
    /**
     * Whether Alarm.com reports this partition in alarm.
     *
     * False until the first reading. Only a literal `true` counts, which is the
     * same rule the HomeKit tile uses.
     */
    get hasActiveAlarm(): boolean;
    /**
     * Note that Alarm.com pushed an event for this partition, so the change line
     * that the read after it produces names it as the source.
     *
     * @param deliveryMs How long the event took to arrive, or `null` to leave it out.
     */
    notePush(deliveryMs: number | null): void;
    /**
     * Republish the name when Alarm.com reports a different one.
     *
     * The constructor sets it once, and the constructor does not re-run for an
     * existing handler — so a device renamed at the panel kept its old HomeKit
     * name until Homebridge restarted, even though the platform was already
     * writing the new one into the accessory context.
     */
    updateName(displayName: string): void;
    /** The panel's name, for messages about it. */
    get name(): string;
    /** Push fresh partition attributes into HomeKit. */
    update(resource: Resource<PartitionAttributes>): void;
    /**
     * Mark the last reading as too old to show, or current again.
     *
     * While stale, HomeKit reads answer "No Response" and StatusFault is raised.
     * An old reading is no more trustworthy than none: a panel shown as disarmed
     * from an hour ago is the false-safety signal {@link #requireDisplayedState}
     * exists to prevent. The platform decides when the reading is too old.
     */
    setStale(isStale: boolean): void;
}
//# sourceMappingURL=partition.d.ts.map