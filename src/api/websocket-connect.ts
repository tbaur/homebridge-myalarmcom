/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The TLS connection under each WebSocket, with a short limit on
 * how long the server has to answer it.
 *
 * Some of Alarm.com's WebSocket servers intermittently leave a new connection
 * unanswered, while an answered one takes about one round trip. Without a limit
 * of its own, a connection waited for the whole handshake timeout. With one, it
 * fails within seconds as {@link ConnectionNoAnswerError}, which the event stream
 * retries quickly because no server was reached.
 */

import net from 'node:net'
import tls from 'node:tls'
import { ConnectionNoAnswerError } from '../errors'
import { MS_PER_SECOND } from '../settings'

/** Opens a TLS connection. `tls.connect` outside tests. */
export type TlsConnect = (options: tls.ConnectionOptions) => tls.TLSSocket

/**
 * A `createConnection` for `ws` that gives the server `timeoutMs` to answer.
 *
 * Sets up the connection as `ws` does for `wss:` (its `tlsConnect`): the
 * request path is not a socket path, and the server name defaults to the host,
 * so the certificate is still checked against it. Only an options object is
 * accepted, which is all `ws` passes; the other forms exist to match the type
 * `ws` expects.
 */
export function createTlsConnector(timeoutMs: number, connect: TlsConnect = tls.connect): typeof net.createConnection {
  function connectWithDeadline(options: net.NetConnectOpts, connectionListener?: () => void): net.Socket
  function connectWithDeadline(port: number, host?: string, connectionListener?: () => void): net.Socket
  function connectWithDeadline(path: string, connectionListener?: () => void): net.Socket
  function connectWithDeadline(target: net.NetConnectOpts | number | string): net.Socket {
    if (typeof target !== 'object') {
      throw new TypeError('The WebSocket connector takes an options object')
    }

    const host = 'host' in target && typeof target.host === 'string' ? target.host : ''
    const servername = 'servername' in target && typeof target.servername === 'string'
      ? target.servername
      : (net.isIP(host) === 0 ? host : '')
    const socket = connect({ ...target, path: undefined, servername })

    // The address being tried, for the message. A lookup can return several,
    // tried in turn; each attempt names the one it is on.
    let address: string | null = null
    socket.on('lookup', (error, resolved) => {
      if (!error && address === null) {
        address = resolved
      }
    })
    socket.on('connectionAttempt', (ip) => {
      address = ip
    })

    const timer = setTimeout(() => {
      socket.destroy(new ConnectionNoAnswerError(
        `no answer from ${address ?? host} in ${Math.round(timeoutMs / MS_PER_SECOND)}s`,
      ))
    }, timeoutMs)
    timer.unref?.()
    const stop = (): void => clearTimeout(timer)
    socket.once('connect', stop)
    socket.once('close', stop)

    return socket
  }

  return connectWithDeadline
}
