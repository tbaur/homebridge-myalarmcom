#!/usr/bin/env node
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Live end-to-end check of the compiled plugin against a real account.
 *
 * Unlike `probe.mjs`, which reimplements the protocol to discover it, this
 * drives the actual code in `dist/`. That is the point: it verifies the thing
 * that ships, so a mapping bug shows up here rather than in someone's Home app.
 *
 * Run `npm run build` first.
 *
 * Usage:
 *   node scripts/verify.mjs                  discover, show mapped state, listen 90s
 *   node scripts/verify.mjs --listen 300     listen longer, e.g. while walking the house
 *   node scripts/verify.mjs --arm stay       send one arming command (guarded)
 *   node scripts/verify.mjs --arm-cycle      arm stay, watch it settle, then disarm
 *
 * Everything except --arm and --arm-cycle is read-only. Both really do command
 * the panel, both require a typed confirmation, and --arm-cycle always attempts
 * a disarm on its way out, including after an interrupt.
 *
 * The output contains your device names and current door/window states. Treat
 * it as sensitive; it is a floor plan of your house with the doors labelled.
 */

import { createRequire } from 'node:module'
import { stderr, stdout } from 'node:process'
import { join } from 'node:path'

import { handleHelp, hasFlag, readFlag, readNumericFlag } from './lib/cli.mjs'
import panelGuard from './lib/panel-guard.cjs'
import { createTerminalLogger, DIST_DIR, requireBuild } from './lib/plugin-logger.mjs'
import { confirmPhrase, resolveCredentials } from './lib/prompt.mjs'
import { redactFreeText } from './lib/scrub.mjs'

handleHelp(`
Verify the compiled plugin against a live Alarm.com account.

  node scripts/verify.mjs [options]

  --listen <seconds>   How long to watch the event stream (default 90, max 3600).
  --arm <mode>         Send one command: stay, away, or disarm. Requires typed
                       confirmation.
  --arm-cycle          Arm stay, watch it settle, then disarm. Always attempts a
                       disarm on the way out, including after an interrupt.
  --force-bypass       Resolve arming modifiers as the accessory does with
                       allowSensorBypass enabled, and send what it would send.
  --verbose            Include the plugin's debug lines.
  -h, --help           Show this message.

Everything except --arm and --arm-cycle is read-only.

Output lists your device names and current door/window states: it is a floor
plan of your house with the doors labelled. Review it before sharing.

Credentials come from ADC_USERNAME, ADC_PASSWORD, and ADC_MFA_TOKEN, or are
prompted for when a terminal is attached.
`)

requireBuild()

const require = createRequire(import.meta.url)
const { SessionManager } = require(join(DIST_DIR, 'api/session-manager.js'))
const { AlarmComClient } = require(join(DIST_DIR, 'api/client.js'))
const { EventStream } = require(join(DIST_DIR, 'api/event-stream.js'))
const mappers = require(join(DIST_DIR, 'utils/mappers.js'))
const alarmTypes = require(join(DIST_DIR, 'types/alarm.js'))
const events = require(join(DIST_DIR, 'types/events.js'))
const settings = require(join(DIST_DIR, 'settings.js'))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Reverse an enum object into value -> name, for readable output. */
function nameOf(enumObject, value) {
  return Object.keys(enumObject).find((key) => enumObject[key] === value) ?? String(value)
}

const ARMING_MODIFIER_NAMES = {
  0: 'bypassSensors',
  1: 'noEntryDelay',
  2: 'silentArming',
  3: 'nightArming',
  4: 'selectivelyBypassSensors',
  5: 'forceArm',
}

function describeArmingOptions(options) {
  if (!options) {
    return '(none reported)'
  }
  return Object.entries(options)
    .map(([mode, codes]) => {
      const names = (codes ?? []).map((code) => ARMING_MODIFIER_NAMES[code] ?? `code ${code}`)
      return `${mode}: ${names.length ? names.join(', ') : '(no modifiers)'}`
    })
    .join('\n      ')
}

