/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Time each step of a WebSocket client's connection.
 *
 * Wraps the `ws` client class so every socket records when its DNS answer, TCP
 * connection, TLS handshake, the server's answer to the upgrade, and the open
 * happened, and which step it was still waiting for if the caller gave up on
 * it. The connection itself is unchanged: a caller's own `createConnection` is
 * still used, and without one the same options reach the same `net` and `tls`
 * calls that `ws` makes on its own.
 *
 * CommonJS, unlike the other script helpers: Jest can load only one ES module
 * through a dynamic import per worker, and the scrubber's tests already do.
 */

'use strict'

const net = require('node:net')
const tls = require('node:tls')

/** The steps of a client handshake, in order. */
const STEPS = ['dns', 'tcp', 'tls', 'upgrade', 'open']

/** What a socket was waiting for, by the step it had not reached. */
const WAITING_FOR = {
  dns: 'DNS answer',
  tcp: 'TCP connection',
  tls: 'TLS handshake',
  upgrade: 'answer to the upgrade',
  open: 'open',
}

/**
 * The connection `ws` makes on its own when no `createConnection` is given.
 *
 * Mirrors `ws`'s own `tlsConnect` and `netConnect`, including the server name
 * it sends for TLS, so the socket is the one `ws` would have opened.
 */
function connectAsWs(options, isSecure) {
  if (isSecure) {
    options.path = undefined
    if (!options.servername && options.servername !== '') {
      options.servername = net.isIP(options.host) ? '' : options.host
    }
    return tls.connect(options)
  }
  options.path = options.socketPath
  return net.connect(options)
}

/** Listen for each step on a socket, however it was opened. */
function watchSteps(socket, isSecure, mark) {
  if (isSecure) {
    socket.once('secureConnect', () => mark('tls'))
  }
  socket.once('lookup', (error, address) => {
    if (!error) {
      mark('dns', { remoteAddress: address })
    }
  })
  // The address actually connected to. A lookup can return several, tried in turn.
  socket.once('connect', () => mark('tcp', { remoteAddress: socket.remoteAddress ?? null }))
}

/**
 * The first step a handshake had not reached, or `null` once it opened.
 *
 * DNS and TLS are skipped where they do not apply: an address given as an IP
 * needs no lookup, and `ws://` has no TLS.
 */
function pendingStep(record) {
  for (const step of STEPS) {
    if (step === 'tls' && !record.isSecure) {
      continue
    }
    if (step === 'dns' && (record.needsLookup === false || record.steps.tcp !== undefined)
      && record.steps.dns === undefined) {
      continue
    }
    if (record.steps[step] === undefined) {
      return step
    }
  }
  return null
}

/**
 * A `ws` client class whose sockets report how their handshake went.
 *
 * @param {typeof import('ws')} WebSocketClass The real `ws` client class.
 * @param {object} hooks
 * @param {(record: object) => void} hooks.onHandshake Called once per socket,
 *   when it opens, is refused, fails, closes, or is abandoned by its caller.
 * @param {(record: object) => void} [hooks.onEnd] Called once per socket that
 *   opened, when it ends.
 * @param {(error: unknown) => string} [hooks.describeError] Turns an error into
 *   text safe to record. Defaults to the error's code or name only.
 * @param {() => number} [hooks.now] Clock, for tests.
 */
