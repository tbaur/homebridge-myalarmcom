/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Homebridge test doubles built on the real HAP implementation.
 *
 * Only the Homebridge shell (accessory registration, the plugin lifecycle
 * events) is faked. Services and characteristics are the genuine hap-nodejs
 * classes, so characteristic validation, permissions, and HAP status codes
 * behave in tests exactly as they do in a running Homebridge instance.
 */

import { EventEmitter } from 'node:events'
import {
  Characteristic,
  HAPStatus,
  HapStatusError,
  Perms,
  Service,
  uuid,
} from '@homebridge/hap-nodejs'
import type { API, Logging, PlatformAccessory } from 'homebridge'
import type { MyAlarmComPlatform } from '../../src/platform'
import { DEBUG_PREFIX } from '../../src/utils/logger'

/** The shape accessories rely on when asking for a service by type. */
type ServiceConstructor = { UUID: string } & (new (displayName?: string, subtype?: string) => Service)

/**
 * The permission values the partition accessory reads off `api.hap`.
 *
 * HAP declares `Perms` as a const enum, so it cannot be passed around as an
 * object; the members are spelled out to keep the values tied to HAP anyway.
 */
const PERMS = {
  PAIRED_READ: Perms.PAIRED_READ,
  PAIRED_WRITE: Perms.PAIRED_WRITE,
  NOTIFY: Perms.NOTIFY,
}

/** Stand-in for Homebridge's `PlatformAccessory`, holding real HAP services. */
export class FakePlatformAccessory {
  readonly services: Service[] = []
  context: Record<string, unknown> = {}

  constructor(readonly displayName: string, readonly UUID: string) {}

  getService(target: ServiceConstructor): Service | undefined {
    return this.services.find((service) => service.UUID === target.UUID)
  }

  addService(target: ServiceConstructor, ...args: [string?, string?]): Service {
    const service = new target(...args)
    this.services.push(service)
    return service
  }

  removeService(service: Service): void {
    const index = this.services.indexOf(service)
    if (index !== -1) {
      this.services.splice(index, 1)
    }
  }
}

/** The services an accessory has published, in the order they were added. */
export function servicesOf(accessory: PlatformAccessory): Service[] {
  return (accessory as unknown as FakePlatformAccessory).services
}

/** The current value of one characteristic on a service, found by HAP UUID. */
export function characteristicValue(service: Service, target: { UUID: string }): unknown {
  const characteristic = service.characteristics.find((entry) => entry.UUID === target.UUID)
  if (!characteristic) {
    throw new Error(`The service is not publishing the characteristic ${target.UUID}`)
  }
  return characteristic.value
}

/** A platform stub carrying just what the accessory classes reach for. */
export interface PlatformTestBed {
  platform: MyAlarmComPlatform
  accessory: PlatformAccessory
  commandPartition: jest.Mock
  requestDeviceRefresh: jest.Mock
  recordCommand: jest.Mock
}

export function createPlatformTestBed(
  context: Record<string, unknown>,
  options: {
    isSensorBypassAllowed?: boolean
    isHomeKitArmingAllowed?: boolean
    openContacts?: string[]
    /** Open contacts that Alarm.com flags as bypassed. */
    bypassedContacts?: string[]
    /** Contacts shown open whose two readings disagree. */
    disputedContacts?: string[]
  } = {},
): PlatformTestBed {
  const commandPartition = jest.fn()
  const requestDeviceRefresh = jest.fn()
  const recordCommand = jest.fn()

  const accessory = new FakePlatformAccessory(String(context.displayName), 'fake-uuid')
  accessory.context = context

  const platform = {
    Service,
    Characteristic,
    api: { hap: { uuid, Perms: PERMS, HAPStatus, HapStatusError } },
    client: { commandPartition },
    requestDeviceRefresh,
    recordCommand,
    isSensorBypassAllowed: options.isSensorBypassAllowed ?? false,
    isHomeKitArmingAllowed: options.isHomeKitArmingAllowed ?? true,
    listOpenContacts: () => [
      ...(options.openContacts ?? []).map((name) => ({ name, isBypassed: false, isDisputed: false })),
      ...(options.bypassedContacts ?? []).map((name) => ({ name, isBypassed: true, isDisputed: false })),
      ...(options.disputedContacts ?? []).map((name) => ({ name, isBypassed: false, isDisputed: true })),
    ],
  } as unknown as MyAlarmComPlatform

  return {
    platform,
    accessory: accessory as unknown as PlatformAccessory,
    commandPartition,
    requestDeviceRefresh,
    recordCommand,
  }
}

