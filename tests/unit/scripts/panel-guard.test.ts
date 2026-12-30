/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * This guard decides whether a script that armed a real panel leaves it armed.
 * No test here talks to a panel. The commands and the reads are stand-ins, and
 * the clock only moves when something waits.
 */

import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

interface PutBack {
  result: unknown
  isDisarmed: boolean
}

interface PanelGuard {
  arm: <T>(send: () => Promise<T>) => Promise<T>
  putBack: () => Promise<PutBack>
  leave: (reason: string, code: number) => void
}

interface Clock {
  now: () => number
  sleep: (ms: number) => Promise<void>
}

interface GuardOptions extends Clock {
  sendDisarm: () => Promise<unknown>
  readState: () => Promise<unknown>
  disarmedState: unknown
  isArmAccepted: (result: unknown) => boolean
  write: (text: string) => void
  warn: (text: string) => void
  exit: (code: number) => void
}

interface PanelRead {
  state?: number
  desiredState?: number
}

interface GuardModule {
  createPanelGuard: (options: GuardOptions) => PanelGuard
  readSettledState: (options: Clock & { read: () => Promise<PanelRead | null> }) => Promise<unknown>
  routeExitsThrough: (guard: Pick<PanelGuard, 'leave'>, target: EventEmitter) => () => void
  guardEachArm: (options: GuardOptions, target: EventEmitter) => Pick<PanelGuard, 'arm'> & { putBack: () => Promise<void> }
}

const { createPanelGuard, guardEachArm, readSettledState, routeExitsThrough } = createRequire(__filename)(
  '../../../scripts/lib/panel-guard.cjs',
) as GuardModule

const DISARMED = 1
const ARMED_STAY = 2

/** A promise that the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((onResolve) => { resolve = onResolve })
  return { promise, resolve }
}

/** Let every callback that is ready run. */
const flush = () => new Promise((resolve) => { setImmediate(resolve) })

/** A clock that jumps ahead by whatever anybody waits. */
function createClock() {
  let time = 1_000_000
  return {
    now: () => time,
    sleep: (ms: number) => {
      time += ms
      return Promise.resolve()
    },
  }
}

/** A panel that does what the test tells it to, at the time the test gives. */
function setUp({ clock = createClock() } = {}) {
  const startedAt = clock.now()
  const panel: PanelRead = { state: DISARMED, desiredState: DISARMED }
  const later: { atMs: number; change: PanelRead }[] = []
  const read = jest.fn<Promise<PanelRead | null>, []>().mockImplementation(() => {
    while (later[0] && clock.now() - startedAt >= later[0].atMs) {
      Object.assign(panel, later.shift()?.change)
    }
    return Promise.resolve({ ...panel })
  })
  const sendDisarm = jest.fn<Promise<unknown>, []>().mockImplementation(() => {
    Object.assign(panel, { state: DISARMED, desiredState: DISARMED })
    return Promise.resolve({ status: 200 })
  })
  const exit = jest.fn<void, [number]>()
  const lines: string[] = []
  const warn = jest.fn<void, [string]>()
  const options: GuardOptions = {
    ...clock,
    sendDisarm,
    readState: () => readSettledState({ ...clock, read }),
    disarmedState: DISARMED,
    isArmAccepted: (result) => result === 'accepted',
    write: (text) => { lines.push(text) },
    warn,
    exit,
  }
  return { guard: createPanelGuard(options), options, clock, panel, later, read, sendDisarm, warn, exit, output: () => lines.join('') }
}