function reportPartition(resource) {
  const attributes = resource.attributes
  const displayed = mappers.toDisplayedSecurityState(attributes)

  stdout.write(`\n  ${attributes.description ?? resource.id}  (${resource.id})\n`)
  stdout.write(`    alarm.com state    ${attributes.state} (${nameOf(alarmTypes.PartitionState, attributes.state)})\n`)
  stdout.write(`    hasActiveAlarm     ${attributes.hasActiveAlarm}\n`)
  stdout.write(`    -> HomeKit         ${displayed} (${nameOf(mappers.HomeKitSecurityState, displayed)})\n`)
  stdout.write(`    can change state   ${attributes.hasPermissionToChangeState}\n`)
  // Printed because a panel refuses to arm over an open zone, and the refusal
  // arrives as a 30-second hang rather than an error. Without this line the
  // only clue is a faulted sensor buried in the list further down.
  stdout.write(`    open bypassable    ${attributes.hasOpenBypassableSensors}\n`)
  stdout.write(`    sensor trouble     ${attributes.hasSensorInTroubleCondition}\n`)
  stdout.write(`    night arming       ${alarmTypes.supportsNightArming(attributes)}\n`)
  stdout.write(`    arming options     ${describeArmingOptions(attributes.extendedArmingOptions)}\n`)
}

function reportSensor(resource) {
  const attributes = resource.attributes
  const mapped = mappers.toHomeKitSensorState(attributes)

  if (!mapped) {
    stdout.write(`    ${resource.id.padEnd(14)} ${String(attributes.description).padEnd(24)} SKIPPED (device type ${attributes.deviceType})\n`)
    return
  }

  const flags = [
    mapped.isAmbiguous ? 'AMBIGUOUS' : null,
    attributes.isMonitoringEnabled === false ? 'unmonitored' : null,
    attributes.isMalfunctioning ? 'malfunctioning' : null,
  ].filter(Boolean).join(' ')

  stdout.write(
    `    ${resource.id.padEnd(14)} ${String(attributes.description).padEnd(24)}`
      + ` ${mapped.kind.padEnd(7)} state=${attributes.state} ocs=${attributes.openClosedStatus}`
      + ` -> ${String(mapped.value).padEnd(5)} "${mapped.label}" ${flags}\n`,
  )
}

/** Read a partition, and print the reading whenever it differs from the last one. */
function createPartitionReader(client, partitionId) {
  const startedAt = Date.now()
  let lastSeen = null

  return async () => {
    const [resource] = await client.getPartitions([partitionId])
    const attributes = resource?.attributes ?? {}
    const signature = `${attributes.state}/${attributes.desiredState}/${attributes.hasActiveAlarm}`

    if (signature !== lastSeen) {
      lastSeen = signature
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
      stdout.write(
        `    +${seconds.padStart(5)}s  state=${attributes.state} (${nameOf(alarmTypes.PartitionState, attributes.state)})`
          + `  desired=${attributes.desiredState}  alarm=${attributes.hasActiveAlarm}`
          + `  -> HomeKit ${nameOf(mappers.HomeKitSecurityState, mappers.toDisplayedSecurityState(attributes))}\n`,
      )
    }
    return attributes
  }
}

/** Poll a partition until it satisfies a predicate, reporting each change. */
async function watchPartition(client, partitionId, isDone, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const read = createPartitionReader(client, partitionId)

  while (Date.now() < deadline) {
    const attributes = await read()
    if (isDone(attributes)) {
      return attributes
    }
    await sleep(5000)
  }

  stdout.write(`    timed out after ${timeoutMs / 1000}s\n`)
  return null
}

/**
 * Resolve arming modifiers the way `PartitionAccessory` does.
 *
 * Mirrored rather than imported, because the accessory's version is private and
 * the point here is to run the same decision against live data. The call is
 * guarded on purpose: `acceptsArmingModifier` reads `extendedArmingOptions`
 * straight out of an unvalidated `JSON.parse`, so a mode whose value is not an
 * array turns `.includes` into a `TypeError`. In the accessory that throw
 * happens before anything is logged and before the request is sent, which
 * HomeKit shows as the tile snapping back with an empty log.
 *
 * It is only reachable with bypass enabled, because the accessory short-circuits
 * on the setting first.
 */
function resolveCommandOptions(attributes, mode, isBypassAllowed) {
  try {
    return {
      nightArming: false,
      forceBypass: isBypassAllowed
        && alarmTypes.acceptsArmingModifier(
          attributes,
          mode,
          alarmTypes.ArmingModifier.BYPASS_SENSORS,
        ),
    }
  } catch (error) {
    stdout.write(`\n  acceptsArmingModifier THREW for ${mode}: ${error?.message}\n`)
    stdout.write(`  extendedArmingOptions.${mode} = ${JSON.stringify(attributes?.extendedArmingOptions?.[mode])}\n`)
    stdout.write('  That is the accessory\'s silent failure: it throws here, before the\n')
    stdout.write('  request is sent and before anything is logged.\n')
    throw error
  }
}

