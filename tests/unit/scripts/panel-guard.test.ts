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
}

const { createPanelGuard, readSettledState, routeExitsThrough } = createRequire(__filename)(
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
  const guard = createPanelGuard({
    ...clock,
    sendDisarm,
    readState: () => readSettledState({ ...clock, read }),
    disarmedState: DISARMED,
    isArmAccepted: (result) => result === 'accepted',
    write: (text) => { lines.push(text) },
    warn,
    exit,
  })
  return { guard, clock, panel, later, read, sendDisarm, warn, exit, output: () => lines.join('') }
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

describe('everything that can end the process', () => {
  function createProcess() {
    return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  }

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