describe('panel guard', () => {
  it('does not exit while the disarm is still running, however often Ctrl-C is pressed', async () => {
    const { guard, sendDisarm, exit, output } = setUp()
    const disarm = deferred<unknown>()
    sendDisarm.mockReturnValueOnce(disarm.promise)

    guard.leave('Interrupted.', 130)
    await flush()
    guard.leave('Interrupted.', 130)
    guard.leave('Interrupted.', 130)
    await flush()

    expect(exit).not.toHaveBeenCalled()
    expect(output()).toContain('Already disarming; waiting for it to finish.')

    disarm.resolve({ status: 200 })
    await flush()

    expect(sendDisarm).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(130)
  })

  it('does not exit on Ctrl-C during the disarm at the normal end of a run', async () => {
    const { guard, sendDisarm, exit } = setUp()
    const disarm = deferred<unknown>()
    sendDisarm.mockReturnValueOnce(disarm.promise)

    const end = guard.putBack()
    await flush()
    guard.leave('Interrupted.', 130)
    await flush()
    expect(exit).not.toHaveBeenCalled()

    disarm.resolve({ status: 200 })
    await expect(end).resolves.toEqual({ result: { status: 200 }, isDisarmed: true })
    expect(sendDisarm).toHaveBeenCalledTimes(1)
  })

  it('sends the disarm only after the arm request was answered', async () => {
    const { guard, sendDisarm } = setUp()
    const arm = deferred<string>()

    const armed = guard.arm(() => arm.promise)
    guard.leave('Interrupted.', 130)
    await flush()
    expect(sendDisarm).not.toHaveBeenCalled()

    arm.resolve('accepted')
    await expect(armed).resolves.toBe('accepted')
    await flush()
    expect(sendDisarm).toHaveBeenCalledTimes(1)
  })

  it('disarms again when an arm request that failed reaches the panel late', async () => {
    const { guard, panel, later, sendDisarm } = setUp()
    later.push({ atMs: 50_000, change: { state: ARMED_STAY, desiredState: ARMED_STAY } })

    await expect(guard.arm(() => Promise.reject(new Error('timed out')))).rejects.toThrow('timed out')
    await expect(guard.putBack()).resolves.toMatchObject({ isDisarmed: true })

    expect(later).toHaveLength(0)
    expect(panel.state).toBe(DISARMED)
    expect(sendDisarm).toHaveBeenCalledTimes(2)
  })

  it('does not wait for a late arm when the panel took the command', async () => {
    const { guard, clock } = setUp()
    const startedAt = clock.now()

    await guard.arm(() => Promise.resolve('accepted'))
    await guard.putBack()

    expect(clock.now() - startedAt).toBeLessThan(20_000)
  })

  it('does not take a panel that is still counting down for a disarmed one', async () => {
    const { guard, panel, later, sendDisarm } = setUp()
    await guard.arm(() => Promise.resolve('accepted'))
    Object.assign(panel, { state: DISARMED, desiredState: ARMED_STAY })
    later.push({ atMs: 40_000, change: { state: ARMED_STAY } })
    sendDisarm.mockRejectedValueOnce(new Error('refused'))

    await expect(guard.putBack()).resolves.toMatchObject({ isDisarmed: true })

    expect(later).toHaveLength(0)
    expect(panel.state).toBe(DISARMED)
    expect(sendDisarm).toHaveBeenCalledTimes(2)
  })

  it('says so loudly when the panel never confirms, and exits with an error', async () => {
    const { guard, read, sendDisarm, warn, exit, output } = setUp()
    sendDisarm.mockRejectedValue(new Error('no network'))
    // One good read, and then the connection is gone.
    read.mockResolvedValueOnce({ state: DISARMED }).mockRejectedValue(new Error('no network'))

    guard.leave('Interrupted.', 130)
    await flush()

    expect(sendDisarm).toHaveBeenCalledTimes(3)
    expect(output()).toContain('disarm attempt 1 failed: no network')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('COULD NOT DISARM. THE PANEL MAY STILL BE ARMED.'))
    expect(exit).toHaveBeenCalledWith(1)
  })
})

