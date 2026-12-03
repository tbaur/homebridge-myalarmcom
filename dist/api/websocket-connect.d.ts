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
import net from 'node:net';
import tls from 'node:tls';
/** Opens a TLS connection. `tls.connect` outside tests. */
export type TlsConnect = (options: tls.ConnectionOptions) => tls.TLSSocket;
/**
 * A `createConnection` for `ws` that gives the server `timeoutMs` to answer.
 *
 * Sets up the connection as `ws` does for `wss:` (its `tlsConnect`): the
 * request path is not a socket path, and the server name defaults to the host,
 * so the certificate is still checked against it. Only an options object is
 * accepted, which is all `ws` passes; the other forms exist to match the type
 * `ws` expects.
 */
export declare function createTlsConnector(timeoutMs: number, connect?: TlsConnect): typeof net.createConnection;
//# sourceMappingURL=websocket-connect.d.ts.map