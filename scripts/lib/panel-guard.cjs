/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Puts a real panel back after a script has armed it, and doesn't let the
 * script leave before that's done.
 *
 * It lives on its own because it decides whether somebody's house stays armed,
 * so tests have to be able to reach it without a panel. It's CommonJS because
 * Jest can load that directly.
 */

'use strict'

const { appendFileSync } = require('node:fs')

const sleepFor = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Read a panel until it has stopped changing.
 *
 * One read proves nothing. It can land in the seconds before the panel acts,
 * and then it shows the state from before the command. A panel that wants to be
 * in another state is still on its way there. A failed read starts the wait
 * again, so an old answer never counts as a new one.
 *
 * @param {object} options
 * @param {() => Promise<{state?: unknown, desiredState?: unknown} | null | undefined>} options.read
 * @param {number} [options.quietMs] How long the state has to stay the same.
 * @param {number} [options.timeoutMs] When to give up.
 * @param {number} [options.pollMs] How long to wait between reads.
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @returns {Promise<unknown>} The state, or undefined when the panel never settled.
 */
async function readSettledState({
  read,
  quietMs = 12_000,
  timeoutMs = 90_000,
  pollMs = 3_000,
  now = Date.now,
  sleep = sleepFor,
}) {
  const deadline = now() + timeoutMs
  let state
  let since = now()

  while (now() < deadline) {
    let current
    try {
      const attributes = await read()
      const wanted = attributes?.desiredState ?? attributes?.state
      current = attributes?.state === wanted ? attributes?.state : undefined
    } catch {
      current = undefined
    }

    if (current === undefined || current !== state) {
      state = current
      since = now()
    } else if (now() - since >= quietMs) {
      return state
    }
    await sleep(pollMs)
  }
  return undefined
}

/**
 * @param {object} options
 * @param {() => Promise<unknown>} options.sendDisarm Sends one disarm command and returns its result.
 * @param {() => Promise<unknown>} options.readState The settled state, or undefined when it isn't known.
 * @param {unknown} options.disarmedState What `readState` returns for a disarmed panel.
 * @param {(result: unknown) => boolean} options.isArmAccepted Whether the panel took the arm command.
 * @param {(text: string) => void} options.write Prints to the terminal.
 * @param {(text: string) => void} [options.warn] Prints what nobody may miss.
 * @param {(code: number) => void} options.exit Ends the process.
 * @param {number} [options.maxAttempts] How often to try the disarm.
 * @param {number} [options.armLandsWithinMs] How long an arm request without a yes can still take effect.
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 */
function createPanelGuard({
  sendDisarm,
  readState,
  disarmedState,
  isArmAccepted,
  write,
  warn = write,
  exit,
  maxAttempts = 3,
  armLandsWithinMs = 60_000,
  now = Date.now,
  sleep = sleepFor,
}) {
  let armRequest = Promise.resolve()
  // An arm request that timed out or was cut off can still reach the panel.
  // Until this moment, "disarmed" may only mean "not armed yet".
  let armCanLandUntil = 0
  let disarming = null
  // Node ends a script as soon as nothing keeps it waiting, and not every wait
  // counts: the plugin's client pauses between retries without holding Node.
  // Without this, one failed read could end the script with the panel armed.
  let hold = null
  const stayAlive = () => {
    hold ??= setInterval(() => undefined, 60_000)
  }

  const isDisarmedForGood = async () => {
    if (await readState() !== disarmedState) {
      return false
    }
    const remainingMs = armCanLandUntil - now()
    if (remainingMs <= 0) {
      return true
    }
    write(`  The arm request was never confirmed, so it can still arrive. Checking again in ${Math.ceil(remainingMs / 1_000)}s.\n`)
    await sleep(remainingMs)
    return await readState() === disarmedState
  }

  /** Disarm, and believe it only once the panel has settled there. */
  const disarmUntilConfirmed = async () => {
    write('\n-- Putting it back --\n')
    let result = null

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        result = await sendDisarm()
      } catch (error) {
        write(`  disarm attempt ${attempt} failed: ${messageOf(error)}\n`)
      }

      write('  Reading the panel until it settles. This can take a minute and a half.\n')
      if (await isDisarmedForGood()) {
        write('  The panel is disarmed.\n')
        return { result, isDisarmed: true }
      }
      write(`  Attempt ${attempt} of ${maxAttempts}: no confirmation. The panel may still be armed.\n`)
    }

    warn('\n  COULD NOT DISARM. THE PANEL MAY STILL BE ARMED.\n'
      + '  Disarm at the keypad or in the Alarm.com app now.\n')
    return { result, isDisarmed: false }
  }

  /**
   * Put the panel back. Everybody who asks shares one disarm.
   *
   * A disarm that overtakes the arm request does nothing, and then the panel
   * arms with nobody left to disarm it. So the disarm waits for the arm to be
   * answered first.
   */
  const putBack = () => {
    if (disarming === null) {
      stayAlive()
      disarming = armRequest.then(disarmUntilConfirmed).finally(() => { clearInterval(hold) })
    }
    return disarming
  }

  return {
    /** Send the arm command, and remember when it left and whether it got a yes. */
    arm(sendArm) {
      stayAlive()
      armCanLandUntil = now() + armLandsWithinMs
      const sent = sendArm()
      armRequest = sent.then(
        (result) => {
          if (isArmAccepted(result)) {
            armCanLandUntil = 0
          }
        },
        () => undefined,
      )
      return sent
    },

    putBack,

    /**
     * End the process, but only after the disarm. Ctrl-C can be pressed as
     * often as anybody likes. The exit code is 1 when the panel may be armed.
     */
    leave(reason, code) {
      write(disarming === null
        ? `\n  ${reason} Disarming before exit.\n`
        : `\n  ${reason} Already disarming; waiting for it to finish.\n`)
      void putBack().then(
        ({ isDisarmed }) => exit(isDisarmed ? code : 1),
        () => exit(1),
      )
    },
  }
}

