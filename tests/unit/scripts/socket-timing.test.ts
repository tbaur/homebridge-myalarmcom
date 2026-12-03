/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The refresh probe reports which step of a WebSocket connection stalled. A
 * wrong answer there sends the next fix after the wrong step, so the timed
 * socket is checked against local servers that stall, refuse and close in
 * each way the probe has to tell apart. TLS is not covered here: it needs a
 * certificate, and the step it adds is recorded the same way as the others.
 */

import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import nock from 'nock'
import WebSocket, { WebSocketServer } from 'ws'


interface TimingRecord {
  isRefresh: boolean
  steps: Partial<Record<'dns' | 'tcp' | 'tls' | 'upgrade' | 'open', number>>
  outcome: string | null
  waitingFor: string | null
  status: number | null
  endedBy: string | null
  closeCode: number | null
  openedAt: number | null
  endedAt: number | null
}

interface TimedSocket extends WebSocket {
  timing: TimingRecord
}

interface TimingModule {
  createTimedWebSocket: (
    WebSocketClass: typeof WebSocket,
    hooks: { onHandshake: (record: TimingRecord) => void, onEnd?: (record: TimingRecord) => void },
  ) => new (address: string) => TimedSocket
  summarize: (handshakes: object[], tokenRequests: object[], ends: object[]) => Record<string, unknown>
  pendingStep: (record: Pick<TimingRecord, 'steps'> & { isSecure: boolean }) => string | null
}

/**
 * Loaded with Node's own `require`. The module is CommonJS, and Jest's module
 * system can load only one ES module per worker through a dynamic import.
 */
const timing = createRequire(__filename)('../../../scripts/lib/socket-timing.cjs') as TimingModule

beforeAll(() => {
  // Local servers only; the shared setup refuses every other connection.
  nock.enableNetConnect(/^(localhost|127\.0\.0\.1)(:\d+)?$/)
})

afterAll(() => {
  nock.disableNetConnect()
})

/** Resolve once a condition holds, checking every few milliseconds. */
async function until(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function portOf(server: HttpServer | NetServer | WebSocketServer): number {
  return (server.address() as AddressInfo).port
}

describe('timed WebSocket', () => {
  let handshakes: TimingRecord[]
  let ends: TimingRecord[]
  let TimedWebSocket: new (address: string) => TimedSocket
  const sockets: TimedSocket[] = []
  const closers: (() => Promise<void>)[] = []

  beforeEach(() => {
    handshakes = []
    ends = []
    TimedWebSocket = timing.createTimedWebSocket(WebSocket, {
      onHandshake: (record) => handshakes.push(record),
      onEnd: (record) => ends.push(record),
    })
  })

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.removeAllListeners()
      socket.on('error', () => undefined)
      socket.terminate()
    }
    for (const close of closers.splice(0)) {
      await close()
    }
  })

  function open(address: string): TimedSocket {
    const socket = new TimedWebSocket(address)
    socket.on('error', () => undefined)
    sockets.push(socket)
    return socket
  }

  async function startWebSocketServer(): Promise<WebSocketServer> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    closers.push(() => new Promise((resolve) => {
      for (const client of server.clients) {
        client.terminate()
      }
      server.close(() => resolve())
    }))
    return server
  }

  it('records every step of a connection that opens', async () => {
    const server = await startWebSocketServer()

    open(`ws://localhost:${portOf(server)}`)
    await until(() => handshakes.length === 1, 'the handshake')

    const [record] = handshakes
    expect(record?.outcome).toBe('open')
    expect(record?.isRefresh).toBe(false)
    expect(Object.keys(record?.steps ?? {})).toEqual(['dns', 'tcp', 'upgrade', 'open'])
  })

  it('marks a connection made while another is open as a refresh', async () => {
    const server = await startWebSocketServer()
    open(`ws://localhost:${portOf(server)}`)
    await until(() => handshakes.length === 1, 'the first handshake')

    open(`ws://localhost:${portOf(server)}`)
    await until(() => handshakes.length === 2, 'the second handshake')

    expect(handshakes.map((record) => record.isRefresh)).toEqual([false, true])
  })

  // The case the probe exists for: the server takes the connection and never answers.
  it('says it was waiting for the answer to the upgrade when given up on there', async () => {
    const held: Socket[] = []
    const server = createNetServer((socket) => held.push(socket))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    closers.push(() => new Promise((resolve) => {
      held.forEach((socket) => socket.destroy())
      server.close(() => resolve())
    }))

    const socket = open(`ws://localhost:${portOf(server)}`)
    await until(() => socket.timing.steps.tcp !== undefined, 'the TCP connection')
    socket.close()

    expect(handshakes).toHaveLength(1)
    expect(handshakes[0]?.outcome).toBe('abandoned')
    expect(handshakes[0]?.waitingFor).toBe('answer to the upgrade')
    // It never opened, so it is not counted as a socket that ended.
    expect(ends).toEqual([])
  })

  it('records the status when the upgrade is refused', async () => {
    const server: HttpServer = createHttpServer((_request, response) => {
      response.writeHead(401).end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    closers.push(() => new Promise((resolve) => server.close(() => resolve())))

    open(`ws://localhost:${portOf(server)}`)
    await until(() => handshakes.length === 1, 'the refusal')

    expect(handshakes[0]?.outcome).toBe('refused')
    expect(handshakes[0]?.status).toBe(401)
  })

  it('reports an opened socket that the server closes, with its code', async () => {
    const server = await startWebSocketServer()
    server.on('connection', (client) => setTimeout(() => client.close(1001), 20))

    open(`ws://localhost:${portOf(server)}`)
    await until(() => ends.length === 1, 'the server close')

    expect(ends[0]?.endedBy).toBe('server')
    expect(ends[0]?.closeCode).toBe(1001)
  })

  // The plugin removes every listener before it closes a socket it is done with.
  it('reports an opened socket the caller closes, even with its listeners removed', async () => {
    const server = await startWebSocketServer()
    const socket = open(`ws://localhost:${portOf(server)}`)
    await until(() => handshakes.length === 1, 'the handshake')

    socket.removeAllListeners()
    socket.on('error', () => undefined)
    socket.close()

    expect(ends).toHaveLength(1)
    expect(ends[0]?.endedBy).toBe('client')
  })
})

