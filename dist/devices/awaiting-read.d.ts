/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Cached accessories before Alarm.com has been read.
 */
import type { PlatformAccessory } from 'homebridge';
import type { MyAlarmComPlatform } from '../platform';
import type { Logger } from '../utils/logger';
/**
 * Make a cached accessory refuse reads and writes until a handler takes it over.
 *
 * Homebridge publishes cached accessories before discovery runs, carrying the
 * values saved at the last shutdown. With no handler attached, HAP serves those
 * values as current and accepts a write without sending anything. So a restart
 * during an Alarm.com outage, or one where sign-in is rejected and startup
 * stops, showed the old arming state and "no smoke" with no fault, and told an
 * automation its arm had worked when nothing was sent.
 *
 * Reads answer "No Response" and writes are refused. `StatusFault` is raised
 * too, because HomeKit's full accessory fetch does not always reach these
 * handlers: HAP answers it with the saved value when another fetch came in
 * moments earlier, and with the characteristic's default when a handler
 * refuses. On that path the fault is what marks the tile as untrustworthy.
 *
 * The accessory handlers register their own `onGet` and `onSet`, which replace
 * these, and they set `StatusFault` from their first reading.
 */
export declare function refuseUntilFirstRead(platform: MyAlarmComPlatform, accessory: PlatformAccessory, log: Logger): void;
//# sourceMappingURL=awaiting-read.d.ts.map