/** Send one command and report precisely how Alarm.com answered. */
async function sendCommand(client, partitionId, action, options = {}) {
  // Timed and printed because the figure drives a real decision: Alarm.com
  // holds the request open until the panel acknowledges, so this is how long
  // HomeKit would be waiting, not how long the network took.
  const startedAt = Date.now()

  try {
    const result = await client.commandPartition(partitionId, action, options)
    stdout.write(`  ACCEPTED in ${Date.now() - startedAt}ms. Immediate response state=${result?.attributes?.state}, desired=${result?.attributes?.desiredState}\n`)
    // A reply without a partition in it doesn't say that the panel acted.
    return result !== undefined
  } catch (error) {
    stdout.write(`  REFUSED after ${Date.now() - startedAt}ms: ${error?.constructor?.name ?? 'Error'}\n`)
    stdout.write(`    code       ${error?.code ?? '(none)'}\n`)
    stdout.write(`    httpStatus ${error?.httpStatus ?? '(none)'}\n`)
    stdout.write(`    message    ${redactFreeText(error?.message ?? '(none)')}\n`)
    return false
  }
}

/**
 * Arm the panel, observe it settle, then disarm it again.
 *
 * Disarming is automatic rather than prompted, and also runs if the arm times
 * out or the operator interrupts. A timeout or a dropped connection says
 * nothing about whether the panel got the command: Alarm.com once logged an Arm
 * Stay that this script had given up on. Leaving someone's house armed because a
 * development script exited badly is not an acceptable outcome, so the armed
 * window is kept as short as the panel allows.
 */
async function armCycle(client, partition, isBypassAllowed = false) {
  const partitionId = partition.id
  const name = partition.attributes.description ?? partitionId
  const armOptions = resolveCommandOptions(partition.attributes, 'ArmedStay', isBypassAllowed)

  stdout.write('\n── Arm / disarm cycle ──\n')
  stdout.write(`  This will really arm "${name}" in STAY mode, then disarm it.\n`)
  stdout.write('  Stay where you are while it runs, and have the Alarm.com app to hand.\n')
  stdout.write('  Interrupting with Ctrl-C will still attempt a disarm.\n')

  const confirmed = await confirmPhrase('  This affects a live security system.', 'arm my house')
  if (!confirmed) {
    stdout.write('  Skipped.\n')
    return
  }

  // The disarm at the end would undo an arming that somebody did on purpose.
  const [before] = await client.getPartitions([partitionId])
  const { state, desiredState } = before?.attributes ?? {}
  const { DISARMED } = alarmTypes.PartitionState
  if (state !== DISARMED || (desiredState ?? DISARMED) !== DISARMED) {
    throw new Error(`The panel isn't disarmed: state=${state} desired=${desiredState}. `
      + 'This run would disarm it at the end, so disarm it yourself first. Nothing was sent.')
  }
  // The client spaces its requests out. Wait here, where Ctrl-C still cancels
  // everything, so that the arm leaves at once when the guard takes over.
  await sleep(2_000)

  // Disarms at the end, and also after an error or a Ctrl-C. See panel-guard.cjs.
  const panel = panelGuard.guardEachArm({
    sendDisarm: () => sendCommand(client, partitionId, 'disarm'),
    readState: () => panelGuard.readSettledState({ read: createPartitionReader(client, partitionId) }),
    disarmedState: DISARMED,
    isArmAccepted: (isAccepted) => isAccepted,
    armLandsWithinMs: settings.PARTITION_TARGET_SETTLE_MS,
    // Not stdout, which is gone after a Ctrl-C when it was piped into tee.
    write: (text) => { stderr.write(text) },
    warn: panelGuard.warnOnTerminal,
    exit: (code) => { process.exit(code) },
  })

  try {
    stdout.write(`\n  Arming (stay), options ${JSON.stringify(armOptions)}...\n`)
    if (await panel.arm(() => sendCommand(client, partitionId, 'armStay', armOptions))) {
      const settled = await watchPartition(
        client,
        partitionId,
        (a) => a.state === alarmTypes.PartitionState.ARMED_STAY,
        90_000,
      )
      if (settled) {
        stdout.write('  Panel reached ARMED_STAY.\n')
      }
    }
  } finally {
    await panel.putBack()
  }
}