describe('a client whose waits do not keep Node running', () => {
  it('still disarms before the process ends', () => {
    const script = `
      const { createPanelGuard } = require(process.argv[1])
      const wait = (ms) => new Promise((done) => { setTimeout(done, ms).unref() })
      let state = 2
      const guard = createPanelGuard({
        sendDisarm: async () => { await wait(20); state = 1 },
        readState: async () => { await wait(20); return state },
        disarmedState: 1,
        isArmAccepted: () => true,
        write: () => undefined,
        exit: () => undefined,
      })
      guard.arm(() => wait(20))
        .then(() => wait(20))
        .then(() => guard.putBack())
        .then(({ isDisarmed }) => console.log(isDisarmed ? 'disarmed' : 'armed'))
    `
    const guardPath = createRequire(__filename).resolve('../../../scripts/lib/panel-guard.cjs')
    const result = spawnSync(process.execPath, ['-e', script, guardPath], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { PATH: process.env.PATH },
    })

    expect(result.stderr).toBe('')
    expect(result.stdout.trim()).toBe('disarmed')
    // It also has to end by itself afterwards, and not wait for the timeout.
    expect(result.status).toBe(0)
  })
})

describe('reading the panel until it settles', () => {
  it('gives no answer when the panel is still changing at the deadline', async () => {
    const clock = createClock()
    let reads = 0
    const read = () => {
      reads += 1
      return Promise.resolve({ state: Math.floor(reads / 2) % 2 === 0 ? DISARMED : ARMED_STAY })
    }

    await expect(readSettledState({ ...clock, read })).resolves.toBeUndefined()
    expect(reads).toBeGreaterThan(10)
  })
})

/** Stands in for `process`, so that a test can send it a signal. */
function createProcess() {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
}

describe('everything that can end the process', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGQUIT', 131],
    ['SIGTSTP', 148],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['uncaughtException', 1],
    ['unhandledRejection', 1],
  ])('sends %s through the disarm', (event, code) => {
    const target = createProcess()
    const leave = jest.fn<void, [string, number]>()

    const restore = routeExitsThrough({ leave }, target)
    target.emit(event, new Error('example'))
    expect(leave).toHaveBeenCalledWith(expect.any(String), code)

    restore()
    expect(target.listenerCount(event)).toBe(0)
  })

  it('survives an output that has gone away', () => {
    const target = createProcess()
    routeExitsThrough({ leave: jest.fn() }, target)

    expect(() => target.stdout.emit('error', new Error('EPIPE'))).not.toThrow()
    expect(() => target.stderr.emit('error', new Error('EPIPE'))).not.toThrow()
  })
})

describe('a script that arms more than once', () => {
  it('sends nothing, and leaves Ctrl-C alone, when nothing was armed', async () => {
    const { options, sendDisarm } = setUp()
    const target = createProcess()

    await guardEachArm(options, target).putBack()

    expect(sendDisarm).not.toHaveBeenCalled()
    expect(target.listenerCount('SIGINT')).toBe(0)
  })

  it('disarms after every arm, and guards Ctrl-C only in between', async () => {
    const { options, sendDisarm } = setUp()
    const target = createProcess()
    const panel = guardEachArm(options, target)

    for (const count of [1, 2]) {
      await panel.arm(() => Promise.resolve('accepted'))
      expect(target.listenerCount('SIGINT')).toBe(1)

      await panel.putBack()
      expect(sendDisarm).toHaveBeenCalledTimes(count)
      expect(target.listenerCount('SIGINT')).toBe(0)
    }
  })

  it('disarms before it exits when Ctrl-C comes while the panel is armed', async () => {
    const { options, sendDisarm, exit } = setUp()
    const target = createProcess()
    await guardEachArm(options, target).arm(() => Promise.resolve('accepted'))

    target.emit('SIGINT')
    expect(exit).not.toHaveBeenCalled()
    await flush()

    expect(sendDisarm).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(130)
  })

  it('stops the run when the panel never confirms the disarm', async () => {
    const { options, read, sendDisarm, warn } = setUp()
    const panel = guardEachArm(options, createProcess())
    await panel.arm(() => Promise.resolve('accepted'))
    read.mockResolvedValue({ state: ARMED_STAY })

    await expect(panel.putBack()).rejects.toThrow('never confirmed')
    // The cleanup at the end of the script asks again. It gets the same answer.
    await expect(panel.putBack()).rejects.toThrow('never confirmed')

    expect(sendDisarm).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
