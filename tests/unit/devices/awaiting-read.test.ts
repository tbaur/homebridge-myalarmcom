/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * A cached accessory carries the values saved at the last shutdown. These tests
 * pin down that HomeKit is never shown those as current, and that a write is
 * never reported as done, until Alarm.com has actually been read.
 */

import { Characteristic, HAPStatus, Service, type WithUUID } from '@homebridge/hap-nodejs'
import { refuseUntilFirstRead } from '../../../src/devices/awaiting-read'
import { PartitionAccessory } from '../../../src/devices/partition'
import { SensorAccessory } from '../../../src/devices/sensor'
import type { PartitionAttributes, Resource, SensorAttributes } from '../../../src/types/alarm'
import { HomeKitSecurityState, HomeKitSecurityTarget, type SensorServiceKind } from '../../../src/utils/mappers'
import { createPlatformTestBed, servicesOf, type PlatformTestBed } from '../../helpers/homekit'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'
import partitionsFixture from '../../fixtures/partitions.json'
import sensorsFixture from '../../fixtures/sensors.json'

const livePartition = partitionsFixture.data[0] as unknown as Resource<PartitionAttributes>
const controllable: Resource<PartitionAttributes> = {
  ...livePartition,
  attributes: { ...livePartition.attributes, hasPermissionToChangeState: true },
}
const sensors = sensorsFixture.data as unknown as Resource<SensorAttributes>[]

function sensorOfType(deviceType: number): Resource<SensorAttributes> {
  const match = sensors.find((sensor) => sensor.attributes.deviceType === deviceType)
  if (!match) {
    throw new Error(`No sensor of type ${deviceType} in the fixture`)
  }
  return match
}

/** A HAP service type, as `addService` and `getService` take it. */
type ServiceType = { UUID: string } & (new (displayName?: string, subtype?: string) => Service)

const SENSOR_CASES: ReadonlyArray<{
  kind: SensorServiceKind
  service: ServiceType
  reading: WithUUID<new () => Characteristic>
  /** Saved at shutdown: the opposite of the fixture's reading, so a test can tell them apart. */
  savedValue: unknown
  /** What the fixture reading maps to. */
  readValue: unknown
  resource: Resource<SensorAttributes>
}> = [
  {
    kind: 'contact',
    service: Service.ContactSensor,
    reading: Characteristic.ContactSensorState,
    savedValue: Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
    readValue: Characteristic.ContactSensorState.CONTACT_DETECTED,
    resource: sensorOfType(1),
  },
  {
    kind: 'motion',
    service: Service.MotionSensor,
    reading: Characteristic.MotionDetected,
    savedValue: false,
    readValue: true,
    resource: sensorOfType(2),
  },
  {
    kind: 'smoke',
    service: Service.SmokeSensor,
    reading: Characteristic.SmokeDetected,
    savedValue: Characteristic.SmokeDetected.SMOKE_DETECTED,
    readValue: Characteristic.SmokeDetected.SMOKE_NOT_DETECTED,
    resource: sensorOfType(5),
  },
]