/**
 * Send everything that would end the process through the guard first.
 *
 * Node ends the process at once for each of these, and that would leave the
 * panel armed with nothing running to disarm it. A broken output is one of
 * them: Ctrl-C on `script | tee log` ends tee as well, and the next line that
 * the script prints then fails.
 *
 * @param {{leave: (reason: string, code: number) => void}} guard
 * @param {NodeJS.Process} [target]
 * @returns {() => void} Puts the normal behavior back.
 */
function routeExitsThrough(guard, target = process) {
  const handlers = {
    SIGINT: () => guard.leave('Interrupted.', 130),
    SIGQUIT: () => guard.leave('Interrupted.', 131),
    // Ctrl-Z would only pause the script, with the panel armed until it goes on.
    SIGTSTP: () => guard.leave("This can't be paused while the panel may be armed.", 148),
    SIGTERM: () => guard.leave('Terminated.', 143),
    SIGHUP: () => guard.leave('The terminal was closed.', 129),
    uncaughtException: (error) => guard.leave(`Unexpected error: ${messageOf(error)}.`, 1),
    unhandledRejection: (error) => guard.leave(`Unexpected error: ${messageOf(error)}.`, 1),
  }
  // Nobody can read the output any more, but the disarm still has to go out.
  const ignoreBrokenOutput = () => undefined
  const outputs = [target.stdout, target.stderr]

  for (const [event, handler] of Object.entries(handlers)) {
    target.on(event, handler)
  }
  for (const output of outputs) {
    output.on('error', ignoreBrokenOutput)
  }

  return () => {
    for (const [event, handler] of Object.entries(handlers)) {
      target.off(event, handler)
    }
    // The outputs keep their handler. A pipe that broke stays broken, and the
    // script still has a report to write.
  }
}

/**
 * Guard a script that can arm the panel more than once.
 *
 * Each arm gets its own guard. Ctrl-C and the like go through it only while the
 * panel can be armed, so at a prompt they still end the script at once.
 *
 * @param {object} options What createPanelGuard takes.
 * @param {NodeJS.Process} [target]
 */
function guardEachArm(options, target = process) {
  let guard = null
  let restoreExits = null

  return {
    /** Send one arm command. */
    arm(sendArm) {
      if (guard === null) {
        guard = createPanelGuard(options)
        restoreExits = routeExitsThrough(guard, target)
      }
      return guard.arm(sendArm)
    },

    /** Disarm if anything was sent. Throws if the panel never confirms, so that no other arm follows. */
    async putBack() {
      if (guard === null) {
        return
      }
      const { isDisarmed } = await guard.putBack()
      if (!isDisarmed) {
        throw new Error('The panel never confirmed the disarm, so the run stopped.')
      }
      restoreExits()
      guard = null
    },
  }
}

/** Print a warning where a person sees it, even if the output is piped into something that has ended. */
function warnOnTerminal(text) {
  process.stderr.write(text)
  if (process.stderr.isTTY) {
    return
  }
  try {
    appendFileSync('/dev/tty', text)
  } catch {
    // This run has no terminal. The exit code still says that it failed.
  }
}

module.exports = { createPanelGuard, guardEachArm, readSettledState, routeExitsThrough, warnOnTerminal }
