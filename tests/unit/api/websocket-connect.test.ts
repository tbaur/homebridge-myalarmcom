/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The connector sets up each WebSocket's TLS connection as `ws` would, and
 * gives the server a few seconds to answer. The socket here is a real
 * `TLSSocket` that never connects, so its events are driven by hand.
 */

import net from 'node:net'
import tls from 'node:tls'
import { createTlsConnector } from '../../../src/api/websocket-connect'
import { ConnectionNoAnswerError } from '../../../src/errors'

describe('createTlsConnector', () => {
  let opened: tls.ConnectionOptions[]
  let socket: tls.TLSSocket
  let destroy: jest.SpyInstance

  const connect = (options: tls.ConnectionOptions): tls.TLSSocket => {
    opened.push(options)
    return socket
  }

  beforeEach(() => {
    jest.useFakeTimers()
    opened = []
    socket = new tls.TLSSocket(new net.Socket())
    destroy = jest.spyOn(socket, 'destroy').mockImplementation(() => socket)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('connects as ws does: no socket path, and the host as the server name', () => {
    const connector = createTlsConnector(3_000, connect)
    // What ws passes: its request options, the URL's path among them.
    const fromWs = { host: 'webskt.example.com', port: 8443, path: '/?auth=test-token' }

    connector(fromWs)

    expect(opened).toEqual([expect.objectContaining({
      host: 'webskt.example.com',
      port: 8443,
      path: undefined,
      servername: 'webskt.example.com',
    })])
  })

  it('sends no server name for an IP address, and keeps one given explicitly', () => {
    const connector = createTlsConnector(3_000, connect)

    const withServerName = { host: 'webskt.example.com', port: 8443, servername: '' }
    connector({ host: '192.0.2.10', port: 8443 })
    connector(withServerName)

    expect(opened.map((options) => options.servername)).toEqual(['', ''])
  })

  it('gives up on a connection nothing answered, naming the address', () => {
    createTlsConnector(3_000, connect)({ host: 'webskt.example.com', port: 8443 })
    socket.emit('lookup', null, '192.0.2.10', 4, 'webskt.example.com')

    jest.advanceTimersByTime(2_999)
    expect(destroy).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)

    expect(destroy).toHaveBeenCalledWith(expect.any(ConnectionNoAnswerError))
    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'no answer from 192.0.2.10 in 3s' }))
  })

  // A slow resolver is not a server that did not answer; it stays with the handshake timeout.
  it('does not count time spent waiting for DNS', () => {
    createTlsConnector(3_000, connect)({ host: 'webskt.example.com', port: 8443 })

    jest.advanceTimersByTime(10_000)
    expect(destroy).not.toHaveBeenCalled()

    socket.emit('lookup', null, '192.0.2.10', 4, 'webskt.example.com')
    jest.advanceTimersByTime(3_000)
    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'no answer from 192.0.2.10 in 3s' }))
  })

  it('starts at once for an address, which needs no lookup', () => {
    createTlsConnector(3_000, connect)({ host: '192.0.2.10', port: 8443 })

    jest.advanceTimersByTime(3_000)

    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'no answer from 192.0.2.10 in 3s' }))
  })

  it('names the address it was trying when the lookup gave several', () => {
    createTlsConnector(3_000, connect)({ host: 'webskt.example.com', port: 8443 })
    socket.emit('lookup', null, '192.0.2.10', 4, 'webskt.example.com')
    socket.emit('connectionAttempt', '192.0.2.11', 8443, 4)

    jest.advanceTimersByTime(3_000)

    expect(destroy).toHaveBeenCalledWith(expect.objectContaining({ message: 'no answer from 192.0.2.11 in 3s' }))
  })

  it('leaves a connection that was answered alone', () => {
    createTlsConnector(3_000, connect)({ host: 'webskt.example.com', port: 8443 })
    socket.emit('lookup', null, '192.0.2.10', 4, 'webskt.example.com')

    socket.emit('connect')
    jest.advanceTimersByTime(60_000)

    expect(destroy).not.toHaveBeenCalled()
  })

  it('stops waiting once the socket has closed for another reason', () => {
    createTlsConnector(3_000, connect)({ host: 'webskt.example.com', port: 8443 })
    socket.emit('lookup', null, '192.0.2.10', 4, 'webskt.example.com')

    socket.emit('close', true)
    jest.advanceTimersByTime(60_000)

    expect(destroy).not.toHaveBeenCalled()
  })

  it('takes only an options object, which is all ws passes', () => {
    const connector = createTlsConnector(3_000, connect)

    expect(() => connector(8443, 'webskt.example.com')).toThrow(TypeError)
    expect(opened).toEqual([])
  })
})
