"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createTlsConnector = createTlsConnector;
const node_net_1 = __importDefault(require("node:net"));
const node_tls_1 = __importDefault(require("node:tls"));
const errors_1 = require("../errors");
const settings_1 = require("../settings");
/**
 * A `createConnection` for `ws` that gives the server `timeoutMs` to answer.
 *
 * Sets up the connection as `ws` does for `wss:` (its `tlsConnect`): the
 * request path is not a socket path, and the server name defaults to the host,
 * so the certificate is still checked against it. Only an options object is
 * accepted, which is all `ws` passes; the other forms exist to match the type
 * `ws` expects.
 */
function createTlsConnector(timeoutMs, connect = node_tls_1.default.connect) {
    function connectWithDeadline(target) {
        if (typeof target !== 'object') {
            throw new TypeError('The WebSocket connector takes an options object');
        }
        const host = 'host' in target && typeof target.host === 'string' ? target.host : '';
        const servername = 'servername' in target && typeof target.servername === 'string'
            ? target.servername
            : (node_net_1.default.isIP(host) === 0 ? host : '');
        const socket = connect({ ...target, path: undefined, servername });
        // The limit is on the server answering, so it starts once there is an
        // address to connect to. A slow DNS lookup is left to the handshake
        // timeout, and a failed one is reported by Node as what it is.
        let address = null;
        let timer = null;
        let isDone = false;
        const start = () => {
            if (timer !== null || isDone) {
                return;
            }
            timer = setTimeout(() => {
                socket.destroy(new errors_1.ConnectionNoAnswerError(`no answer from ${address ?? host} in ${Math.round(timeoutMs / settings_1.MS_PER_SECOND)}s`));
            }, timeoutMs);
            timer.unref?.();
        };
        const stop = () => {
            isDone = true;
            if (timer !== null) {
                clearTimeout(timer);
            }
        };
        // A lookup can return several addresses, tried in turn; each attempt names
        // the one it is on.
        socket.on('lookup', (error, resolved) => {
            if (!error && address === null) {
                address = resolved;
                start();
            }
        });
        socket.on('connectionAttempt', (ip) => {
            address = ip;
        });
        socket.once('connect', stop);
        socket.once('close', stop);
        if (node_net_1.default.isIP(host) !== 0) {
            // No lookup happens for an address, so it is being connected to now.
            address = host;
            start();
        }
        return socket;
    }
    return connectWithDeadline;
}
//# sourceMappingURL=websocket-connect.js.map