/**
 * Attempt an arming command and report exactly what Alarm.com says.
 *
 * On a read-only account this is expected to be refused, and the refusal is
 * itself the useful result: it pins down the error shape so the plugin can
 * handle it precisely instead of guessing.
 */
async function attemptArm(client, partition, mode, isBypassAllowed = false) {
  const action = mode === 'disarm' ? 'disarm' : mode === 'away' ? 'armAway' : 'armStay'
  const name = partition.attributes.description ?? partition.id
  const options = action === 'disarm'
    ? {}
    : resolveCommandOptions(
      partition.attributes,
      action === 'armAway' ? 'ArmedAway' : 'ArmedStay',
      isBypassAllowed,
    )

  stdout.write('\n── Arming attempt ──\n')

  if (partition.attributes.hasPermissionToChangeState === false) {
    stdout.write('  This account reports hasPermissionToChangeState=false, so this should be refused.\n')
    stdout.write('  Sending it anyway records the exact rejection, which is the point of the exercise.\n')
  } else {
    stdout.write(`  WARNING: this account CAN change state. This will really ${action} "${name}".\n`)
  }

  const confirmed = await confirmPhrase(`  About to send "${action}" to "${name}".`, action)
  if (!confirmed) {
    stdout.write('  Skipped.\n')
    return
  }

  try {
    stdout.write(`  options ${JSON.stringify(options)}\n`)
    const result = await client.commandPartition(partition.id, action, options)
    stdout.write(`  ACCEPTED. Panel reports state ${result?.attributes?.state}.\n`)

    if (action !== 'disarm') {
      // Said plainly, because this path installs no interrupt handler: unlike
      // --arm-cycle, a single command is meant to leave the panel where it put
      // it, and the operator is about to be told that Ctrl-C stops the script.
      stdout.write('\n  NOTE: the panel is now armed and this script will NOT disarm it.\n')
      stdout.write('        Ctrl-C stops the event listener only. Disarm from the app or panel.\n')
    }
  } catch (error) {
    stdout.write(`  REFUSED: ${error?.constructor?.name ?? 'Error'}\n`)
    stdout.write(`    code    ${error?.code ?? '(none)'}\n`)
    stdout.write(`    status  ${error?.status ?? '(none)'}\n`)
    stdout.write(`    message ${redactFreeText(error?.message ?? '(none)')}\n`)
  }
}

/**
 * Begin listening for pushed events, printing each with its resolved state.
 *
 * Returned as a handle rather than a fixed-duration call so the arm/disarm
 * cycle can run with the stream already live and capture the partition events
 * the panel emits as it changes state.
 */
async function startListening(client, context, log) {
  const { namesById, partitionIds, kindsById } = context
  let eventCount = 0

  const describeAfterEvent = async (deviceId) => {
    if (partitionIds.has(deviceId)) {
      const [resource] = await client.getPartitions([deviceId])
      const state = resource?.attributes?.state
      const displayed = mappers.toDisplayedSecurityState(resource?.attributes ?? {})
      stdout.write(`              -> now ${state} (${nameOf(alarmTypes.PartitionState, state)}), HomeKit ${nameOf(mappers.HomeKitSecurityState, displayed)}\n`)
      return
    }

    const [resource] = await client.getSensors([deviceId])
    if (resource) {
      const mapped = mappers.toHomeKitSensorState(resource.attributes)
      stdout.write(`              -> now "${mapped?.label}" (HomeKit ${String(mapped?.value)})\n`)
    }
  }

  const stream = new EventStream({
    log,
    requestToken: () => client.getEventStreamToken(),
    onDeviceEvent: (deviceId, event) => {
      eventCount++
      const name = namesById.get(deviceId) ?? '(unknown device)'
      const at = new Date().toLocaleTimeString()
      stdout.write(`  ${at}  ${deviceId.padEnd(14)} ${name.padEnd(24)} EventType=${event.EventType} DeviceType=${event.DeviceType}\n`)

      // Show what the plugin would decide immediately from the event alone,
      // separately from the confirming re-read, so the two are distinguishable.
      const hint = events.readSensorEventHint(event, kindsById.get(deviceId))
      if (hint) {
        stdout.write(`              -> event alone implies ${hint.isTriggered ? 'TRIGGERED' : 'at rest'}${hint.isTransient ? ' (momentary)' : ''}\n`)
      }

      void describeAfterEvent(deviceId).catch(() => undefined)
    },
    onUnavailable: () => stdout.write('  Event stream gave up; polling would take over.\n'),
  })

  await stream.start()

  return {
    stop: () => {
      stream.stop()
      return eventCount
    },
  }
}