describe('pendingStep', () => {
  it('skips the DNS step for an address that needed no lookup', () => {
    expect(timing.pendingStep({ isSecure: false, steps: { tcp: 5 } })).toBe('upgrade')
  })

  it('waits for TLS on a secure connection that has only connected', () => {
    expect(timing.pendingStep({ isSecure: true, steps: { dns: 1, tcp: 5 } })).toBe('tls')
  })

  it('is null once the socket has opened', () => {
    expect(timing.pendingStep({ isSecure: true, steps: { dns: 1, tcp: 5, tls: 9, upgrade: 20, open: 21 } })).toBeNull()
  })
})

describe('summarize', () => {
  it('counts outcomes by kind, stalls by step, and times each step on its own', () => {
    const opened = (isRefresh: boolean, open: number) => ({
      isRefresh,
      outcome: 'open',
      steps: { dns: 2, tcp: 42, tls: 132, upgrade: open - 1, open },
    })
    const handshakes = [
      opened(false, 300),
      opened(true, 500),
      { isRefresh: true, outcome: 'abandoned', waitingFor: 'answer to the upgrade', steps: { dns: 2, tcp: 40, tls: 130 } },
    ]
    const tokenRequests = [
      { ms: 300, ok: true },
      { ms: 10_000, ok: false, reason: 'request timed out' },
    ]
    const ends = [{ endedBy: 'client', closeCode: null, openedAt: 0, endedAt: 200_000 }]

    expect(timing.summarize(handshakes, tokenRequests, ends)).toEqual(expect.objectContaining({
      handshakes: { connect: { open: 1 }, refresh: { open: 1, abandoned: 1 } },
      stalledWaitingFor: { 'answer to the upgrade': 1 },
      tokenFailures: { 'request timed out': 1 },
      socketsEndedBy: { client: 1 },
      openedStepMs: expect.objectContaining({
        tcp: { count: 2, p50: 40, p95: 40, max: 40 },
        upgrade: { count: 2, p50: 167, p95: 367, max: 367 },
      }),
    }))
  })
})
