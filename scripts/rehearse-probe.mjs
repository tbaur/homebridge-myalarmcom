#!/usr/bin/env node
/**
 * Rehearse the accessory probe against a fake panel.
 *
 * These helpers decide when a live run has finished, and getting them wrong is
 * expensive in a way ordinary bugs are not: it costs somebody an arm/disarm
 * cycle on a real house to find out. Three runs were spent that way. One
 * waited for the panel to be "disarmed" and returned instantly, because the
 * panel starts disarmed — so the run wrote its report twelve seconds in and
 * exited while the arm was still on its way, leaving the panel to arm itself
 * with nobody left to disarm it.
 *
 * The shape that catches it is a panel that starts and ends in the same state
 * with a different one in between. Run this before any live probe change:
 *
 *   node scripts/rehearse-probe.mjs
 *
 * The disarm at the end has its own tests, in tests/unit/scripts/panel-guard.test.ts.
 */
import { stdout } from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

import { HAPStatus } from '@homebridge/hap-nodejs'

import {
  acceptedLine,
  mountAccessory,
  waitForLogLine,
  waitForPanelToSettle,
  writeTarget,
} from './probe-accessory.mjs'

const DISARMED = 1
const ARMED_AWAY = 3

let failureCount = 0

function check(name, isOk, detail) {
  stdout.write(`${isOk ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}\n`)
  if (!isOk) {
    failureCount++
  }
}

/** Quiet, not a value, is what tells the watcher a scenario has finished. */
async function rehearseWaitingForQuiet() {
  const watcher = { samples: [{ state: DISARMED }] }
  const startedAt = Date.now()

  const keepMoving = (async () => {
    for (let index = 0; index < 3; index++) {
      await sleep(2_000)
      watcher.samples.push({ state: ARMED_AWAY })
    }
  })()

  const isQuiet = await waitForPanelToSettle(watcher, { quietMs: 5_000, timeoutMs: 40_000 })
  await keepMoving

  check(
    'waitForPanelToSettle waits for quiet, not for a value',
    isQuiet && Date.now() - startedAt >= 11_000,
    `${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
  )
}

async function rehearseLogWaiting() {
  const log = { entries: [] }
  const startedAt = Date.now()
  setTimeout(() => log.entries.push({ text: 'Home: Disarmed (HomeKit | 27.4s, accepted)' }), 3_000)

  const isFound = await waitForLogLine(log, acceptedLine('Disarmed'), 20_000)
  check('waitForLogLine waits for the line', isFound && Date.now() - startedAt >= 3_000)

  const isMissing = await waitForLogLine({ entries: [] }, 'never appears', 3_000)
  check('waitForLogLine gives up when the line never comes', isMissing === false)
}

/**
 * The compiled accessory still decides and logs what the probe expects.
 *
 * The probe stands in for the platform, and nothing checks that the two still
 * match. When they drifted apart, --refusal could have armed a real panel.
 */
async function rehearseArmingDecisions() {
  const STAY_ARM = 0
  const DISARM = 3
  const BYPASS_SENSORS = 0

  const mount = (isBypassAllowed) => {
    const mounted = mountAccessory({
      client: { commandPartition: () => Promise.resolve(undefined) },
      partitionId: 'x',
      displayName: 'Home',
      isBypassAllowed,
      openContacts: [{ name: 'Door', isBypassed: false, isDisputed: false }],
      panel: { arm: (send) => send() },
    })
    mounted.accessory.update({
      id: 'x',
      attributes: {
        state: DISARMED,
        desiredState: DISARMED,
        hasPermissionToChangeState: true,
        extendedArmingOptions: { ArmedStay: [BYPASS_SENSORS] },
      },
    })
    return mounted
  }
  const hasLine = ({ log }, label) => log.entries.some((entry) => entry.text.includes(acceptedLine(label)))

  const strict = mount(false)
  const refusal = await writeTarget(strict.service, STAY_ARM)
  check(
    'an open contact stops the arm, and nothing is sent',
    refusal.hapStatus === HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE && strict.sent.length === 0,
    `status=${refusal.hapStatus}`,
  )

  const bypassing = mount(true)
  await writeTarget(bypassing.service, STAY_ARM)
  check(
    'with bypass on it arms, sends forceBypass and logs it',
    bypassing.sent.length === 1 && bypassing.sent[0].options?.forceBypass === true && hasLine(bypassing, 'Armed Stay'),
  )

  await writeTarget(bypassing.service, DISARM)
  check('a disarm is sent and logged', bypassing.sent.length === 2 && hasLine(bypassing, 'Disarmed'))
}

stdout.write('\nRehearsing the probe against a fake panel.\n')
stdout.write('Takes about twenty seconds; no account and no panel involved.\n\n')

await rehearseArmingDecisions()
await rehearseWaitingForQuiet()
await rehearseLogWaiting()

stdout.write(failureCount === 0
  ? '\nAll rehearsals passed. A live run will measure to its end.\n'
  : `\n${failureCount} rehearsal(s) FAILED. Do not spend a live run on this.\n`)
process.exitCode = failureCount === 0 ? 0 : 1