/** Listen for a fixed window, then report what was seen. */
async function listen(client, seconds, context, log) {
  stdout.write(`\n── Listening ${seconds}s for events ──\n`)
  stdout.write('  Walk past a motion sensor, open a door. Ctrl-C to stop early.\n\n')

  const handle = await startListening(client, context, log)
  await sleep(seconds * 1000)
  const eventCount = handle.stop()

  stdout.write(`\n  Captured ${eventCount} device event(s).\n`)
  if (eventCount === 0) {
    stdout.write('  None seen. Either nothing moved, or the stream did not connect (retry with --verbose).\n')
  }
}

async function main() {
  const listenSeconds = readNumericFlag('--listen', { fallback: 90, min: 0, max: 3_600 })
  const armMode = readFlag('--arm', 'stay') ?? null
  const isArmCycle = hasFlag('--arm-cycle')
  const isBypassAllowed = hasFlag('--force-bypass')
  const log = createTerminalLogger('verify', hasFlag('--verbose'))

  if (armMode && !['stay', 'away', 'disarm'].includes(armMode)) {
    throw new Error('--arm accepts "stay", "away", or "disarm"')
  }

  const credentials = await resolveCredentials()

  stdout.write('\n── Sign-in (via dist/api/auth.js) ──\n')
  const sessionManager = new SessionManager({
    credentials: {
      username: credentials.username,
      password: credentials.password,
      twoFactorAuthenticationId: credentials.mfaToken ?? '',
    },
    authIntervalMinutes: 10,
    log,
  })

  const client = new AlarmComClient({ sessionManager, log })

  stdout.write('\n── Discovery ──\n')
  const systemId = await client.getSystemId()
  const devices = await client.getSystemDevices(systemId)
  stdout.write(`  system ${systemId}: ${devices.partitionIds.length} partition(s), ${devices.sensorIds.length} sensor(s)\n`)

  const partitions = await client.getPartitions(devices.partitionIds)
  const sensors = await client.getSensors(devices.sensorIds)

  stdout.write('\n── Partitions ──')
  for (const partition of partitions) {
    reportPartition(partition)
  }

  stdout.write('\n── Sensors ──\n')
  for (const sensor of sensors) {
    reportSensor(sensor)
  }

  const ambiguous = sensors.filter((s) => mappers.toHomeKitSensorState(s.attributes)?.isAmbiguous)
  if (ambiguous.length > 0) {
    stdout.write(`\n  ${ambiguous.length} sensor(s) reported an ambiguous state. Please report these.\n`)
  }

  const context = {
    namesById: new Map([
      ...sensors.map((s) => [s.id, s.attributes.description]),
      ...partitions.map((p) => [p.id, p.attributes.description ?? 'Partition']),
    ]),
    partitionIds: new Set(partitions.map((p) => p.id)),
    // Resolved from discovery, not from the event frame, which misreports it.
    kindsById: new Map(sensors.map((s) => [s.id, mappers.toSensorServiceKind(s.attributes.deviceType)])),
  }

  if (isArmCycle && partitions[0]) {
    // Stream first, so the panel's own state-change events are captured as the
    // cycle runs rather than being missed while it settles.
    const handle = await startListening(client, context, log)
    try {
      await armCycle(client, partitions[0], isBypassAllowed)
    } finally {
      handle.stop()
    }
  } else if (armMode && partitions[0]) {
    await attemptArm(client, partitions[0], armMode, isBypassAllowed)
  }

  if (listenSeconds > 0) {
    await listen(client, listenSeconds, context, log)
  }

  stdout.write('\nDone.\n')
  process.exit(0)
}

main().catch((error) => {
  stdout.write(`\nFailed: ${redactFreeText(String(error?.message ?? error))}\n`)
  process.exit(1)
})
