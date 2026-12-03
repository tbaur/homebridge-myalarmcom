#!/usr/bin/env node
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Measure each step of the plugin's WebSocket refreshes.
 *
 * The plugin keeps one socket open and replaces it every 3 to 3.5 minutes,
 * opening the new socket before closing the old one. Sometimes a refresh does
 * not finish before the token runs out, and the log says only that the
 * connection timed out. This script runs the plugin's own event stream code,
 * unchanged, and records how long each step of every connection took: the
 * token request, DNS, TCP, TLS, and Alarm.com's answer to the upgrade. When a
 * connection is given up on, it records which step it was still waiting for.
 *
 * It makes the same connections the plugin makes and no others: one sign-in,
 * one live socket, the plugin's refresh schedule, retries and backoff, and the
 * plugin's 4-minute keep-alive. It does not poll devices and sends no
 * commands. Running it beside the plugin adds one session and one socket for
 * the account, as the Alarm.com app does.
 *
 * Run it where the plugin runs: the network path is part of what it measures.
 *
 * Usage:
 *   npm run probe-stream                                  run for 4 hours
 *   node scripts/probe-stream-refresh.mjs --minutes 60    stop after an hour
 *
 * A timeline and a summary are written to probe-output/, which is never
 * committed. Neither holds tokens, cookies, device names, or event contents.
 */

import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stdout } from 'node:process'
import { fileURLToPath } from 'node:url'

import { handleHelp, hasFlag, readNumericFlag } from './lib/cli.mjs'
import { createTerminalLogger, DIST_DIR, requireBuild } from './lib/plugin-logger.mjs'
import { resolveCredentials } from './lib/prompt.mjs'
import { redactFreeText } from './lib/scrub.mjs'
import socketTiming from './lib/socket-timing.cjs'

handleHelp(`
Measure each step of the plugin's WebSocket refreshes.

  node scripts/probe-stream-refresh.mjs [options]

  --minutes <n>        Stop after this many minutes (default 240, at most 1440).
  --auth-interval <n>  The plugin's authIntervalMinutes, if you changed it
                       (default 10), so the session is kept the same way.
  --verbose            Also print the event stream's debug lines. They name
                       device IDs and are never written to the file.
  -h, --help           Show this message.

Runs the plugin's own event stream code: one sign-in, one live socket,
refreshed on the plugin's schedule, with the plugin's keep-alive. It does not
poll devices and sends no commands. Ctrl-C stops early and still writes the
summary.

Run it on the machine that runs Homebridge, from a clone of this repository
with its dev dependencies installed. Output goes to probe-output/: timings,
Alarm.com's server address and the plugin's own log lines, with no tokens,
cookies, device names or event contents.

Credentials come from ADC_USERNAME, ADC_PASSWORD, and ADC_MFA_TOKEN, or are
prompted for when a terminal is attached.
`)

let minutes
let authIntervalMinutes
try {
  minutes = readNumericFlag('--minutes', { fallback: 240, min: 1, max: 1_440 })
  authIntervalMinutes = readNumericFlag('--auth-interval', { fallback: 10, min: 10, max: 1_440 })
} catch (error) {
  stdout.write(`${error.message}\n`)
  process.exit(2)
}
const isVerbose = hasFlag('--verbose')

requireBuild()

const here = dirname(fileURLToPath(import.meta.url))
const outputDir = join(here, '..', 'probe-output')
const require = createRequire(import.meta.url)

const { createTimedWebSocket, stepDurations, summarize } = socketTiming
const { sanitizeString } = require(join(DIST_DIR, 'utils/sanitizers.js'))
const { shortFailureReason } = require(join(DIST_DIR, 'utils/failure-log-level.js'))
const { CredentialsRejectedError, LoginFormError, TwoFactorRequiredError } = require(join(DIST_DIR, 'errors/index.js'))

/** Text safe to print and write: no token, even inside a `ws` error message. */
function describeFailure(error) {
  return redactFreeText(sanitizeString(String(error?.message ?? error)))
}

const handshakes = []
const ends = []
const tokenRequests = []
/** Set once the probe is shutting down; the sockets it closes then are not data. */
let isStopping = false
const startedAt = Date.now()
mkdirSync(outputDir, { recursive: true })
const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-')
const timelineFile = join(outputDir, `stream-refresh-${stamp}.jsonl`)