/** A Homebridge `API` double recording everything the platform publishes. */
export class FakeHomebridgeApi extends EventEmitter {
  readonly hap = { Service, Characteristic, uuid, Perms: PERMS, HAPStatus, HapStatusError }
  readonly platformAccessory = FakePlatformAccessory
  /**
   * Directory `api.user.storagePath()` returns.
   *
   * Empty until a test sets it. The PagerDuty writer treats an empty path as
   * missing, so a test that never opts in does not create a store.
   */
  storageDirectory = ''
  readonly user = {
    storagePath: (): string => this.storageDirectory,
  }

  readonly registered: FakePlatformAccessory[] = []
  readonly unregistered: FakePlatformAccessory[] = []
  /** How many times the cache was written back, since each call saves the whole file. */
  updateCalls = 0
  readonly updated: FakePlatformAccessory[] = []

  registerPlatformAccessories(
    _plugin: string,
    _platform: string,
    accessories: FakePlatformAccessory[],
  ): void {
    this.registered.push(...accessories)
  }

  unregisterPlatformAccessories(
    _plugin: string,
    _platform: string,
    accessories: FakePlatformAccessory[],
  ): void {
    this.unregistered.push(...accessories)
  }

  updatePlatformAccessories(accessories: FakePlatformAccessory[]): void {
    this.updateCalls++
    this.updated.push(...accessories)
  }

  /** Names of everything published to HomeKit, in registration order. */
  get registeredNames(): string[] {
    return this.registered.map((accessory) => accessory.displayName)
  }

  asApi(): API {
    return this as unknown as API
  }
}

/** Homebridge's `Logging`, which is a callable object with level methods. */
export type RecordingLogging = Logging & {
  debugMessages: string[]
  infoMessages: string[]
  warnings: string[]
  errors: string[]
}

export function createHomebridgeLogging(): RecordingLogging {
  const debugMessages: string[] = []
  const infoMessages: string[] = []
  const warnings: string[] = []
  const errors: string[] = []

  const log = (() => undefined) as unknown as RecordingLogging

  /** Mirror Homebridge: extra args are appended (objects as JSON). */
  const append = (message: string, parameters: unknown[]): string => {
    if (parameters.length === 0) {
      return message
    }
    const suffix = parameters
      .map((parameter) => (typeof parameter === 'string' ? parameter : JSON.stringify(parameter)))
      .join(' ')
    return `${message} ${suffix}`
  }

  log.debug = (message: string, ...parameters: unknown[]) => {
    debugMessages.push(append(message, parameters))
  }
  // The plugin writes its debug lines at info, marked, so Homebridge shows them
  // without Debug Mode. Recorded as debug, which is what they are.
  log.info = (message: string, ...parameters: unknown[]) => {
    if (message.startsWith(DEBUG_PREFIX)) {
      debugMessages.push(append(message.slice(DEBUG_PREFIX.length), parameters))
      return
    }
    infoMessages.push(append(message, parameters))
  }
  log.warn = (message: string, ...parameters: unknown[]) => {
    warnings.push(append(message, parameters))
  }
  log.error = (message: string, ...parameters: unknown[]) => {
    errors.push(append(message, parameters))
  }
  log.log = () => undefined
  log.success = () => undefined
  log.debugMessages = debugMessages
  log.infoMessages = infoMessages
  log.warnings = warnings
  log.errors = errors

  return log
}

/**
 * Poll until a condition holds.
 *
 * Homebridge starts discovery from a fire-and-forget `didFinishLaunching`
 * handler, so there is no promise for a test to await. Uses `performance.now`
 * so tests that advance a mocked `Date.now` (e.g. circuit-breaker cooldowns)
 * do not extend or collapse this deadline.
 */
export async function waitFor(
  predicate: () => boolean,
  { timeoutMs = 5_000, description = 'condition' }: { timeoutMs?: number, description?: string } = {},
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
