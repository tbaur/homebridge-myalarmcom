/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Cached accessories before Alarm.com has been read.
 */

import type { Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge'
import type { MyAlarmComPlatform } from '../platform'
import type { Logger } from '../utils/logger'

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
export function refuseUntilFirstRead(
  platform: MyAlarmComPlatform,
  accessory: PlatformAccessory,
  log: Logger,
): void {
  const { Service: HapService, Characteristic: HapCharacteristic } = platform
  const { HapStatusError, HAPStatus } = platform.api.hap

  const refuse = (): never => {
    throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }
  const raiseFault = (service: Service): void => {
    service.updateCharacteristic(
      HapCharacteristic.StatusFault,
      HapCharacteristic.StatusFault.GENERAL_FAULT,
    )
  }

  const panel = accessory.getService(HapService.SecuritySystem)
  if (panel) {
    panel.getCharacteristic(HapCharacteristic.SecuritySystemCurrentState).onGet(refuse)
    panel.getCharacteristic(HapCharacteristic.SecuritySystemTargetState)
      .onGet(refuse)
      .onSet(() => {
        log.error(
          `Did not send the request for "${accessory.displayName}": `
          + 'Alarm.com has not been read since Homebridge started.',
        )
        refuse()
      })
    raiseFault(panel)
  }

  const sensors: ReadonlyArray<readonly [Service | undefined, WithUUID<new () => Characteristic>]> = [
    [accessory.getService(HapService.ContactSensor), HapCharacteristic.ContactSensorState],
    [accessory.getService(HapService.MotionSensor), HapCharacteristic.MotionDetected],
    [accessory.getService(HapService.SmokeSensor), HapCharacteristic.SmokeDetected],
  ]
  for (const [service, reading] of sensors) {
    if (service) {
      service.getCharacteristic(reading).onGet(refuse)
      raiseFault(service)
    }
  }
}