describe('refuseUntilFirstRead', () => {
  let log: RecordingLogger
  let bed: PlatformTestBed

  beforeEach(() => {
    log = createRecordingLogger()
  })

  /** A cached accessory as Homebridge restores it: services and saved values, no handlers. */
  function cachedWith(serviceType: ServiceType, context: Record<string, unknown>): Service {
    bed = createPlatformTestBed(context)
    const service = new serviceType()
    servicesOf(bed.accessory).push(service)
    return service
  }

  describe('a cached security system', () => {
    let panel: Service

    beforeEach(() => {
      panel = cachedWith(Service.SecuritySystem, { deviceId: livePartition.id, kind: 'partition', displayName: 'Home' })
      // The opposite of the fixture's disarmed panel, so a read can only match the fixture.
      panel.updateCharacteristic(Characteristic.SecuritySystemCurrentState, HomeKitSecurityState.AWAY_ARM)
      panel.updateCharacteristic(Characteristic.SecuritySystemTargetState, HomeKitSecurityTarget.AWAY_ARM)
      refuseUntilFirstRead(bed.platform, bed.accessory, log)
    })

    it('answers "No Response" instead of the state saved at shutdown', async () => {
      await expect(panel.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      await expect(panel.getCharacteristic(Characteristic.SecuritySystemTargetState).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    })

    it('refuses an arm, says so, and sends nothing', async () => {
      await expect(
        panel.getCharacteristic(Characteristic.SecuritySystemTargetState)
          .handleSetRequest(HomeKitSecurityTarget.AWAY_ARM),
      ).rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)

      expect(bed.commandPartition).not.toHaveBeenCalled()
      expect(messagesAt(log, 'error')).toEqual([
        'Did not send the request for "Home": Alarm.com has not been read since Homebridge started.',
      ])
    })

    it('raises a fault', () => {
      expect(panel.getCharacteristic(Characteristic.StatusFault).value)
        .toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('hands over to the partition once it has been read', async () => {
      const handler = new PartitionAccessory(bed.platform, bed.accessory, log)
      handler.update(controllable)
      bed.commandPartition.mockResolvedValue(controllable)

      await expect(panel.getCharacteristic(Characteristic.SecuritySystemCurrentState).handleGetRequest())
        .resolves.toBe(HomeKitSecurityState.DISARMED)
      expect(panel.getCharacteristic(Characteristic.StatusFault).value)
        .toBe(Characteristic.StatusFault.NO_FAULT)

      await panel.getCharacteristic(Characteristic.SecuritySystemTargetState)
        .handleSetRequest(HomeKitSecurityTarget.STAY_ARM)
      expect(bed.commandPartition).toHaveBeenCalledWith(livePartition.id, 'armStay', expect.any(Object))
    })
  })

  describe.each(SENSOR_CASES)('a cached $kind sensor', ({ kind, service, reading, savedValue, readValue, resource }) => {
    let sensorService: Service

    beforeEach(() => {
      sensorService = cachedWith(service, { deviceId: resource.id, kind, displayName: resource.attributes.description })
      sensorService.updateCharacteristic(reading, savedValue as never)
      refuseUntilFirstRead(bed.platform, bed.accessory, log)
    })

    it('answers "No Response" instead of the value saved at shutdown', async () => {
      await expect(sensorService.getCharacteristic(reading).handleGetRequest())
        .rejects.toBe(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      expect(sensorService.getCharacteristic(Characteristic.StatusFault).value)
        .toBe(Characteristic.StatusFault.GENERAL_FAULT)
    })

    it('hands over to the sensor once it has been read', async () => {
      const handler = new SensorAccessory(bed.platform, bed.accessory, kind, log)
      handler.update(resource)

      await expect(sensorService.getCharacteristic(reading).handleGetRequest())
        .resolves.toBe(readValue)
      expect(sensorService.getCharacteristic(Characteristic.StatusFault).value)
        .toBe(Characteristic.StatusFault.NO_FAULT)
    })
  })

  /**
   * A device id Alarm.com now reports as a different kind still carries the
   * old kind's service in the cache. Left in place, it would refuse every read
   * for good and could make HomeKit show the whole accessory as No Response.
   */
  it('drops the service of a kind the device no longer reports', async () => {
    const stale = cachedWith(Service.ContactSensor, { deviceId: '1234567-15', kind: 'contact', displayName: 'Sensor' })
    refuseUntilFirstRead(bed.platform, bed.accessory, log)

    const handler = new SensorAccessory(bed.platform, bed.accessory, 'motion', log)
    handler.update(sensorOfType(2))

    expect(servicesOf(bed.accessory)).not.toContain(stale)
    const motion = servicesOf(bed.accessory).find((entry) => entry.UUID === Service.MotionSensor.UUID)
    await expect(motion?.getCharacteristic(Characteristic.MotionDetected).handleGetRequest()).resolves.toBe(true)
  })

  it('leaves an accessory with no service it recognises alone', () => {
    bed = createPlatformTestBed({ deviceId: 'x', kind: 'contact', displayName: 'Sensor' })

    expect(() => refuseUntilFirstRead(bed.platform, bed.accessory, log)).not.toThrow()
  })
})