function createTimedWebSocket(WebSocketClass, hooks) {
  const {
    onHandshake,
    onEnd = () => undefined,
    describeError = (error) => String(error?.code ?? error?.name ?? 'error'),
    now = Date.now,
  } = hooks

  /** Sockets that have opened and not yet ended. */
  const live = new Set()
  let nextId = 1

  return class TimedWebSocket extends WebSocketClass {
    constructor(address, protocols, options) {
      // `ws` accepts options in place of protocols; keep that overload.
      let protocolList = protocols
      let socketOptions = options
      if (protocols !== null && typeof protocols === 'object' && !Array.isArray(protocols)) {
        socketOptions = protocols
        protocolList = undefined
      }

      const url = new URL(String(address))
      const startedAt = now()
      const record = {
        id: nextId++,
        startedAt,
        isSecure: url.protocol === 'wss:',
        needsLookup: net.isIP(url.hostname.replace(/^\[|\]$/g, '')) === 0,
        // A refresh opens its new socket while the old one is still live.
        isRefresh: live.size > 0,
        steps: {},
        remoteAddress: null,
        status: null,
        outcome: null,
        waitingFor: null,
        elapsedMs: null,
        error: null,
        frames: 0,
        lastFrameAt: null,
        openedAt: null,
        endedAt: null,
        endedBy: null,
        closeCode: null,
      }

      const mark = (step, extra = {}) => {
        if (record.steps[step] === undefined) {
          record.steps[step] = now() - startedAt
        }
        Object.assign(record, extra)
      }

      // The caller's own connector is kept, so the timing covers the connection
      // the caller would make, deadlines and all; it is only watched.
      const callerConnect = socketOptions?.createConnection
      super(address, protocolList, {
        ...socketOptions,
        createConnection: (connectOptions, ...rest) => {
          const socket = callerConnect
            ? callerConnect(connectOptions, ...rest)
            : connectAsWs(connectOptions, record.isSecure)
          watchSteps(socket, record.isSecure, mark)
          return socket
        },
      })

      this.timing = record
      this.timingHandshakeDone = false
      this.timingEnded = false
      this.timingHooks = { onHandshake, onEnd, live, now }

      this.once('upgrade', (response) => {
        mark('upgrade', { status: response.statusCode })
      })
      this.once('unexpected-response', (_request, response) => {
        record.status = response.statusCode
        this.timingFinishHandshake('refused')
      })
      this.once('open', () => {
        mark('open')
        record.openedAt = now()
        live.add(this)
        this.timingFinishHandshake('open')
      })
      this.on('message', () => {
        record.frames++
        record.lastFrameAt = now()
      })
      this.once('error', (error) => {
        record.error = describeError(error)
        this.timingFinishHandshake('error')
      })
      this.once('close', (code) => {
        this.timingFinishHandshake('closed')
        this.timingEnd('server', code)
      })
    }

    /** Report how the handshake went, once. */
    timingFinishHandshake(outcome) {
      if (this.timingHandshakeDone) {
        return
      }
      this.timingHandshakeDone = true
      const record = this.timing
      record.outcome = outcome
      record.elapsedMs = this.timingHooks.now() - record.startedAt
      // A refused upgrade was answered, so it was not waiting for anything.
      if (outcome !== 'open' && outcome !== 'refused') {
        const pending = pendingStep(record)
        record.waitingFor = pending === null ? null : WAITING_FOR[pending]
      }
      this.timingHooks.onHandshake({ ...record, steps: { ...record.steps } })
    }

    /** Report how an opened socket ended, once. */
    timingEnd(endedBy, closeCode = null) {
      if (this.timingEnded) {
        return
      }
      this.timingEnded = true
      const { live } = this.timingHooks
      const wasLive = live.delete(this)
      if (!wasLive) {
        return
      }
      const record = this.timing
      record.endedAt = this.timingHooks.now()
      record.endedBy = endedBy
      record.closeCode = closeCode
      this.timingHooks.onEnd({ ...record, steps: { ...record.steps } })
    }

    // The caller removes every listener before closing, so `close` is where a
    // socket it gives up on is noticed. The plugin closes with no arguments.
    //
    // `ws` also closes sockets itself (ws 8): it answers a close frame from the
    // server after setting `_closeFrameReceived`, closes with a code on a
    // protocol error, and terminates a socket that stops answering pings.
    close(...args) {
      if (this._closeFrameReceived === true) {
        this.timingFinishHandshake('closed')
        this.timingEnd('server', this._closeCode ?? null)
      } else if (args.length > 0 && args[0] !== undefined) {
        this.timingFinishHandshake('closed')
        this.timingEnd('ws', args[0])
      } else {
        this.timingFinishHandshake('abandoned')
        this.timingEnd('client')
      }
      return super.close(...args)
    }

    terminate(...args) {
      this.timingFinishHandshake('closed')
      this.timingEnd('ws')
      return super.terminate(...args)
    }
  }
}

/** The value at a percentile of a sorted list, or `null` for an empty one. */
function percentile(sorted, fraction) {
  if (sorted.length === 0) {
    return null
  }
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

/** p50, p95 and max of some durations, in ms. */
function spread(values) {
  const sorted = values.filter((value) => typeof value === 'number').sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted.length === 0 ? null : sorted[sorted.length - 1],
  }
}

/** How long each step itself took, from the cumulative times a record holds. */
function stepDurations(record) {
  const durations = {}
  let previous = 0
  for (const step of STEPS) {
    const at = record.steps[step]
    if (at === undefined) {
      continue
    }
    durations[step] = at - previous
    previous = at
  }
  return durations
}

/**
 * Totals and timings across a run.
 *
 * @param {object[]} handshakes Records passed to `onHandshake`.
 * @param {object[]} tokenRequests `{ isRefresh, ms, ok, reason }` per request.
 * @param {object[]} ends Records passed to `onEnd`.
 */
function summarize(handshakes, tokenRequests, ends) {
  const byOutcome = {}
  const stalls = {}
  const failures = {}
  const refusals = {}
  for (const record of handshakes) {
    const kind = record.isRefresh ? 'refresh' : 'connect'
    byOutcome[kind] ??= {}
    byOutcome[kind][record.outcome] = (byOutcome[kind][record.outcome] ?? 0) + 1
    // Given up on while still waiting: the case this probe exists to find.
    if (record.outcome === 'abandoned' && record.waitingFor) {
      stalls[record.waitingFor] = (stalls[record.waitingFor] ?? 0) + 1
    } else if ((record.outcome === 'error' || record.outcome === 'closed') && record.waitingFor) {
      failures[record.waitingFor] = (failures[record.waitingFor] ?? 0) + 1
    } else if (record.outcome === 'refused') {
      refusals[record.status] = (refusals[record.status] ?? 0) + 1
    }
  }

  const opened = handshakes.filter((record) => record.outcome === 'open')
  const steps = {}
  for (const step of STEPS) {
    steps[step] = spread(opened.map((record) => stepDurations(record)[step]))
  }

  const tokenFailures = {}
  for (const request of tokenRequests.filter((entry) => !entry.ok)) {
    tokenFailures[request.reason] = (tokenFailures[request.reason] ?? 0) + 1
  }

  const endedBy = {}
  for (const record of ends) {
    const key = record.closeCode === null ? record.endedBy : `${record.endedBy} ${record.closeCode}`
    endedBy[key] = (endedBy[key] ?? 0) + 1
  }

  return {
    handshakes: byOutcome,
    stalledWaitingFor: stalls,
    failedWaitingFor: failures,
    refusedWithStatus: refusals,
    openedStepMs: steps,
    openedTotalMs: spread(opened.map((record) => record.steps.open)),
    tokenRequestMs: spread(tokenRequests.filter((entry) => entry.ok).map((entry) => entry.ms)),
    tokenFailures,
    socketLifetimeMs: spread(ends.map((record) => record.endedAt - record.openedAt)),
    socketsEndedBy: endedBy,
  }
}

module.exports = {
  STEPS,
  WAITING_FOR,
  createTimedWebSocket,
  pendingStep,
  spread,
  stepDurations,
  summarize,
}