/** Append one line to the timeline file. */
function record(entry) {
  appendFileSync(timelineFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

const clock = (at = Date.now()) => new Date(at).toTimeString().slice(0, 8)
const ms = (value) => (value === undefined || value === null ? '—' : `${value}ms`)

/** The most recent token request, shown on the line of the socket that used it. */
let lastToken = null

function describeHandshake(entry) {
  const steps = stepDurations(entry)
  const kind = entry.isRefresh ? 'refresh  ' : 'connect  '
  const token = lastToken === null ? 'token —' : `token ${lastToken.ok ? ms(lastToken.ms) : `failed (${lastToken.reason})`}`
  const timings = `dns ${ms(steps.dns)}  tcp ${ms(steps.tcp)}  tls ${ms(steps.tls)}  upgrade ${ms(steps.upgrade)}`
  const result = entry.outcome === 'open'
    ? `open in ${ms(entry.steps.open)}`
    : entry.outcome === 'refused'
      ? `refused with HTTP ${entry.status}`
      : `${entry.outcome}, waiting for the ${entry.waitingFor ?? 'close'} after ${(entry.elapsedMs / 1000).toFixed(1)}s`
  const address = entry.remoteAddress ? `  [${entry.remoteAddress}]` : ''
  return `${clock(entry.startedAt)}  ${kind}${token}  ${timings}  ${result}${address}`
}

// Swap the timed class in before the plugin's stream module loads, so the
// plugin's own code opens every socket. Nothing else about `ws` changes.
const wsPath = require.resolve('ws')
const RealWebSocket = require('ws')
require.cache[wsPath].exports = createTimedWebSocket(RealWebSocket, {
  describeError: describeFailure,
  onHandshake: (entry) => {
    if (isStopping) {
      return
    }
    handshakes.push(entry)
    record({ type: 'handshake', token: lastToken, ...entry })
    stdout.write(`${describeHandshake(entry)}\n`)
    lastToken = null
  },
  onEnd: (entry) => {
    if (isStopping) {
      return
    }
    ends.push(entry)
    record({
      type: 'socket-ended',
      id: entry.id,
      lifetimeMs: entry.endedAt - entry.openedAt,
      frames: entry.frames,
      lastFrameAgoMs: entry.lastFrameAt === null ? null : entry.endedAt - entry.lastFrameAt,
      endedBy: entry.endedBy,
      closeCode: entry.closeCode,
    })
  },
})

const { SessionManager } = require(join(DIST_DIR, 'api/session-manager.js'))
const { AlarmComClient } = require(join(DIST_DIR, 'api/client.js'))
const { EventStream } = require(join(DIST_DIR, 'api/event-stream.js'))
const settings = require(join(DIST_DIR, 'settings.js'))

/**
 * The plugin's redacting logger, with the stream's own lines kept in the timeline.
 *
 * Debug lines are printed only with `--verbose` and never written to the file:
 * some of them name device IDs.
 */
function createRecordingLogger(scope) {
  const terminal = createTerminalLogger(scope, isVerbose)
  const keep = (level) => (message, ...rest) => {
    terminal[level](message, ...rest)
    record({ type: 'log', scope, level, message: describeFailure(message) })
  }
  return {
    isDebugEnabled: terminal.isDebugEnabled,
    debug: (message, ...rest) => terminal.debug(message, ...rest),
    info: keep('info'),
    warn: keep('warn'),
    error: keep('error'),
  }
}

function printSummary(summary) {
  stdout.write('\n── Summary ──\n')
  stdout.write(`  ran for            ${Math.round((Date.now() - startedAt) / 60_000)} minutes\n`)
  for (const [kind, outcomes] of Object.entries(summary.handshakes)) {
    const parts = Object.entries(outcomes).map(([outcome, count]) => `${count} ${outcome}`)
    stdout.write(`  ${kind.padEnd(18)} ${parts.join(', ')}\n`)
  }
  const counts = (entries) => (entries.length === 0 ? 'none' : entries.map(([key, count]) => `${key} ×${count}`).join(', '))
  stdout.write(`  stalled, waiting for ${counts(Object.entries(summary.stalledWaitingFor))}\n`)
  stdout.write(`  failed, waiting for  ${counts(Object.entries(summary.failedWaitingFor))}\n`)
  stdout.write(`  refused with HTTP    ${counts(Object.entries(summary.refusedWithStatus))}\n`)
  const line = (label, spread) => stdout.write(
    `  ${label.padEnd(18)} p50 ${ms(spread.p50)}  p95 ${ms(spread.p95)}  max ${ms(spread.max)}  (n=${spread.count})\n`,
  )
  line('token request', summary.tokenRequestMs)
  for (const [step, spread] of Object.entries(summary.openedStepMs)) {
    line(`  ${step}`, spread)
  }
  line('open, in all', summary.openedTotalMs)
  line('socket lifetime', summary.socketLifetimeMs)
  stdout.write(`  sockets ended by   ${counts(Object.entries(summary.socketsEndedBy))}\n`)
  const failures = Object.entries(summary.tokenFailures)
  if (failures.length > 0) {
    stdout.write(`  token failures     ${failures.map(([reason, count]) => `${reason} ×${count}`).join(', ')}\n`)
  }
  stdout.write(`\n  Timeline: ${timelineFile}\n`)
}

async function main() {
  const credentials = await resolveCredentials()
  const log = createRecordingLogger('probe')

  stdout.write(`\nRecording for ${minutes} minutes. Ctrl-C stops early.\n\n`)
  const sessionManager = new SessionManager({
    credentials: {
      username: credentials.username,
      password: credentials.password,
      twoFactorAuthenticationId: credentials.mfaToken ?? '',
    },
    authIntervalMinutes,
    log,
  })
  const client = new AlarmComClient({ sessionManager, log })

  // Passed through unchanged, as the plugin does: a refresh asks for its token
  // with a shorter timeout and a single attempt.
  const requestToken = async (request) => {
    const isRefresh = request.timeoutMs !== undefined
    const sentAt = Date.now()
    try {
      const token = await client.getEventStreamToken(request)
      lastToken = { isRefresh, ms: Date.now() - sentAt, ok: true }
      tokenRequests.push(lastToken)
      return token
    } catch (error) {
      lastToken = { isRefresh, ms: Date.now() - sentAt, ok: false, reason: shortFailureReason(error) }
      tokenRequests.push(lastToken)
      record({ type: 'token-failed', ...lastToken })
      stdout.write(`${clock(sentAt)}  ${isRefresh ? 'refresh  ' : 'connect  '}token failed after ${ms(lastToken.ms)}: ${lastToken.reason}\n`)
      // Nothing more to learn while sign-in itself is refused.
      if (error instanceof CredentialsRejectedError || error instanceof TwoFactorRequiredError || error instanceof LoginFormError) {
        stdout.write('\nSign-in was refused; check the credentials and try again.\n')
        setImmediate(() => stop(1))
      }
      throw error
    }
  }

  const stream = new EventStream({
    log: createRecordingLogger('events'),
    requestToken,
    // Counted by the timed sockets; the contents are not this script's business.
    onDeviceEvent: () => undefined,
    onUnavailable: () => undefined,
  })

  // The plugin's keep-alive, so the session is confirmed and not signed in again.
  const keepAlive = setInterval(() => {
    sessionManager.touch().catch((error) => log.warn(`keep-alive failed: ${describeFailure(error)}`))
  }, settings.KEEPALIVE_INTERVAL_MS)

  const stop = (code) => {
    if (isStopping) {
      return
    }
    isStopping = true
    clearInterval(keepAlive)
    clearTimeout(deadline)
    stream.stop()
    const summary = summarize(handshakes, tokenRequests, ends)
    record({ type: 'summary', ...summary })
    printSummary(summary)
    process.exit(code)
  }

  const deadline = setTimeout(() => stop(0), minutes * 60_000)
  // The shell's exit codes for each signal. A dropped SSH session sends SIGHUP,
  // and a long run should still leave its summary.
  process.on('SIGINT', () => stop(130))
  process.on('SIGTERM', () => stop(143))
  process.on('SIGHUP', () => stop(129))

  await stream.start()
}

main().catch((error) => {
  stdout.write(`\nFailed: ${describeFailure(error)}\n`)
  process.exit(1)
})
