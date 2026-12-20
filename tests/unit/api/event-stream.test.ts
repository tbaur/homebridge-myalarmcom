/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The `ws` module is replaced with an emitter the test drives by hand, so
 * frames, closes, and upgrade rejections can be delivered on demand without a
 * server. The stream is only ever a hint that a device changed, so the
 * assertions are about which resource id comes out, not about event payloads.
 */

import type { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { EventStream, formatDuration, type AlarmComEvent } from '../../../src/api/event-stream'
import { CircuitBreakerError, ConnectionNoAnswerError, ForbiddenError, TimeoutError } from '../../../src/errors'
import type { EventStreamTokenRequest } from '../../../src/types/alarm'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_WEBSOCKET_ENDPOINT,
  MAX_API_RETRY_ATTEMPTS,
  WEBSOCKET_HANDSHAKE_TIMEOUT_MS,
  WEBSOCKET_MAX_FAILURES,
  WEBSOCKET_NO_ANSWER_RETRIES,
  WEBSOCKET_NO_ANSWER_RETRY_MS,
  WEBSOCKET_RECONNECT_BASE_MS,
  WEBSOCKET_RECOVERY_INTERVAL_MS,
  WEBSOCKET_RECONNECT_MAX_MS,
  WEBSOCKET_REFRESH_INTERVAL_MS,
  WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS,
  WEBSOCKET_TOKEN_LIFETIME_MS,
  WEBSOCKET_TOKEN_REUSE_MS,
} from '../../../src/settings'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'
import eventsFixture from '../../fixtures/events.json'
import { fixtureAt } from '../../helpers/fixtures'

jest.mock('ws', () => {
  const { EventEmitter: NodeEventEmitter } = jest.requireActual<typeof import('node:events')>('node:events')

  class MockWebSocket extends NodeEventEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    static readonly instances: MockWebSocket[] = []

    readyState = MockWebSocket.CONNECTING
    closeCount = 0

    constructor(readonly url: string, readonly options?: { createConnection?: unknown }) {
      super()
      MockWebSocket.instances.push(this)
    }

    close(): void {
      this.closeCount++
      // Mirror ws abortHandshake: closing while CONNECTING emits
      // 'WebSocket was closed before the connection was established'.
      // Real ws does this on nextTick; emit here synchronously so tests catch
      // a missing error sink without flushing the event loop.
      const wasConnecting = this.readyState === MockWebSocket.CONNECTING
      if (wasConnecting) {
        this.emit(
          'error',
          new Error('WebSocket was closed before the connection was established'),
        )
      }
      this.readyState = MockWebSocket.CLOSED
      // ws follows the aborted handshake's error with a close.
      if (wasConnecting) {
        this.emit('close', 1006)
      }
    }
  }

  return MockWebSocket
})

interface MockSocket extends EventEmitter {
  url: string
  readyState: number
  closeCount: number
  options?: { createConnection?: unknown }
}

const MockWebSocket = WebSocket as unknown as {
  CONNECTING: number
  OPEN: number
  CLOSING: number
  CLOSED: number
  instances: MockSocket[]
}

const fixtureEvents = eventsFixture.events as AlarmComEvent[]
const signInEvent = fixtureAt(fixtureEvents, 0, 'events')
const deviceEvent = fixtureAt(fixtureEvents, 1, 'events')

describe('EventStream', () => {
  let log: RecordingLogger
  let requestToken: jest.Mock
  let onDeviceEvent: jest.Mock
  let onUnavailable: jest.Mock
  let stream: EventStream

  function createStream(): EventStream {
    return new EventStream({
      log,
      requestToken: requestToken,
      onDeviceEvent: onDeviceEvent,
      onUnavailable: onUnavailable,
    })
  }

  /** The socket the stream most recently opened. */
  function currentSocket(): MockSocket {
    const socket = MockWebSocket.instances[MockWebSocket.instances.length - 1]
    if (!socket) {
      throw new Error('The stream never opened a socket')
    }
    return socket
  }

  /** Let `requestToken` resolve and the WebSocket constructor run. */
  async function flushConnect(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
  }

  /**
   * Start the stream and complete the first handshake.
   *
   * `start()` waits for open/close, and for the quick retries after a
   * connection no server answered, so platform startup can log Ready last;
   * tests must drive that handshake explicitly.
   */
  async function startOpen(): Promise<MockSocket> {
    const pending = stream.start()
    await flushConnect()
    const socket = currentSocket()
    socket.readyState = MockWebSocket.OPEN
    socket.emit('open')
    await pending
    return socket
  }

  /** Start far enough to create a socket, without completing the handshake. */
  async function startPending(): Promise<{ pending: Promise<void>, socket: MockSocket }> {
    const pending = stream.start()
    await flushConnect()
    return { pending, socket: currentSocket() }
  }

  /** Advance reconnect backoff and complete the next handshake. */
  async function openAfterReconnect(delayMs: number): Promise<MockSocket> {
    await jest.advanceTimersByTimeAsync(delayMs)
    await flushConnect()

    // A long advance can also expire the new connect's handshake timer, which
    // disposes that socket and arms another reconnect. Keep following until a
    // live socket is ready to open.
    for (let attempt = 0; attempt < 4; attempt++) {
      await flushConnect()
      const socket = MockWebSocket.instances.at(-1)
      if (socket && socket.closeCount === 0) {
        socket.readyState = MockWebSocket.OPEN
        socket.emit('open')
        return socket
      }
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
    }

    throw new Error('The stream never opened a socket after reconnect')
  }

  beforeEach(() => {
    jest.useFakeTimers()
    MockWebSocket.instances.length = 0
    log = createRecordingLogger()
    requestToken = jest.fn().mockResolvedValue({ token: 'stream-token' })
    onDeviceEvent = jest.fn()
    onUnavailable = jest.fn()
    stream = createStream()
  })

  afterEach(() => {
    stream.stop()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('connecting', () => {
    it('opens the endpoint Alarm.com named, carrying the token', async () => {
      requestToken.mockResolvedValue({ token: 'stream-token', endpoint: 'wss://webskt-eu.alarm.com:8443' })

      await startOpen()

      expect(currentSocket().url).toBe('wss://webskt-eu.alarm.com:8443?auth=stream-token')
    })

    /**
     * The endpoint is server-controlled and the token is appended to it, so
     * whoever controls that field would otherwise choose where a live
     * credential for a security system is sent. Anything that is not TLS on an
     * Alarm.com host is refused in favour of the known-good default.
     */
    describe('refusing an endpoint it should not send the token to', () => {
      it.each([
        ['a foreign host', 'wss://attacker.example:8443'],
        ['plaintext websockets', 'ws://webskt.alarm.com:8443'],
        ['a lookalike domain', 'wss://webskt.alarm.com.attacker.example'],
        ['a non-websocket scheme', 'https://webskt.alarm.com'],
        ['something unparseable', 'not-a-url'],
      ])('ignores %s and uses the default instead', async (_label, endpoint) => {
        requestToken.mockResolvedValue({ token: 'stream-token', endpoint })

        await startOpen()

        expect(currentSocket().url).toBe(`${DEFAULT_WEBSOCKET_ENDPOINT}?auth=stream-token`)
        expect(messagesAt(log, 'warn').join('\n')).toMatch(/WebSocket endpoint/)
      })

      it('accepts the canonical host itself, not only its subdomains', async () => {
        requestToken.mockResolvedValue({ token: 'stream-token', endpoint: 'wss://alarm.com:8443' })

        await startOpen()

        expect(currentSocket().url).toBe('wss://alarm.com:8443?auth=stream-token')
      })
    })

    it('falls back to the default endpoint when none was supplied', async () => {
      await startOpen()

      expect(currentSocket().url).toBe(`${DEFAULT_WEBSOCKET_ENDPOINT}?auth=stream-token`)
    })

    it('appends the token verbatim, since it already carries its own separators', async () => {
      requestToken.mockResolvedValue({ token: 'id%3D42&sig%3Dabc' })

      await startOpen()

      expect(currentSocket().url).toBe(`${DEFAULT_WEBSOCKET_ENDPOINT}?auth=id%3D42&sig%3Dabc`)
    })

    it('reports itself connected only once the socket is open', async () => {
      const { pending, socket } = await startPending()
      expect(stream.isConnected).toBe(false)

      socket.readyState = MockWebSocket.OPEN
      expect(stream.isConnected).toBe(true)
      socket.emit('open')
      await pending
    })

    it('logs a drop, the reconnect it schedules, and the connection that ends it', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()

      expect(messagesAt(log, 'info')).toEqual(['WebSocket authenticated and ready'])

      await jest.advanceTimersByTimeAsync(100_000)
      currentSocket().emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      // Every step of a drop is shown, so the failure and the recovery pair up.
      expect(messagesAt(log, 'info')).toEqual([
        'WebSocket authenticated and ready',
        'WebSocket closed: 1006 (connection dropped) after 1m 40s',
        'WebSocket reconnecting in 5s (1/5)',
        'WebSocket authenticated and ready',
      ])
    })

    /**
     * Alarm.com can accept the upgrade and close the socket at once. Forgetting
     * failures at open would hold that loop at its first reconnect, so it would
     * never give up and would log every round.
     */
    it('gives up on a socket that Alarm.com accepts and closes at once', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()

      for (let failure = 1; failure <= WEBSOCKET_MAX_FAILURES; failure++) {
        currentSocket().emit('close', 1008)
        await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS * 2 ** (failure - 1))
      }
      currentSocket().emit('close', 1008)

      expect(onUnavailable).toHaveBeenCalledTimes(1)
      expect(messagesAt(log, 'warn')).toEqual([
        'WebSocket unavailable after 5 attempts: trying again in 15 minutes',
      ])
      expect(messagesAt(log, 'info').filter((message) => (
        message.startsWith('WebSocket reconnecting in')
      ))).toHaveLength(WEBSOCKET_MAX_FAILURES)

      // A recovery cycle that goes the same way shows only its first open.
      const infoBefore = messagesAt(log, 'info').length
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECOVERY_INTERVAL_MS)
      await flushConnect()
      const retried = currentSocket()
      retried.readyState = MockWebSocket.OPEN
      retried.emit('open')
      retried.emit('close', 1008)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      expect(messagesAt(log, 'info').slice(infoBefore)).toEqual(['WebSocket authenticated and ready'])
    })

    it('starts counting again once a connection has lasted', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      currentSocket().emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      await jest.advanceTimersByTimeAsync(60_000)
      currentSocket().emit('close', 1006)

      expect(messagesAt(log, 'info').filter((message) => (
        message.startsWith('WebSocket reconnecting in')
      ))).toEqual(['WebSocket reconnecting in 5s (1/5)', 'WebSocket reconnecting in 5s (1/5)'])
    })

    // A refresh replaces the socket every few minutes without interrupting push.
    it('counts a drop from when push came up, not from the last refresh', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()
      await openAfterReconnect(WEBSOCKET_REFRESH_INTERVAL_MS)
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')

      await jest.advanceTimersByTimeAsync(37_000)
      currentSocket().emit('close', 1006)

      // Up since the start: the 3.5-minute refresh, then 37 seconds more.
      expect(messagesAt(log, 'info')).toContain('WebSocket closed: 1006 (connection dropped) after 4m 7s')
    })

    it('counts the next drop from the reconnect that ended the last one', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      await jest.advanceTimersByTimeAsync(100_000)
      currentSocket().emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      await jest.advanceTimersByTimeAsync(50_000)
      currentSocket().emit('close', 1006)

      expect(messagesAt(log, 'info').filter((message) => message.startsWith('WebSocket closed'))).toEqual([
        'WebSocket closed: 1006 (connection dropped) after 1m 40s',
        'WebSocket closed: 1006 (connection dropped) after 50s',
      ])
    })

    // Push was not up between the drop and this attempt, so there is nothing to count.
    it('gives no duration for a reconnect attempt that never opened', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      await jest.advanceTimersByTimeAsync(100_000)
      currentSocket().emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      currentSocket().emit('unexpected-response', {}, { statusCode: 503 })

      expect(messagesAt(log, 'info').filter((message) => message.startsWith('WebSocket closed'))).toEqual([
        'WebSocket closed: 1006 (connection dropped) after 1m 40s',
        'WebSocket closed: 1006 (connection dropped)',
      ])
    })

    it('counts from the reconnect after a token ran out', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      requestToken.mockRejectedValue(new Error('token endpoint down'))
      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS)
      expect(messagesAt(log, 'warn')).toContain('WebSocket token expired: reconnecting')

      requestToken.mockResolvedValue({ token: 'stream-token' })
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      await jest.advanceTimersByTimeAsync(20_000)
      currentSocket().emit('close', 1006)

      expect(messagesAt(log, 'info')).toContain('WebSocket closed: 1006 (connection dropped) after 20s')
    })

    it('counts from a fresh start, not from before a stop', async () => {
      await startOpen()
      await jest.advanceTimersByTimeAsync(60_000)
      stream.stop()

      await startOpen()
      await jest.advanceTimersByTimeAsync(10_000)
      currentSocket().emit('close', 1006)

      expect(messagesAt(log, 'info')).toContain('WebSocket closed: 1006 (connection dropped) after 10s')
    })

    it('says when the remote closed the connection normally', async () => {
      await startOpen()

      currentSocket().emit('close', 1000)

      expect(messagesAt(log, 'info')).toContain('WebSocket closed normally by remote after 0s')
    })

    it('abandons a hung handshake and schedules a reconnect', async () => {
      const { pending, socket } = await startPending()
      expect(socket.readyState).toBe(MockWebSocket.CONNECTING)

      // ws emits 'error' synchronously when close() aborts a CONNECTING
      // handshake. Disposing without an error sink used to crash the process.
      await expect(
        jest.advanceTimersByTimeAsync(WEBSOCKET_HANDSHAKE_TIMEOUT_MS),
      ).resolves.toBeUndefined()
      await pending

      expect(messagesAt(log, 'error')).toEqual(['WebSocket connection timeout'])
      expect(socket.closeCount).toBe(1)
      expect(socket.readyState).toBe(MockWebSocket.CLOSED)
      expect(stream.isConnected).toBe(false)

      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      expect(messagesAt(log, 'info')).toContain('WebSocket authenticated and ready')
    })

    it('can replace a still-connecting socket without crashing', async () => {
      const { pending: firstHandshake, socket: firstSocket } = await startPending()
      expect(firstSocket.readyState).toBe(MockWebSocket.CONNECTING)

      // A second start() disposes the in-flight CONNECTING socket before opening
      // another — the same abortHandshake error path as a handshake timeout.
      const secondStart = stream.start()
      await flushConnect()

      expect(firstSocket.closeCount).toBe(1)
      expect(firstSocket.readyState).toBe(MockWebSocket.CLOSED)

      const secondSocket = currentSocket()
      expect(secondSocket).not.toBe(firstSocket)
      secondSocket.readyState = MockWebSocket.OPEN
      secondSocket.emit('open')
      await secondStart
      await firstHandshake

      expect(stream.isConnected).toBe(true)
    })
  })

  describe('incoming frames', () => {
    beforeEach(async () => {
      await startOpen()
    })

    it('turns a device frame into the resource id built from the unit and device', () => {
      currentSocket().emit('message', JSON.stringify(deviceEvent))

      expect(onDeviceEvent).toHaveBeenCalledTimes(1)
      expect(onDeviceEvent).toHaveBeenCalledWith('1234567-2', deviceEvent)
    })

    it('ignores a user sign-in, which carries no device state', () => {
      expect(signInEvent.EventType).toBe(55)

      currentSocket().emit('message', JSON.stringify(signInEvent))

      expect(onDeviceEvent).not.toHaveBeenCalled()
    })

    it('discards an unparseable frame without throwing', () => {
      expect(() => currentSocket().emit('message', 'not json at all {')).not.toThrow()
      expect(onDeviceEvent).not.toHaveBeenCalled()
      expect(messagesAt(log, 'debug')).toContain('Failed to parse WebSocket message; discarding it')
    })

    it('ignores a frame that names no device', () => {
      currentSocket().emit('message', JSON.stringify({ EventType: 100, UnitId: 1234567 }))
      currentSocket().emit('message', JSON.stringify({ EventType: 100, DeviceId: 2 }))
      currentSocket().emit('message', 'null')

      expect(onDeviceEvent).not.toHaveBeenCalled()
    })

    it('accepts a frame delivered as a Buffer', () => {
      currentSocket().emit('message', Buffer.from(JSON.stringify(deviceEvent)))

      expect(onDeviceEvent).toHaveBeenCalledWith('1234567-2', deviceEvent)
    })

    it('never logs the raw extra-data query string, which can carry account detail', () => {
      currentSocket().emit('message', JSON.stringify({
        ...deviceEvent,
        QstringForExtraData: 'accountEmail=user%40example.com',
      }))

      expect(messagesAt(log, 'debug').join('\n')).not.toContain('accountEmail')
    })
  })

  describe('losing the connection', () => {
    it('reconnects after a backoff when the socket closes', async () => {
      await startOpen()

      currentSocket().emit('close', 1006)
      expect(requestToken).toHaveBeenCalledTimes(1)

      await openAfterReconnect(10_000)

      expect(requestToken).toHaveBeenCalledTimes(2)
      expect(MockWebSocket.instances).toHaveLength(2)
    })

    it('gives up and asks the caller to fall back to polling', async () => {
      requestToken.mockRejectedValue(new Error('no token for you'))

      await stream.start()
      for (let attempt = 0; attempt < 20 && onUnavailable.mock.calls.length === 0; attempt++) {
        await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_MAX_MS)
      }

      expect(onUnavailable).toHaveBeenCalledTimes(1)
      expect(messagesAt(log, 'warn')).toEqual([
        'WebSocket unavailable after 5 attempts: trying again in 15 minutes',
      ])
    })

    it('says so once per outage, not on every recovery cycle', async () => {
      requestToken.mockRejectedValue(new Error('no token for you'))

      await stream.start()
      await jest.advanceTimersByTimeAsync(60 * 60_000)

      // An hour of failed recovery cycles: one give-up line, and the attempts
      // after it at debug.
      expect(messagesAt(log, 'warn')).toEqual([
        'WebSocket unavailable after 5 attempts: trying again in 15 minutes',
      ])
      expect(messagesAt(log, 'error')).toHaveLength(6)
      expect(messagesAt(log, 'info')).toHaveLength(5)
      expect(messagesAt(log, 'debug').filter((message) => (
        message === 'WebSocket unavailable after 5 attempts: trying again in 15 minutes'
      )).length).toBeGreaterThan(1)
    })

    it('retries the stream after giving up, once the recovery interval elapses', async () => {
      requestToken.mockRejectedValue(new Error('no token for you'))

      await stream.start()
      for (let attempt = 0; attempt < 20 && onUnavailable.mock.calls.length === 0; attempt++) {
        await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_MAX_MS)
      }
      expect(onUnavailable).toHaveBeenCalledTimes(1)

      requestToken.mockResolvedValue({ token: 'stream-token' })

      // Step only to the recovery timer. A bulk advance of the full recovery
      // interval would also expire the new handshake and burn another give-up.
      for (let step = 0; step < 50; step++) {
        await jest.advanceTimersToNextTimerAsync()
        await flushConnect()
        if (messagesAt(log, 'debug').includes('WebSocket retrying after giving up')) {
          break
        }
      }

      const recovered = currentSocket()
      expect(recovered.closeCount).toBe(0)
      recovered.readyState = MockWebSocket.OPEN
      recovered.emit('open')
      await flushConnect()

      expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket authenticated and ready')
      expect(stream.isConnected).toBe(true)
    })

    /** Fail every connect until the stream gives up, without opening a socket. */
    async function giveUp(): Promise<void> {
      const before = onUnavailable.mock.calls.length + messagesAt(log, 'debug').filter((message) => (
        message.startsWith('WebSocket unavailable after')
      )).length
      const givenUp = (): number => onUnavailable.mock.calls.length + messagesAt(log, 'debug').filter((message) => (
        message.startsWith('WebSocket unavailable after')
      )).length
      for (let attempt = 0; attempt < 20 && givenUp() === before; attempt++) {
        await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_MAX_MS)
      }
      expect(givenUp()).toBeGreaterThan(before)
    }

    /**
     * The token comes from the API the plugin polls. During an API outage the
     * stream gives up within seconds, and waiting out its recovery interval
     * after reads work again would leave push updates off for up to 15 minutes.
     */
    it('retries at once when reads work again after giving up for want of a token', async () => {
      requestToken.mockRejectedValue(new CircuitBreakerError(30_000))
      await stream.start()
      await giveUp()

      requestToken.mockResolvedValue({ token: 'stream-token' })
      const tokenRequests = requestToken.mock.calls.length
      const sockets = MockWebSocket.instances.length
      stream.retryAfterApiRecovery()
      await flushConnect()

      expect(requestToken).toHaveBeenCalledTimes(tokenRequests + 1)
      expect(MockWebSocket.instances).toHaveLength(sockets + 1)
      const socket = currentSocket()
      socket.readyState = MockWebSocket.OPEN
      socket.emit('open')
      await flushConnect()

      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket authenticated and ready')
    })

    // The socket failing says nothing about the API, so a working read is no reason to hurry.
    it('waits out the recovery interval when the socket itself kept failing', async () => {
      // Sockets that never open time out their handshake, one after another.
      const pending = stream.start()
      await giveUp()
      await pending
      expect(messagesAt(log, 'error')).toContain('WebSocket connection timeout')

      const tokenRequests = requestToken.mock.calls.length
      stream.retryAfterApiRecovery()
      await flushConnect()

      expect(requestToken).toHaveBeenCalledTimes(tokenRequests)
    })

    it('retries at once only once per outage', async () => {
      requestToken.mockRejectedValue(new CircuitBreakerError(30_000))
      await stream.start()
      await giveUp()

      stream.retryAfterApiRecovery()
      await giveUp()
      const tokenRequests = requestToken.mock.calls.length
      stream.retryAfterApiRecovery()
      await flushConnect()

      expect(requestToken).toHaveBeenCalledTimes(tokenRequests)
    })

    it('does nothing while the stream is connected', async () => {
      await startOpen()

      stream.retryAfterApiRecovery()
      await flushConnect()

      expect(requestToken).toHaveBeenCalledTimes(1)
      expect(MockWebSocket.instances).toHaveLength(1)
    })

    it('reports a socket error, then the close and the reconnect it schedules', async () => {
      const { pending, socket } = await startPending()

      socket.emit('error', new Error('socket hang up'))
      socket.emit('close', 1006)
      await pending

      expect(messagesAt(log, 'error')).toEqual(['WebSocket error: socket hang up'])
      expect(messagesAt(log, 'info')).toEqual([
        'WebSocket closed: 1006 (connection dropped)',
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      ])
    })

    it('reports the status code when the upgrade itself is refused, once', async () => {
      const { pending, socket } = await startPending()

      socket.emit('unexpected-response', {}, { statusCode: 401 })
      await pending

      // Closing the refused socket makes ws emit an error of its own, which
      // is about the same failure and stays at debug.
      expect(messagesAt(log, 'error')).toEqual(['WebSocket error: Unexpected server response: 401'])
      expect(messagesAt(log, 'debug')).toContain(
        'WebSocket error: WebSocket was closed before the connection was established',
      )
    })

    it('names a failed token request briefly, with the detail at debug', async () => {
      requestToken.mockRejectedValue(new CircuitBreakerError(30_000))

      await stream.start()

      expect(messagesAt(log, 'error')).toEqual([
        'Failed to create WebSocket: Alarm.com requests failing',
      ])
      expect(messagesAt(log, 'debug').join('\n')).toMatch(
        /WebSocket token request failed: Circuit breaker is open/,
      )
    })

    it('keeps the request URL out of a failed token request line', async () => {
      requestToken.mockRejectedValue(
        new ForbiddenError('Alarm.com returned 403 for https://www.alarm.com/web/api/example [abc123, 297ms]'),
      )

      await stream.start()

      expect(messagesAt(log, 'error')).toEqual(['Failed to create WebSocket: Alarm.com returned 403'])
    })
  })

  describe('refreshing before the token expires', () => {
    it('reconnects on its own schedule even while the socket is healthy', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()

      await openAfterReconnect(WEBSOCKET_REFRESH_INTERVAL_MS)

      expect(requestToken).toHaveBeenCalledTimes(2)
      expect(fixtureAt(MockWebSocket.instances, 0, 'sockets').closeCount).toBe(1)
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
      // A routine refresh every few minutes would bury everything else at info.
      expect(messagesAt(log, 'info')).toEqual(['WebSocket authenticated and ready'])
    })

    it('asks for a refresh token with a short timeout and a single attempt', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()

      await openAfterReconnect(WEBSOCKET_REFRESH_INTERVAL_MS)

      expect(requestToken.mock.calls).toEqual([
        [{}],
        [{ timeoutMs: WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS, maxAttempts: 1 }],
      ])
    })

    // A drop has no token about to run out, so its request keeps the usual retries.
    it('asks for a token after a drop with the usual timeout and retries', async () => {
      await startOpen()

      currentSocket().emit('close', 1006)
      await openAfterReconnect(10_000)

      expect(requestToken.mock.calls).toEqual([[{}], [{}]])
    })

    /**
     * A refresh has until the live socket's token runs out. With the usual
     * request settings, one slow answer from Alarm.com ran to three 30-second
     * timeouts, used up the whole window, and the token expired.
     */
    it('fits several refresh attempts into the window when Alarm.com answers slowly', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()
      let slowAnswers = 2
      requestToken.mockImplementation((request: EventStreamTokenRequest) => {
        if (slowAnswers === 0) {
          return Promise.resolve({ token: 'next-token' })
        }
        slowAnswers--
        // What the client does when no answer comes: every attempt runs to its timeout.
        const ms = (request.maxAttempts ?? MAX_API_RETRY_ATTEMPTS)
          * (request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(new TimeoutError('request timed out')), ms)
        })
      })

      // Two slow answers and their short waits fit well inside the first 40 seconds.
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS + 40_000)
      await flushConnect()
      expect(MockWebSocket.instances).toHaveLength(2)
      const replacement = currentSocket()
      replacement.readyState = MockWebSocket.OPEN
      replacement.emit('open')
      await flushConnect()

      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
      expect(messagesAt(log, 'warn')).toEqual([])
    })

    it('keeps the live socket until a refresh token arrives', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const firstSocket = currentSocket()

      let releaseToken!: (value: { token: string }) => void
      requestToken.mockImplementation(() => new Promise((resolve) => {
        releaseToken = resolve
      }))

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      expect(firstSocket.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      expect(MockWebSocket.instances).toHaveLength(1)

      releaseToken({ token: 'next-token' })
      await flushConnect()
      const secondSocket = currentSocket()
      secondSocket.readyState = MockWebSocket.OPEN
      secondSocket.emit('open')
      await flushConnect()

      expect(firstSocket.closeCount).toBe(1)
      expect(MockWebSocket.instances).toHaveLength(2)
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
    })

    /**
     * A failing refresh used to retry every five seconds forever, while a
     * socket Alarm.com had stopped sending on read as connected.
     */
    it('backs off failed refreshes, then treats the expired live socket as dropped', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const live = await startOpen()
      requestToken.mockRejectedValue(new Error('token endpoint down'))

      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS + WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      const delays = messagesAt(log, 'debug')
        .map((message) => /WebSocket refresh retrying in (\d+)s/.exec(message)?.[1])
        .filter((value): value is string => value !== undefined)
        .map(Number)
      expect(delays.slice(0, 3)).toEqual([5, 10, 20])
      expect(live.closeCount).toBe(1)
      expect(stream.isConnected).toBe(false)
      // The refresh failures were quiet; running out of token is the outage.
      expect(messagesAt(log, 'warn')).toEqual(['WebSocket token expired: reconnecting'])
      expect(messagesAt(log, 'info')).toContainEqual(
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      )
    })

    // A refresh still waiting on its token must not keep a quiet socket reading as connected.
    it('drops the live socket when its token runs out, even while a refresh is pending', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const live = await startOpen()
      requestToken.mockReturnValue(new Promise(() => undefined))

      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS)

      expect(live.closeCount).toBe(1)
      expect(stream.isConnected).toBe(false)
      expect(stream.getStatus().isConnected).toBe(false)
    })

    // The old socket's expiry must not cut short the reconnect that replaced it.
    it('leaves a reconnect alone when the dropped socket would have expired', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const live = await startOpen()
      requestToken.mockReturnValue(new Promise(() => undefined))
      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS - 10_000)
      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)
      requestToken.mockResolvedValue({ token: 'next-token' })
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()
      const reconnecting = currentSocket()

      // Past the old socket's expiry, with the reconnect still in its handshake.
      await jest.advanceTimersByTimeAsync(6_000)

      expect(reconnecting).not.toBe(live)
      expect(reconnecting.closeCount).toBe(0)
      expect(messagesAt(log, 'warn')).not.toContain('WebSocket token expired: reconnecting')
    })

    // Alarm.com may close it first; that close belongs to the drop path alone.
    it('leaves a socket that closed just before its expiry to the drop path', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      const live = await startOpen()
      requestToken.mockReturnValue(new Promise(() => undefined))
      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS - 2_000)

      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)
      await jest.advanceTimersByTimeAsync(3_000)

      expect(messagesAt(log, 'warn')).not.toContain('WebSocket token expired: reconnecting')
      expect(messagesAt(log, 'info').filter((message) => (
        message.startsWith('WebSocket reconnecting in')
      ))).toHaveLength(1)
    })

    it('keeps a socket that a refresh replaced in time', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const replacement = currentSocket()
      replacement.readyState = MockWebSocket.OPEN
      replacement.emit('open')
      await jest.advanceTimersByTimeAsync(WEBSOCKET_TOKEN_LIFETIME_MS - WEBSOCKET_REFRESH_INTERVAL_MS + 1_000)

      expect(replacement.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'warn')).not.toContain('WebSocket token expired: reconnecting')
    })

    // With a listener on it, ws left a refused upgrade open until the handshake timeout.
    it('gives up on a refused upgrade at once', async () => {
      const { pending, socket } = await startPending()

      socket.emit('unexpected-response', {}, { statusCode: 401 })
      await pending

      expect(socket.closeCount).toBe(1)
      expect(messagesAt(log, 'info')).toContainEqual(
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      )
    })

    it('keeps the live socket when a refresh token fetch fails', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const firstSocket = currentSocket()
      requestToken.mockRejectedValueOnce(new Error('token endpoint down'))

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      expect(firstSocket.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      // Push updates still arrive on the live socket, so nothing has failed yet.
      expect(messagesAt(log, 'warn')).toEqual([])
      expect(messagesAt(log, 'error')).toEqual([])
      expect(messagesAt(log, 'debug').join('\n')).toMatch(/keeping the live socket/)
    })

    it('still reports a later drop failure after a quiet refresh-token miss', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      requestToken.mockRejectedValueOnce(new Error('token endpoint down'))

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      expect(messagesAt(log, 'warn')).toHaveLength(0)
      expect(messagesAt(log, 'error')).toHaveLength(0)

      requestToken.mockRejectedValue(new Error('still no token'))
      currentSocket().emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      expect(messagesAt(log, 'error')).toEqual(['Failed to create WebSocket: still no token'])
      expect(messagesAt(log, 'debug')).toContain('WebSocket token request failed: still no token')
    })

    it('abandons a deferred refresh when the socket drops and recovers during the token fetch', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const firstSocket = currentSocket()

      let releaseRefreshToken!: (value: { token: string }) => void
      let isRefreshTokenPending = true
      requestToken.mockImplementation(() => {
        if (isRefreshTokenPending) {
          isRefreshTokenPending = false
          return new Promise((resolve) => {
            releaseRefreshToken = resolve
          })
        }
        return Promise.resolve({ token: 'recovered-token' })
      })

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      expect(requestToken).toHaveBeenCalledTimes(2)

      firstSocket.readyState = 3
      firstSocket.emit('close', 1006)
      const recovered = await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'info').filter((message) => message === 'WebSocket authenticated and ready')).toHaveLength(2)

      const socketsBeforeStaleResume = MockWebSocket.instances.length
      releaseRefreshToken({ token: 'stale-refresh-token' })
      await flushConnect()
      await flushConnect()

      expect(MockWebSocket.instances).toHaveLength(socketsBeforeStaleResume)
      expect(recovered.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'debug')).not.toContain('WebSocket refreshed')
    })

    it('keeps the live socket when a refresh handshake times out', async () => {
      const onReconnect = jest.fn()
      stream = new EventStream({
        log,
        requestToken: requestToken,
        onDeviceEvent: onDeviceEvent,
        onUnavailable: onUnavailable,
        onReconnect: onReconnect,
      })
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const live = currentSocket()

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      expect(MockWebSocket.instances).toHaveLength(2)
      const candidate = currentSocket()

      await jest.advanceTimersByTimeAsync(WEBSOCKET_HANDSHAKE_TIMEOUT_MS)
      await flushConnect()

      expect(live.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      expect(candidate.closeCount).toBe(1)
      expect(onReconnect).not.toHaveBeenCalled()
      expect(messagesAt(log, 'info')).toEqual(['WebSocket authenticated and ready'])
      expect(messagesAt(log, 'error')).toEqual([])
      expect(messagesAt(log, 'debug').join('\n')).toMatch(/WebSocket refresh timed out/)
      expect(messagesAt(log, 'debug').join('\n')).toMatch(/keeping the live socket/)
    })

    it('abandons a refresh candidate when the live socket drops mid-handshake', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const live = currentSocket()

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      expect(MockWebSocket.instances).toHaveLength(2)
      const candidate = currentSocket()

      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)
      await flushConnect()

      expect(candidate.closeCount).toBe(1)

      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'info').filter((message) => message === 'WebSocket authenticated and ready')).toHaveLength(2)
    })

    it('logs every mid-session drop and the connection that ends it', async () => {
      await startOpen()

      currentSocket().emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      currentSocket().emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      const info = messagesAt(log, 'info')
      expect(info.filter((message) => message.startsWith('WebSocket closed: 1006'))).toHaveLength(2)
      expect(info.filter((message) => message === 'WebSocket authenticated and ready')).toHaveLength(3)
    })

    it('does not WARN when a deferred refresh token fails while drop reconnect is pending', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const firstSocket = currentSocket()

      let rejectRefreshToken!: (error: Error) => void
      let isRefreshTokenPending = true
      requestToken.mockImplementation(() => {
        if (isRefreshTokenPending) {
          isRefreshTokenPending = false
          return new Promise((_resolve, reject) => {
            rejectRefreshToken = reject
          })
        }
        return Promise.resolve({ token: 'recovered-token' })
      })

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      firstSocket.readyState = 3
      firstSocket.emit('close', 1006)
      await flushConnect()

      rejectRefreshToken(new Error('stale refresh token failed while drop pending'))
      await flushConnect()
      await flushConnect()

      expect(messagesAt(log, 'warn').join('\n')).not.toMatch(/stale refresh token failed/)
      expect(messagesAt(log, 'debug').join('\n')).toMatch(/WebSocket refresh abandoned after a drop/)

      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      expect(stream.isConnected).toBe(true)
    })

    it('does not schedule a competing reconnect when a deferred refresh token fails after drop recovery', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      const firstSocket = currentSocket()

      let rejectRefreshToken!: (error: Error) => void
      let isRefreshTokenPending = true
      requestToken.mockImplementation(() => {
        if (isRefreshTokenPending) {
          isRefreshTokenPending = false
          return new Promise((_resolve, reject) => {
            rejectRefreshToken = reject
          })
        }
        return Promise.resolve({ token: 'recovered-token' })
      })

      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      firstSocket.readyState = 3
      firstSocket.emit('close', 1006)
      const recovered = await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)
      const socketsAfterRecovery = MockWebSocket.instances.length
      const tokenCallsAfterRecovery = requestToken.mock.calls.length

      rejectRefreshToken(new Error('stale refresh token failed'))
      await flushConnect()
      await flushConnect()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      expect(MockWebSocket.instances).toHaveLength(socketsAfterRecovery)
      expect(requestToken).toHaveBeenCalledTimes(tokenCallsAfterRecovery)
      expect(recovered.closeCount).toBe(0)
      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'warn').join('\n')).not.toMatch(/stale refresh token failed/)
      expect(messagesAt(log, 'error').join('\n')).not.toMatch(/stale refresh token failed/)
    })

    it('cancels a pending refresh when the socket drops, so only one reconnect runs', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)

      await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS - 1_000)
      currentSocket().emit('close', 1006)

      // Refresh would have been due in 1s; it must not fire. Only the drop backoff.
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      expect(MockWebSocket.instances).toHaveLength(2)
      expect(messagesAt(log, 'info').filter((message) => message === 'WebSocket authenticated and ready')).toHaveLength(2)
      expect(messagesAt(log, 'debug')).not.toContain('WebSocket refreshed')
    })
  })

  /**
   * Alarm.com has closed the live socket, and its close event has not come
   * yet. That event reports the drop and starts the reconnect, so a refresh
   * running meanwhile must not close the socket, which would remove that
   * event's listener, and must not report the drop itself.
   */
  describe('a refresh while the live socket is closing', () => {
    let onReconnect: jest.Mock

    beforeEach(() => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      onReconnect = jest.fn()
      stream = new EventStream({
        log,
        requestToken: requestToken,
        onDeviceEvent: onDeviceEvent,
        onUnavailable: onUnavailable,
        onReconnect: onReconnect,
      })
    })

    /** The info lines that report the drop and the reconnect after it. */
    function outageLines(): string[] {
      return messagesAt(log, 'info').filter((message) => message !== 'WebSocket authenticated and ready')
    }

    it('logs the drop and reconnects when the refresh starts as the socket closes', async () => {
      const live = await startOpen()

      live.readyState = MockWebSocket.CLOSING
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)
      await openAfterReconnect(WEBSOCKET_RECONNECT_BASE_MS)

      expect(outageLines()).toEqual([
        'WebSocket closed: 1006 (connection dropped) after 3m 30s',
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      ])
      expect(messagesAt(log, 'info').filter((message) => message === 'WebSocket authenticated and ready')).toHaveLength(2)
      expect(onReconnect).toHaveBeenCalledTimes(1)
      expect(messagesAt(log, 'debug')).not.toContain('WebSocket refreshed')
    })

    it('leaves the closing socket open for its close event', async () => {
      const live = await startOpen()

      live.readyState = MockWebSocket.CLOSING
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      expect(live.closeCount).toBe(0)
      expect(MockWebSocket.instances).toHaveLength(1)
    })

    // The refresh's own socket closing is not the drop; the live socket's close is.
    it('logs the drop once when the refresh socket closes before the live socket does', async () => {
      const live = await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const candidate = currentSocket()

      live.readyState = MockWebSocket.CLOSING
      candidate.readyState = MockWebSocket.CLOSED
      candidate.emit('close', 1006)
      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1000)

      expect(outageLines()).toEqual([
        'WebSocket closed normally by remote after 3m 30s',
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      ])
    })

    it('logs the drop, not a timeout, when the refresh times out while the socket closes', async () => {
      const live = await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const candidate = currentSocket()

      live.readyState = MockWebSocket.CLOSING
      await jest.advanceTimersByTimeAsync(WEBSOCKET_HANDSHAKE_TIMEOUT_MS)
      expect(live.closeCount).toBe(0)
      expect(candidate.closeCount).toBe(1)
      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)

      expect(messagesAt(log, 'error')).toEqual([])
      expect(outageLines()).toEqual([
        expect.stringMatching(/^WebSocket closed: 1006 \(connection dropped\) after 3m 4\ds$/),
        expect.stringMatching(/^WebSocket reconnecting in \d+s \(1\/5\)$/),
      ])
    })

    it('keeps an error on the refresh socket out of the outage lines', async () => {
      const live = await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const candidate = currentSocket()

      live.readyState = MockWebSocket.CLOSING
      candidate.emit('error', new Error('read ECONNRESET'))

      expect(messagesAt(log, 'error')).toEqual([])
      expect(messagesAt(log, 'debug').join('\n')).toContain('read ECONNRESET')
    })

    // The refresh finished as the old socket closed, so push was off only until the new socket opened. That is a refresh, not a drop.
    it('takes the refresh socket as the live one when it opens while the old one closes', async () => {
      const live = await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const candidate = currentSocket()

      live.readyState = MockWebSocket.CLOSING
      candidate.readyState = MockWebSocket.OPEN
      candidate.emit('open')

      expect(stream.isConnected).toBe(true)
      expect(outageLines()).toEqual([])
      expect(onReconnect).not.toHaveBeenCalled()
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
    })
  })

  /**
   * Some of Alarm.com's WebSocket servers intermittently leave a new connection
   * unanswered. Nothing reached a server then, so the plugin retries within
   * seconds and reuses the token it never presented. A server that answered
   * keeps the usual backoff.
   */
  describe('a connection no server answered', () => {
    const NO_ANSWER_LINE = 'WebSocket error: no answer from 192.0.2.10 in 3s'

    /** What ws reports when the connector gives up on an unanswered connection. */
    function noAnswer(socket: MockSocket): void {
      socket.emit('error', new ConnectionNoAnswerError('no answer from 192.0.2.10 in 3s'))
      socket.emit('close', 1006)
    }

    /** Let the quick-retry timer fire and the next socket be created. */
    async function nextQuickRetry(): Promise<MockSocket> {
      const before = MockWebSocket.instances.length
      await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS)
      await flushConnect()
      expect(MockWebSocket.instances.length).toBe(before + 1)
      return currentSocket()
    }

    function openSocket(socket: MockSocket): void {
      socket.readyState = MockWebSocket.OPEN
      socket.emit('open')
    }

    it('hands ws its own connector, which limits how long a server has to answer', async () => {
      await startOpen()

      expect(currentSocket().options?.createConnection).toEqual(expect.any(Function))
    })

    it('retries a refresh within seconds, with the token it never presented', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      // A different token every time, so a repeated one can only be a reuse.
      let issued = 0
      requestToken.mockImplementation(() => Promise.resolve({ token: `stream-token-${++issued}` }))
      await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const candidate = currentSocket()
      expect(requestToken).toHaveBeenCalledTimes(2)

      noAnswer(candidate)
      const retry = await nextQuickRetry()
      openSocket(retry)
      await flushConnect()

      expect(requestToken).toHaveBeenCalledTimes(2)
      expect(retry.url).toBe(candidate.url)
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
      expect(messagesAt(log, 'warn')).toEqual([])
      expect(messagesAt(log, 'error')).toEqual([])
    })

    // Four tries used to fit before the token ran out; quick retries fit many.
    it('keeps a run of unanswered refreshes from letting the token expire', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      noAnswer(currentSocket())
      for (let attempt = 0; attempt < 10; attempt++) {
        noAnswer(await nextQuickRetry())
      }
      openSocket(await nextQuickRetry())
      await flushConnect()

      expect(stream.isConnected).toBe(true)
      expect(messagesAt(log, 'warn')).toEqual([])
      expect(messagesAt(log, 'debug')).toContain('WebSocket refreshed')
    })

    // A reused token is already some seconds old; the socket must not outlive it looking connected.
    it('times expiry from when a reused token arrived, not from the open', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      const tokenAt = Date.now()

      noAnswer(currentSocket())
      for (let attempt = 0; attempt < 9; attempt++) {
        noAnswer(await nextQuickRetry())
      }
      openSocket(await nextQuickRetry())
      await flushConnect()
      expect(Date.now() - tokenAt).toBe(10 * WEBSOCKET_NO_ANSWER_RETRY_MS)

      // From here no refresh gets a token, so the socket runs to its token's end.
      requestToken.mockReturnValue(new Promise(() => undefined))
      await jest.advanceTimersByTimeAsync(tokenAt + WEBSOCKET_TOKEN_LIFETIME_MS - Date.now() - 1)
      expect(messagesAt(log, 'warn')).toEqual([])
      await jest.advanceTimersByTimeAsync(1)
      expect(messagesAt(log, 'warn')).toEqual(['WebSocket token expired: reconnecting'])
    })

    // A drop while a refresh retries belongs to the drop path, and the drop's first failure is shown.
    it('shows the first unanswered connection of a drop that came while a refresh retried', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      const live = await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()
      noAnswer(currentSocket())

      // The retry leaves the closing socket to its own close event.
      live.readyState = MockWebSocket.CLOSING
      await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS)
      await flushConnect()
      expect(MockWebSocket.instances).toHaveLength(2)
      live.readyState = MockWebSocket.CLOSED
      live.emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()
      noAnswer(currentSocket())

      expect(messagesAt(log, 'warn')).toEqual([NO_ANSWER_LINE])
    })

    it('fetches a new token once the unused one is too old to reuse', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0)
      await startOpen()
      await jest.advanceTimersByTimeAsync(WEBSOCKET_REFRESH_INTERVAL_MS)
      await flushConnect()

      noAnswer(currentSocket())
      const retriesWithinReuse = Math.floor(WEBSOCKET_TOKEN_REUSE_MS / WEBSOCKET_NO_ANSWER_RETRY_MS)
      for (let attempt = 0; attempt < retriesWithinReuse; attempt++) {
        noAnswer(await nextQuickRetry())
      }
      expect(requestToken).toHaveBeenCalledTimes(2)

      await nextQuickRetry()

      expect(requestToken).toHaveBeenCalledTimes(3)
    })

    it('reconnects within seconds after a drop, saying so once', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      currentSocket().emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      noAnswer(currentSocket())
      noAnswer(await nextQuickRetry())
      openSocket(await nextQuickRetry())
      await flushConnect()

      // A warning, not an error: the next try was answered seconds later.
      expect(messagesAt(log, 'warn')).toEqual([NO_ANSWER_LINE])
      expect(messagesAt(log, 'error')).toEqual([])
      expect(messagesAt(log, 'info')).toEqual([
        'WebSocket authenticated and ready',
        'WebSocket closed: 1006 (connection dropped) after 0s',
        'WebSocket reconnecting in 5s (1/5)',
        'WebSocket reconnecting in 2s',
        'WebSocket authenticated and ready',
      ])
      // Initial, then one for the reconnect; the quick retries reused it.
      expect(requestToken).toHaveBeenCalledTimes(2)
    })

    it('takes a step of the usual backoff after a long run without an answer', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      currentSocket().emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()

      noAnswer(currentSocket())
      for (let attempt = 0; attempt < WEBSOCKET_NO_ANSWER_RETRIES; attempt++) {
        noAnswer(await nextQuickRetry())
      }

      expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket reconnecting in 10s (2/5)')
      // The first try warns. The last one, after which the stream backs off, is the error.
      expect(messagesAt(log, 'warn')).toEqual([NO_ANSWER_LINE])
      expect(messagesAt(log, 'error')).toEqual([NO_ANSWER_LINE])
    })

    describe('at startup', () => {
      /** Whether `start()` has returned, read without waiting for it. */
      function trackStart(pending: Promise<void>): () => boolean {
        let hasReturned = false
        void pending.then(() => {
          hasReturned = true
        })
        return () => hasReturned
      }

      // Otherwise the platform logs Ready, and diagnostics "ws closed", between the two tries.
      it('waits for a quick retry to be answered', async () => {
        const { pending, socket } = await startPending()
        const hasReturned = trackStart(pending)

        noAnswer(socket)
        await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS - 1)
        expect(hasReturned()).toBe(false)

        openSocket(await nextQuickRetry())
        await pending

        expect(stream.isConnected).toBe(true)
        expect(messagesAt(log, 'warn')).toEqual([NO_ANSWER_LINE])
        expect(messagesAt(log, 'error')).toEqual([])
        expect(messagesAt(log, 'info')).toEqual([
          'WebSocket reconnecting in 2s',
          'WebSocket authenticated and ready',
        ])
      })

      /** The timer the stream set for its quick retry, as setTimeout returned it. */
      function quickRetryTimer(setTimeoutSpy: jest.SpiedFunction<typeof setTimeout>): NodeJS.Timeout {
        const index = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === WEBSOCKET_NO_ANSWER_RETRY_MS)
        const timer = setTimeoutSpy.mock.results[index]?.value
        if (timer === undefined) {
          throw new Error('The stream set no quick-retry timer')
        }
        return timer
      }

      // Otherwise a script with nothing else running exits between the tries, start never settled.
      it('keeps the process running while it waits between two tries', async () => {
        const setTimeoutSpy = jest.spyOn(global, 'setTimeout')
        const { socket } = await startPending()

        noAnswer(socket)
        await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS - 1)

        expect(quickRetryTimer(setTimeoutSpy).hasRef()).toBe(true)
      })

      // A quick retry after a drop is awaited by nobody, so it must not hold shutdown.
      it('leaves a quick retry after a drop unheld', async () => {
        await startOpen()
        currentSocket().emit('close', 1006)
        await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
        await flushConnect()
        const setTimeoutSpy = jest.spyOn(global, 'setTimeout')

        noAnswer(currentSocket())
        await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS - 1)

        expect(quickRetryTimer(setTimeoutSpy).hasRef()).toBe(false)
      })

      it('stops waiting once the quick retries run out', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.5)
        const { pending, socket } = await startPending()

        noAnswer(socket)
        for (let attempt = 0; attempt < WEBSOCKET_NO_ANSWER_RETRIES; attempt++) {
          noAnswer(await nextQuickRetry())
        }
        await pending

        expect(stream.isConnected).toBe(false)
        expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket reconnecting in 5s (1/5)')
        expect(messagesAt(log, 'error')).toEqual([NO_ANSWER_LINE])
      })

      it('stops waiting when a server answers a quick retry with a refusal', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.5)
        const { pending, socket } = await startPending()

        noAnswer(socket)
        const retry = await nextQuickRetry()
        retry.emit('unexpected-response', {}, { statusCode: 503 })
        await pending

        expect(stream.isConnected).toBe(false)
        expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket reconnecting in 5s (1/5)')
      })

      it('stops waiting when the stream stops between two tries', async () => {
        const { pending, socket } = await startPending()
        const hasReturned = trackStart(pending)
        noAnswer(socket)
        await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS - 1)
        expect(hasReturned()).toBe(false)

        stream.stop()
        await pending

        expect(jest.getTimerCount()).toBe(0)
        expect(MockWebSocket.instances).toHaveLength(1)
      })
    })

    // A server that answered, even to refuse, is not retried every few seconds.
    it('keeps the usual backoff, and a new token, when a server answers with a refusal', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      await startOpen()
      currentSocket().emit('close', 1006)
      await jest.advanceTimersByTimeAsync(WEBSOCKET_RECONNECT_BASE_MS)
      await flushConnect()
      const tokensBefore = requestToken.mock.calls.length

      currentSocket().emit('unexpected-response', {}, { statusCode: 503 })
      await jest.advanceTimersByTimeAsync(WEBSOCKET_NO_ANSWER_RETRY_MS)
      await flushConnect()

      expect(messagesAt(log, 'info').at(-1)).toBe('WebSocket reconnecting in 10s (2/5)')
      expect(requestToken).toHaveBeenCalledTimes(tokensBefore)
      await jest.advanceTimersByTimeAsync(10_000)
      await flushConnect()
      expect(requestToken).toHaveBeenCalledTimes(tokensBefore + 1)
    })
  })

  describe('formatDuration', () => {
    it.each([
      [0, '0s'],
      [45_000, '45s'],
      [100_000, '1m 40s'],
      [11_520_000, '3h 12m'],
    ])('formats %d ms as %s', (ms, expected) => {
      expect(formatDuration(ms)).toBe(expected)
    })
  })

  describe('stop', () => {
    it('closes the socket and leaves no timer behind', async () => {
      await startOpen()
      expect(jest.getTimerCount()).toBeGreaterThan(0)

      stream.stop()

      expect(jest.getTimerCount()).toBe(0)
      expect(fixtureAt(MockWebSocket.instances, 0, 'sockets').closeCount).toBe(1)
    })

    it('cancels a pending reconnect', async () => {
      const { pending, socket } = await startPending()
      socket.emit('close', 1006)
      await pending
      expect(jest.getTimerCount()).toBe(1)

      stream.stop()

      expect(jest.getTimerCount()).toBe(0)
    })

    it('does not reconnect when the socket closes afterwards', async () => {
      const { pending, socket } = await startPending()

      stream.stop()
      socket.emit('close', 1000)
      await pending
      await jest.advanceTimersByTimeAsync(300_000)

      expect(requestToken).toHaveBeenCalledTimes(1)
    })

    it('does not hang or crash when stop interrupts an in-flight handshake', async () => {
      const { pending, socket } = await startPending()
      expect(socket.readyState).toBe(MockWebSocket.CONNECTING)

      expect(() => stream.stop()).not.toThrow()
      await pending

      expect(socket.closeCount).toBe(1)
      expect(socket.readyState).toBe(MockWebSocket.CLOSED)
      expect(stream.isConnected).toBe(false)
    })

    it('can start again after being stopped mid-handshake', async () => {
      const { pending, socket } = await startPending()

      expect(() => stream.stop()).not.toThrow()
      await pending
      expect(socket.readyState).toBe(MockWebSocket.CLOSED)

      await startOpen()

      expect(MockWebSocket.instances).toHaveLength(2)
      expect(messagesAt(log, 'info')).toContain('WebSocket authenticated and ready')
      expect(stream.isConnected).toBe(true)
    })
  })
})
