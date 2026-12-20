"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Push event stream over WebSocket.
 *
 * Alarm.com pushes panel and sensor activity over a WebSocket authenticated by
 * a short-lived token. The stream is treated strictly as a *hint*: an event
 * tells the platform which device changed, and the platform then re-reads that
 * device's real state. Decoding each event's payload into a state would mean
 * depending on several hundred undocumented event codes, and being wrong about
 * one of them in a security integration is not an acceptable failure mode.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.EventStream = void 0;
exports.formatDuration = formatDuration;
const ws_1 = __importDefault(require("ws"));
const settings_1 = require("../settings");
const errors_1 = require("../errors");
const events_1 = require("../types/events");
const failure_log_level_1 = require("../utils/failure-log-level");
const retry_1 = require("../utils/retry");
const sanitizers_1 = require("../utils/sanitizers");
const websocket_connect_1 = require("./websocket-connect");
/** What each WebSocket close code means, in the words the log uses. */
const CLOSE_CODES = {
    1000: 'normal closure',
    1001: 'server going away',
    1002: 'protocol error',
    1003: 'unsupported data',
    1006: 'connection dropped',
    1007: 'invalid data',
    1008: 'policy violation',
    1009: 'message too big',
    1010: 'extension required',
    1011: 'server error',
    1012: 'service restart',
    1013: 'try again later',
    1014: 'bad gateway',
};
/** Formats a duration as "45s", "12m 5s" or "3h 12m". */
function formatDuration(ms) {
    const totalSec = Math.max(0, Math.round(ms / settings_1.MS_PER_SECOND));
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    }
    if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
}
/** Maintains a live connection to the Alarm.com event stream. */
class EventStream {
    #log;
    #requestToken;
    #onDeviceEvent;
    #onUnavailable;
    #onReconnect;
    #onRecovered;
    /** The socket currently carrying push traffic. */
    #socket = null;
    /**
     * In-flight refresh handshake. Kept separate from {@link #socket} so a
     * timed-out cutover can be abandoned without killing the live connection.
     */
    #candidate = null;
    #reconnectTimer = null;
    #refreshTimer = null;
    #recoveryTimer = null;
    /** Fires when the live socket's token runs out, unless a refresh replaced it first. */
    #expiryTimer = null;
    #consecutiveFailures = 0;
    #isStopped = false;
    #isConnecting = false;
    #hadConnected = false;
    /** True after giving up until a recovery attempt succeeds. */
    #hasGivenUp = false;
    /**
     * Give-up cycles since the last connection that lasted.
     *
     * Each recovery cycle resets the failure counters, so without this a
     * prolonged Alarm.com outage re-emitted the whole "gave up, falling back to
     * polling" warning set every recovery interval, forever.
     */
    #giveUpCount = 0;
    /**
     * What the failure that led to the latest reconnect or give-up was.
     *
     * `token` when Alarm.com's API would not issue a stream token. That API is
     * the one the plugin polls, so it tells the stream when it answers again.
     */
    #lastFailure = null;
    /** Whether {@link retryAfterApiRecovery} has retried since the last connection that lasted. */
    #hasRetriedAfterApiRecovery = false;
    #lastEventAt = null;
    /** When the live socket opened, for how long it lasted. */
    #liveSince = null;
    /**
     * When push updates last came up: the first connection, or the end of a
     * drop. Routine refreshes replace the socket every few minutes without
     * interrupting push, so a drop's line counts from here, not from the last
     * refresh.
     */
    #upSince = null;
    /**
     * When the live socket's token arrived. Its refresh and expiry are timed
     * from this, not from the open: a token reused after a connection nobody
     * answered is already some seconds old when its socket opens.
     */
    #liveTokenAt = null;
    /** Failed refreshes since the live socket opened, for backing off. */
    #refreshFailures = 0;
    /** When the live socket was lost; cleared on the next successful open. */
    #disconnectedAt = null;
    /** Completes a pending {@link #connect} handshake wait when stop interrupts it. */
    #handshakeSettle = null;
    /**
     * Bumped on every cutover / {@link stop} so a superseded socket's open/close
     * handlers cannot schedule another reconnect or refresh.
     */
    #connectGeneration = 0;
    /**
     * Why the next successful open after the first should be logged the way it is.
     * Proactive token refresh is routine; unexpected drops are what operators care about.
     */
    #connectReason = 'initial';
    /** Gives each socket's server a few seconds to answer the connection. */
    #createConnection = (0, websocket_connect_1.createTlsConnector)(settings_1.WEBSOCKET_CONNECT_TIMEOUT_MS);
    /** The token the connection in progress was opened with. */
    #attemptToken = null;
    /** The token of a connection no server answered, so it was never presented. */
    #unusedToken = null;
    /** Connections in a row that no server answered. */
    #noAnswerStreak = 0;
    /** Wake {@link start} calls that wait out a run of quick retries. */
    #startWaiters = new Set();
    constructor(options) {
        this.#log = options.log;
        this.#requestToken = options.requestToken;
        this.#onDeviceEvent = options.onDeviceEvent;
        this.#onUnavailable = options.onUnavailable;
        this.#onReconnect = options.onReconnect;
        this.#onRecovered = options.onRecovered;
    }
    /** Whether a socket is currently open. */
    get isConnected() {
        return this.#socket?.readyState === ws_1.default.OPEN;
    }
    /**
     * Whether the live socket is closing: Alarm.com closed it, or it failed,
     * and its close event has not come yet.
     *
     * `ws` always sends that event: in most cases at once, and otherwise when
     * its 30-second close timer runs out. The event reports the drop and starts
     * the reconnect. Until then a refresh must not close the socket, because
     * that would remove the event's listener: the drop would go unlogged, and
     * the next socket would be logged as a routine refresh. Nor may a refresh
     * report the drop itself, or the drop would be reported twice.
     */
    #isLiveSocketClosing() {
        return this.#socket?.readyState === ws_1.default.CLOSING;
    }
    /** In-memory status for diagnostics; never touches the network. */
    getStatus() {
        const isConnected = this.isConnected;
        return {
            isConnected,
            isConnecting: this.#isConnecting && !isConnected,
            isClosed: this.#isStopped || this.#socket?.readyState === ws_1.default.CLOSED,
            lastEventAgeSec: this.#lastEventAt === null
                ? null
                : Math.round((Date.now() - this.#lastEventAt) / settings_1.MS_PER_SECOND),
            disconnectAgeSec: isConnected || this.#disconnectedAt === null
                ? null
                : Math.round((Date.now() - this.#disconnectedAt) / settings_1.MS_PER_SECOND),
        };
    }
    /** Open the stream and keep it open until {@link stop} is called. */
    async start() {
        this.#isStopped = false;
        this.#hasGivenUp = false;
        this.#giveUpCount = 0;
        // Reset with the rest, or a restart after a give-up would abandon the stream
        // on its first attempt using counters from the previous run.
        this.#consecutiveFailures = 0;
        this.#lastFailure = null;
        this.#hasRetriedAfterApiRecovery = false;
        this.#noAnswerStreak = 0;
        this.#attemptToken = null;
        this.#unusedToken = null;
        this.#upSince = null;
        this.#hadConnected = false;
        this.#disconnectedAt = null;
        this.#connectReason = 'initial';
        // Idempotent: a second start must not leave a prior reconnect/refresh timer armed.
        this.#clearTimers();
        await this.#connect();
        await this.#waitOutQuickRetries();
    }
    /**
     * Wait while a run of quick retries after an unanswered connection goes on.
     *
     * A server that leaves the first connection unanswered usually answers the
     * next try, seconds later. Without this wait, startup announced Ready in
     * the two seconds between the tries, and its first diagnostics line called
     * the stream closed. The wait ends when a socket opens, when a failure
     * takes the usual backoff, or when the stream stops. The run itself ends
     * after {@link WEBSOCKET_NO_ANSWER_RETRIES} retries, so the wait is bounded.
     */
    async #waitOutQuickRetries() {
        while (this.#isQuickRetryRunning()) {
            // Held, like the rate limiter's pacing wait, because the caller of start
            // is awaiting it. Between two tries this timer is the only thing left,
            // and an unref'd one lets a process with nothing else running exit
            // there, with start never settled. Retries nobody waits on stay unref'd.
            this.#reconnectTimer?.ref();
            await new Promise((resolve) => {
                this.#startWaiters.add(resolve);
            });
        }
    }
    /** Whether a quick retry after an unanswered connection is waiting or under way. */
    #isQuickRetryRunning() {
        return !this.#isStopped
            && !this.isConnected
            && this.#noAnswerStreak > 0
            && (this.#reconnectTimer !== null || this.#isConnecting);
    }
    /** Let each waiting {@link start} check again whether the run is over. */
    #wakeStartWaiters() {
        const waiters = [...this.#startWaiters];
        this.#startWaiters.clear();
        for (const wake of waiters) {
            wake();
        }
    }
    /**
     * Try again now if the stream gave up because Alarm.com would not issue a
     * token, instead of waiting out the recovery interval.
     *
     * The token comes from the same API the plugin polls. During an API outage
     * every attempt fails within seconds and the stream gives up. Waiting out the
     * recovery interval after the API comes back would leave push updates off for
     * up to 15 minutes while reads already work. The platform calls this
     * after every successful read, so it does nothing unless the stream is
     * waiting on exactly that. At most once per outage, so a token request that
     * keeps failing while reads work does not start new attempts on every poll.
     */
    retryAfterApiRecovery() {
        if (this.#isStopped
            || this.#recoveryTimer === null
            || this.#lastFailure !== 'token'
            || this.#hasRetriedAfterApiRecovery) {
            return;
        }
        clearTimeout(this.#recoveryTimer);
        this.#recoveryTimer = null;
        this.#hasRetriedAfterApiRecovery = true;
        this.#log.debug('WebSocket retrying now that Alarm.com answers again');
        this.#consecutiveFailures = 0;
        this.#connectReason = 'drop';
        void this.#connect();
    }
    /** Close the stream and cancel all timers. */
    stop() {
        this.#isStopped = true;
        this.#unusedToken = null;
        this.#connectGeneration++;
        this.#isConnecting = false;
        this.#clearTimers();
        this.#settleHandshake();
        this.#disposeCandidate();
        this.#disposeSocket();
        // A start waiting between two quick retries has no attempt to end.
        this.#wakeStartWaiters();
    }
    #settleHandshake() {
        const settle = this.#handshakeSettle;
        this.#handshakeSettle = null;
        settle?.();
    }
    #clearTimers() {
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = null;
        }
        if (this.#recoveryTimer) {
            clearTimeout(this.#recoveryTimer);
            this.#recoveryTimer = null;
        }
        this.#clearExpiryTimer();
    }
    #clearExpiryTimer() {
        if (this.#expiryTimer) {
            clearTimeout(this.#expiryTimer);
            this.#expiryTimer = null;
        }
    }
    /**
     * Treat the live socket as dropped once its token has run out.
     *
     * Alarm.com stops sending on it then and does not always close it. Waiting
     * for a failed refresh to notice left Health saying "connected" for up to
     * a minute and a half after the stream had gone quiet.
     */
    #armExpiryTimer() {
        this.#clearExpiryTimer();
        const socket = this.#socket;
        const delayMs = Math.max(0, this.#tokenExpiresAt() - Date.now());
        this.#expiryTimer = setTimeout(() => {
            this.#expiryTimer = null;
            // Only the socket it was armed for, and only while it is open. A socket
            // that already closed is the drop path's, and a reconnect is not expired.
            if (this.#socket === socket && socket?.readyState === ws_1.default.OPEN) {
                this.#dropExpiredSocket();
            }
        }, delayMs);
        this.#expiryTimer.unref?.();
    }
    /** When the live socket's token runs out. */
    #tokenExpiresAt() {
        return (this.#liveTokenAt ?? this.#liveSince ?? Date.now()) + settings_1.WEBSOCKET_TOKEN_LIFETIME_MS;
    }
    /** Hand a socket past its token to the drop path, which backs off and gives up to polling. */
    #dropExpiredSocket() {
        if (this.#isStopped || !this.#socket) {
            return;
        }
        // Only a refresh that kept failing lets the token run out, so this is the
        // first sign of an outage on the stream.
        this.#log.warn('WebSocket token expired: reconnecting');
        this.#upSince = null;
        this.#forgetFailuresIfLasted();
        // Supersedes a refresh still fetching its token or opening its candidate.
        this.#connectGeneration++;
        this.#isConnecting = false;
        this.#disposeCandidate();
        this.#disposeSocket();
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = null;
        }
        this.#connectReason = 'drop';
        this.#scheduleReconnect('socket');
    }
    /**
     * Decide which host the stream token may be sent to.
     *
     * The endpoint arrives inside a JSON response, and the token is appended to
     * it as a query parameter. Using it unchecked means whoever controls that one
     * field controls where a live credential for a home security system is sent,
     * and a `ws://` value would additionally send it in clear text. Neither is
     * acceptable for a value this sensitive, so an endpoint that is not TLS on an
     * Alarm.com host is refused in favour of the known-good default.
     */
    #resolveEndpoint(endpoint) {
        if (!endpoint) {
            return settings_1.DEFAULT_WEBSOCKET_ENDPOINT;
        }
        try {
            const { protocol, hostname } = new URL(endpoint);
            const isAlarmComHost = hostname === settings_1.ALARM_COM_APEX_HOST
                || hostname.endsWith(settings_1.WEBSOCKET_HOST_SUFFIX);
            if (protocol === 'wss:' && isAlarmComHost) {
                return endpoint;
            }
            this.#log.warn(`Ignoring a WebSocket endpoint Alarm.com reported as ${protocol}//${hostname}, `
                + 'which is not a secure alarm.com address. Using the default instead.');
        }
        catch {
            this.#log.warn('Ignoring an unparseable WebSocket endpoint. Using the default instead.');
        }
        return settings_1.DEFAULT_WEBSOCKET_ENDPOINT;
    }
    async #connect() {
        if (this.#isStopped) {
            return;
        }
        if (this.#connectReason === 'refresh' && this.#isLiveSocketClosing()) {
            this.#log.debug('WebSocket refresh skipped: the live socket is closing');
            return;
        }
        const attempt = this.#beginAttempt();
        try {
            // A refresh races the live socket's token, so its request fails fast and
            // the stream's own refresh retries get the rest of the window. A drop has
            // no such deadline and keeps the usual timeout and retries.
            const token = this.#takeUnusedToken() ?? {
                value: await this.#requestToken(attempt.shouldDeferDispose
                    ? { timeoutMs: settings_1.WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS, maxAttempts: 1 }
                    : {}),
                fetchedAt: Date.now(),
            };
            if (!this.#stillOwnsConnection(attempt)) {
                return;
            }
            this.#attemptToken = token;
            await this.#openSocket(attempt, token.value);
        }
        catch (error) {
            this.#handleConnectFailure(attempt, error);
        }
        finally {
            // Each attempt that ends may end the run of quick retries that start waits on.
            this.#wakeStartWaiters();
        }
    }
    /** The token of the last unanswered connection, while it is recent enough to reuse. */
    #takeUnusedToken() {
        const token = this.#unusedToken;
        this.#unusedToken = null;
        if (token === null || Date.now() - token.fetchedAt > settings_1.WEBSOCKET_TOKEN_REUSE_MS) {
            return null;
        }
        return token;
    }
    /**
     * Claim ownership of the next connection and describe the attempt.
     *
     * On proactive refresh the live socket is kept through token fetch *and* the
     * candidate handshake (make-before-break). Disposing first opened a silent
     * push outage for the whole token/login path, and a hung upgrade turned a
     * routine refresh into a real outage plus a noisy WARN/INFO pair.
     */
    #beginAttempt() {
        const shouldDeferDispose = this.#connectReason === 'refresh' && this.isConnected;
        const generationBeforeFetch = this.#connectGeneration;
        // A refresh that finds the live socket gone is a drop now. Its own run of
        // unanswered connections starts over, so the outage's first line shows.
        if (this.#connectReason === 'refresh' && !shouldDeferDispose) {
            this.#noAnswerStreak = 0;
        }
        if (!shouldDeferDispose) {
            this.#connectGeneration++;
            this.#disposeCandidate();
            this.#disposeSocket();
        }
        this.#settleHandshake();
        this.#isConnecting = true;
        return {
            shouldDeferDispose,
            isSuperseded: () => (shouldDeferDispose
                ? generationBeforeFetch !== this.#connectGeneration
                : generationBeforeFetch + 1 !== this.#connectGeneration),
        };
    }
    /** Whether this attempt should still cut a socket over after its token fetch. */
    #stillOwnsConnection(attempt) {
        if (this.#isStopped) {
            if (!attempt.isSuperseded()) {
                this.#isConnecting = false;
            }
            return false;
        }
        if (attempt.isSuperseded()) {
            // A concurrent connect (usually the drop path) owns the socket now.
            return false;
        }
        if (attempt.shouldDeferDispose && (this.#reconnectTimer || !this.isConnected)) {
            // A drop during the token fetch owns recovery; abandon this cutover.
            this.#isConnecting = false;
            return false;
        }
        return true;
    }
    /** Open a socket and wait for its handshake to settle. */
    async #openSocket(attempt, { token, endpoint }) {
        const target = this.#resolveEndpoint(endpoint);
        // The token must be appended raw. It is not an opaque value: it arrives
        // already percent-escaped and containing structural `&` and `=`, so it
        // expands into several query parameters rather than one. Encoding it
        // turns those separators into literals and the upgrade is refused with
        // HTTP 401. Verified against a live account with both this client and
        // Node's built-in one.
        const url = `${target}?auth=${token}`;
        this.#log.debug(`Connecting to WebSocket: ${target}`);
        if (attempt.shouldDeferDispose && this.isConnected) {
            // Make-before-break: open a candidate beside the live socket. Bump
            // generation so a superseded refresh cannot promote a stale candidate,
            // but keep the live socket's handlers keyed on socket identity so push
            // frames keep flowing during the handshake.
            this.#connectGeneration++;
            this.#disposeCandidate();
            const candidate = new ws_1.default(url, { createConnection: this.#createConnection });
            this.#candidate = candidate;
            await this.#awaitHandshake(candidate, {
                generation: this.#connectGeneration,
                isRefreshCandidate: true,
            });
            return;
        }
        this.#disposeCandidate();
        this.#disposeSocket();
        const socket = new ws_1.default(url, { createConnection: this.#createConnection });
        this.#socket = socket;
        await this.#awaitHandshake(socket, {
            generation: this.#connectGeneration,
            isRefreshCandidate: false,
        });
    }
    /**
     * Wait for the first open or close on a freshly opened socket.
     *
     * Callers at startup need their "connected" or failure line to land before
     * Ready is announced. Reconnects take the same path; there the await merely
     * holds the reconnect timer's callback.
     */
    #awaitHandshake(socket, options) {
        const { generation, isRefreshCandidate } = options;
        return new Promise((resolve) => {
            let isSettled = false;
            const handshake = { timer: null };
            const settle = () => {
                if (isSettled) {
                    return;
                }
                isSettled = true;
                if (handshake.timer) {
                    clearTimeout(handshake.timer);
                }
                this.#handshakeSettle = null;
                resolve();
            };
            this.#handshakeSettle = settle;
            const ctx = {
                isRefreshCandidate,
                isCurrentGeneration: () => generation === this.#connectGeneration,
                isLiveSocket: () => this.#socket === socket,
                isCandidateSocket: () => this.#candidate === socket,
            };
            // Do not block platform Ready forever if Alarm.com never completes the
            // upgrade. A hung *refresh* candidate is abandoned quietly; a hung
            // drop/initial socket is an outage and reconnects loudly.
            handshake.timer = setTimeout(() => {
                this.#onHandshakeTimeout(ctx, settle);
            }, settings_1.WEBSOCKET_HANDSHAKE_TIMEOUT_MS);
            socket.on('open', () => {
                this.#onHandshakeOpen(socket, ctx, settle);
            });
            socket.on('message', (data) => {
                // Live socket identity, not generation: during make-before-break the
                // candidate bumps generation while the live socket must keep delivering.
                if (ctx.isLiveSocket()) {
                    this.#handleMessage(data);
                }
            });
            // One failure per socket is reported. Closing a refused upgrade makes ws
            // emit its own "closed before the connection was established" error,
            // which would otherwise be a second error line for the same failure.
            let hasReportedFailure = false;
            // Whether no server answered the connection, which is retried sooner.
            let isNoAnswer = false;
            const reportFailure = (message) => {
                this.#onHandshakeTransportFailure(ctx, message, hasReportedFailure, isNoAnswer);
                hasReportedFailure = true;
            };
            socket.on('error', (error) => {
                isNoAnswer ||= error instanceof errors_1.ConnectionNoAnswerError;
                reportFailure(`WebSocket error: ${error.message || 'Unknown error'}`);
            });
            socket.on('close', (code) => {
                this.#onHandshakeClose(ctx, code, settle, isNoAnswer);
            });
            // Emitted when the HTTP upgrade is rejected. The status code is the one
            // piece of information that distinguishes a bad token from a blocked
            // client, and it is not available anywhere else. The wording is the one
            // ws uses when nothing listens for this event.
            socket.on('unexpected-response', (_request, response) => {
                reportFailure(`WebSocket error: Unexpected server response: ${response.statusCode}`);
                // With a listener here, ws leaves the refused request open, so the
                // refusal waited out the handshake timeout. Closing aborts it now, and
                // the close that follows takes the usual path.
                socket.close();
            });
        });
    }
    #onHandshakeTimeout(ctx, settle) {
        if (!ctx.isCurrentGeneration()) {
            settle();
            return;
        }
        this.#isConnecting = false;
        if (ctx.isRefreshCandidate && ctx.isCandidateSocket() && this.isConnected) {
            this.#log.debug(`WebSocket refresh timed out after ${settings_1.WEBSOCKET_HANDSHAKE_TIMEOUT_MS}ms; `
                + 'keeping the live socket');
            this.#disposeCandidate();
            settle();
            if (!this.#isStopped) {
                this.#scheduleRefreshRetry();
            }
            return;
        }
        if (ctx.isRefreshCandidate && ctx.isCandidateSocket() && this.#isLiveSocketClosing()) {
            this.#log.debug('WebSocket refresh timed out while the live socket is closing');
            this.#disposeCandidate();
            settle();
            return;
        }
        if (!ctx.isLiveSocket() && !ctx.isCandidateSocket()) {
            settle();
            return;
        }
        this.#logOutage('error', 'WebSocket connection timeout');
        this.#disposeCandidate();
        this.#disposeSocket();
        settle();
        if (!this.#isStopped) {
            this.#scheduleReconnect('socket');
        }
    }
    #onHandshakeOpen(socket, ctx, settle) {
        if (!ctx.isCurrentGeneration()) {
            settle();
            return;
        }
        if (ctx.isRefreshCandidate) {
            if (!ctx.isCandidateSocket()) {
                settle();
                return;
            }
            // Promote the candidate; only now tear down the previous live socket.
            const previous = this.#socket;
            this.#candidate = null;
            this.#socket = socket;
            this.#closeSocket(previous);
            this.#handleOpen();
            settle();
            return;
        }
        if (!ctx.isLiveSocket()) {
            settle();
            return;
        }
        this.#handleOpen();
        settle();
    }
    #onHandshakeClose(ctx, code, settle, isNoAnswer) {
        if (ctx.isRefreshCandidate && ctx.isCandidateSocket()) {
            this.#candidate = null;
            this.#isConnecting = false;
            if (this.isConnected && !this.#isStopped) {
                if (isNoAnswer) {
                    this.#scheduleNoAnswerRetry();
                }
                else {
                    this.#log.debug(`WebSocket refresh closed with code ${code}; keeping the live socket`);
                    this.#scheduleRefreshRetry();
                }
            }
            else if (!this.#isStopped && !this.#isLiveSocketClosing()) {
                // Defensive: not reached today. A candidate opens only beside an open
                // socket, and every path that ends the live socket ends the candidate
                // first. Here the live socket is closing, and its own close reports
                // the drop. Kept so that a future path that ends the live socket
                // without ending the candidate still reconnects.
                this.#handleClose(code);
            }
            settle();
            return;
        }
        // Live close is keyed on socket identity, not generation: a refresh
        // candidate bumps generation while the live socket must still recover.
        if (ctx.isLiveSocket()) {
            this.#disposeCandidate();
            if (!this.#isStopped) {
                this.#handleClose(code, isNoAnswer);
            }
        }
        settle();
    }
    /**
     * Surface a transport failure, or keep it quiet when a refresh candidate
     * fails while the live socket still decides the outcome.
     *
     * @param isFollowUp Another failure on this socket was already reported.
     * @param isNoAnswer No server answered. {@link #logNoAnswer} picks the level.
     */
    #onHandshakeTransportFailure(ctx, message, isFollowUp, isNoAnswer) {
        if (!ctx.isCurrentGeneration() || this.#logRefreshFailureQuietly(ctx, message)) {
            return;
        }
        if (ctx.isLiveSocket() || ctx.isCandidateSocket()) {
            if (isFollowUp) {
                this.#log.debug(message);
            }
            else if (isNoAnswer) {
                this.#logNoAnswer(message);
            }
            else {
                this.#logOutage('error', message);
            }
        }
    }
    /**
     * Log a connection that no server answered, at the level that matches what
     * it means for push updates.
     *
     * The first of a run is a warning, because the next try, seconds later, is
     * usually answered. The last quick try is an error, because the stream
     * backs off after it and push updates are down. The tries between them are
     * not news and stay at debug.
     */
    #logNoAnswer(message) {
        if (this.#noAnswerStreak === 0) {
            this.#logOutage('warn', message);
        }
        else if (this.#noAnswerStreak >= settings_1.WEBSOCKET_NO_ANSWER_RETRIES) {
            this.#logOutage('error', message);
        }
        else {
            this.#log.debug(message);
        }
    }
    /**
     * Log a refresh candidate's failure at debug while the live socket decides
     * the outcome, and say whether it did.
     *
     * While the live socket is open, push still arrives on it and the refresh is
     * retried. While it is closing, its own close event reports the drop.
     */
    #logRefreshFailureQuietly(ctx, message) {
        if (!ctx.isRefreshCandidate || !ctx.isCandidateSocket()) {
            return false;
        }
        if (this.isConnected) {
            this.#log.debug(`WebSocket refresh failed (${message}); keeping the live socket`);
            return true;
        }
        if (this.#isLiveSocketClosing()) {
            this.#log.debug(`WebSocket refresh failed (${message}) while the live socket is closing`);
            return true;
        }
        return false;
    }
    /**
     * Decide what a failed connect attempt means.
     *
     * Four outcomes, and telling them apart is the whole job: the stream was
     * stopped, another attempt took over, a refresh failed while the old socket
     * is still carrying traffic, or push updates are genuinely down.
     */
    #handleConnectFailure(attempt, error) {
        if (this.#isStopped || attempt.isSuperseded()) {
            return;
        }
        // Drop already owns recovery, so the abandoned refresh fetch is bookkeeping
        // rather than an outage. Warning here would report a problem the plugin has
        // already handled, on a path that runs whenever a socket is replaced.
        if (attempt.shouldDeferDispose && (this.#reconnectTimer || !this.isConnected)) {
            this.#isConnecting = false;
            this.#log.debug(`WebSocket refresh abandoned after a drop: ${(0, sanitizers_1.sanitizeError)(error)}`);
            return;
        }
        this.#isConnecting = false;
        // Refresh failed but the old socket is still healthy — keep it and retry
        // the cutover soon. Debug only: push updates are still arriving, so nothing
        // the user could act on has gone wrong, and the retry is automatic.
        if (attempt.shouldDeferDispose && this.isConnected) {
            this.#log.debug(`WebSocket refresh token request failed; keeping the live socket: ${(0, sanitizers_1.sanitizeError)(error)}`);
            this.#scheduleRefreshRetry();
            return;
        }
        // The full error carries the URL and request tag that tie it to the API
        // client's own debug lines; the line people read gets the short form.
        this.#log.debug(`WebSocket token request failed: ${(0, sanitizers_1.sanitizeError)(error)}`);
        this.#logOutage('error', `Failed to create WebSocket: ${(0, failure_log_level_1.shortFailureReason)(error)}`);
        this.#scheduleReconnect('token');
    }
    /**
     * Close a socket without scheduling a drop-reconnect.
     *
     * Must tolerate every readyState. Aborting a CONNECTING handshake makes `ws`
     * emit `'error'` (via `abortHandshake` / `nextTick`); after
     * `removeAllListeners()` that becomes an uncaught exception and kills the
     * child bridge. Keep a no-op listener through `close()`.
     */
    #closeSocket(socket) {
        if (!socket) {
            return;
        }
        socket.removeAllListeners();
        socket.on('error', () => { });
        if (socket.readyState !== ws_1.default.CLOSED) {
            socket.close();
        }
    }
    /** Drop the live socket and record the disconnect for health. */
    #disposeSocket() {
        if (!this.#socket) {
            return;
        }
        const wasOpen = this.#socket.readyState === ws_1.default.OPEN;
        const socket = this.#socket;
        this.#socket = null;
        this.#liveSince = null;
        this.#liveTokenAt = null;
        this.#clearExpiryTimer();
        if (wasOpen || this.#hadConnected) {
            this.#noteDisconnect();
        }
        this.#closeSocket(socket);
    }
    /** Drop an abandoned refresh candidate without touching the live socket. */
    #disposeCandidate() {
        if (!this.#candidate) {
            return;
        }
        const socket = this.#candidate;
        this.#candidate = null;
        this.#closeSocket(socket);
    }
    #noteDisconnect() {
        if (this.#disconnectedAt === null) {
            this.#disconnectedAt = Date.now();
        }
    }
    /**
     * Forget earlier failures once the live socket has lasted
     * {@link WEBSOCKET_STABLE_AFTER_MS}.
     *
     * Checked when the live socket is lost or replaced, rather than when it
     * opens. A socket that Alarm.com accepts and closes at once must keep
     * counting toward a give-up, or it reconnects forever at the first backoff.
     */
    #forgetFailuresIfLasted() {
        if (this.#liveSince === null || Date.now() - this.#liveSince < settings_1.WEBSOCKET_STABLE_AFTER_MS) {
            return;
        }
        this.#consecutiveFailures = 0;
        this.#giveUpCount = 0;
        this.#lastFailure = null;
        this.#hasRetriedAfterApiRecovery = false;
    }
    /**
     * Log a line about losing or regaining the stream, at `level` until the
     * stream has given up once.
     *
     * Every close, failure and reconnect is shown, so a drop and its recovery
     * read as a pair. After a give-up the stream retries every recovery
     * interval for as long as Alarm.com stays down; repeating the whole set each
     * time would say nothing new, so later cycles stay at debug until a connection
     * succeeds.
     */
    #logOutage(level, message) {
        if (this.#giveUpCount > 0) {
            this.#log.debug(message);
            return;
        }
        this.#log[level](message);
    }
    /**
     * Run a caller-supplied callback without letting it reach the event loop.
     *
     * These fire inside `ws` listeners, where an uncaught exception is not a
     * logged error but a dead child bridge — the same failure mode
     * {@link #disposeSocket} already guards against on the error channel.
     */
    #notify(name, callback) {
        try {
            callback?.();
        }
        catch (error) {
            const label = typeof name === 'string' ? name : name();
            this.#log.warn(`WebSocket ${label} handler failed: ${(0, sanitizers_1.sanitizeError)(error)}`);
        }
    }
    #handleOpen() {
        this.#isConnecting = false;
        const tokenAt = this.#attemptToken?.fetchedAt ?? Date.now();
        this.#noAnswerStreak = 0;
        this.#attemptToken = null;
        this.#unusedToken = null;
        // On a refresh, the socket being replaced is still the live one here.
        this.#forgetFailuresIfLasted();
        this.#liveSince = Date.now();
        this.#liveTokenAt = tokenAt;
        this.#refreshFailures = 0;
        this.#armExpiryTimer();
        this.#disconnectedAt = null;
        const reason = this.#connectReason;
        this.#connectReason = 'drop';
        const wasGivenUp = this.#hasGivenUp;
        this.#hasGivenUp = false;
        if (!(this.#hadConnected && reason === 'refresh') || this.#upSince === null) {
            this.#upSince = Date.now();
        }
        if (this.#hadConnected && reason === 'refresh') {
            // Scheduled token refresh — routine, not an outage. It happens every few
            // minutes, so a line at info for each one would bury everything else.
            this.#log.debug('WebSocket refreshed');
        }
        else if (this.#giveUpCount > 0 && this.#consecutiveFailures > 0) {
            // After a give-up, a socket that opens and closes at once opens on every
            // attempt. Only the first attempt of each recovery cycle is shown, like
            // the rest of that cycle.
            this.#log.debug('WebSocket authenticated and ready');
        }
        else {
            // The first connection, or the end of a drop. The drop itself was
            // logged when it happened, so this line closes the pair.
            this.#log.info('WebSocket authenticated and ready');
            if (this.#hadConnected) {
                this.#notify('reconnect', this.#onReconnect);
            }
        }
        this.#hadConnected = true;
        if (wasGivenUp) {
            this.#notify('recovered', this.#onRecovered);
        }
        this.#scheduleRefresh();
    }
    /**
     * Proactively reconnect before the token expires.
     *
     * Must run *before* Alarm.com drops the socket (~5 minutes). Refreshing at or
     * after that mark races the server close; the drop path wins and would log a
     * reconnect every cycle. Make-before-break keeps the live socket through the
     * candidate handshake so a hung upgrade is a quiet retry rather than an
     * outage. Jitter subtracts from the interval so refresh always lands early.
     * Multiple instances still desynchronize.
     */
    #scheduleRefresh() {
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
        }
        const jitter = Math.random() * settings_1.WEBSOCKET_REFRESH_JITTER_MS;
        const tokenAgeMs = Date.now() - (this.#liveTokenAt ?? Date.now());
        const delayMs = Math.max(settings_1.WEBSOCKET_RECONNECT_BASE_MS, settings_1.WEBSOCKET_REFRESH_INTERVAL_MS - jitter - tokenAgeMs);
        this.#refreshTimer = setTimeout(() => {
            // Cleared like every other timer callback here. Leaving a fired handle in
            // place makes any future `if (this.#refreshTimer)` guard read a lie.
            this.#refreshTimer = null;
            this.#log.debug('WebSocket refreshing before its token expires');
            this.#reconnect('refresh');
        }, delayMs);
        this.#refreshTimer.unref?.();
    }
    /**
     * Retry a failed refresh cutover without disposing the live socket, until
     * that socket's token has run out.
     *
     * This used to retry every five seconds for as long as refreshes failed,
     * with no backoff and no give-up, while a socket Alarm.com had stopped
     * sending on still read as connected. Retries now back off, and are not
     * scheduled past the token's expiry by more than the shortest wait. At expiry
     * {@link #dropExpiredSocket} hands the socket to the drop path, which backs
     * off and gives up to polling.
     */
    #scheduleRefreshRetry() {
        if (this.#isStopped || this.#reconnectTimer) {
            return;
        }
        this.#noAnswerStreak = 0;
        const expiresAt = this.#tokenExpiresAt();
        if (Date.now() >= expiresAt) {
            this.#dropExpiredSocket();
            return;
        }
        this.#refreshFailures++;
        const backoffMs = (0, retry_1.computeBackoffMs)(this.#refreshFailures, settings_1.WEBSOCKET_RECONNECT_BASE_MS, settings_1.WEBSOCKET_RECONNECT_MAX_MS);
        const delayMs = Math.max(settings_1.WEBSOCKET_RECONNECT_BASE_MS, Math.min(backoffMs, expiresAt - Date.now()));
        this.#log.debug(`WebSocket refresh retrying in ${Math.round(delayMs / settings_1.MS_PER_SECOND)}s; keeping the live socket`);
        this.#connectReason = 'refresh';
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            this.#reconnect('refresh');
        }, delayMs);
        this.#reconnectTimer.unref?.();
    }
    /**
     * @param isNoAnswer No server answered the connection, so it never opened
     *   and its error line already said why.
     */
    #handleClose(code, isNoAnswer = false) {
        if (this.#isStopped) {
            return;
        }
        this.#forgetFailuresIfLasted();
        this.#isConnecting = false;
        this.#noteDisconnect();
        this.#clearExpiryTimer();
        if (!isNoAnswer) {
            // How long push had been up, when it was up at all.
            const after = this.#upSince === null ? '' : ` after ${formatDuration(Date.now() - this.#upSince)}`;
            this.#logOutage('info', code === 1000
                ? `WebSocket closed normally by remote${after}`
                : `WebSocket closed: ${code} (${CLOSE_CODES[code] ?? 'unknown'})${after}`);
        }
        // Push is down until a connection opens that is not a routine refresh.
        this.#upSince = null;
        // Drop path owns the next connect. Cancel a pending proactive refresh or
        // refresh-retry so neither can race the backoff into a second socket.
        if (this.#refreshTimer) {
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = null;
        }
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        this.#connectReason = 'drop';
        if (isNoAnswer) {
            this.#scheduleNoAnswerRetry();
        }
        else {
            this.#scheduleReconnect('socket');
        }
    }
    /**
     * Try again soon after no server answered the connection.
     *
     * Nothing answered, so a quick retry adds no load to a server that is
     * answering. The token was never presented and is reused for a while, so
     * Alarm.com's API, which is answering, gets no extra requests. The next
     * lookup may name another server; if it does not, the same address often
     * answers the next connection. A failure where a server did answer keeps
     * the usual backoff.
     *
     * A refresh retries this way until the live socket's token runs out. After
     * a drop, a run of quick retries counts as one step of the usual backoff, so
     * a long outage still ends in a give-up.
     */
    #scheduleNoAnswerRetry() {
        if (this.#isStopped || this.#reconnectTimer || this.#recoveryTimer) {
            return;
        }
        this.#unusedToken = this.#attemptToken;
        this.#noAnswerStreak++;
        const isRefresh = this.isConnected;
        const delaySec = Math.round(settings_1.WEBSOCKET_NO_ANSWER_RETRY_MS / settings_1.MS_PER_SECOND);
        if (isRefresh) {
            if (Date.now() + settings_1.WEBSOCKET_NO_ANSWER_RETRY_MS >= this.#tokenExpiresAt()) {
                this.#dropExpiredSocket();
                return;
            }
            this.#log.debug(`WebSocket refresh retrying in ${delaySec}s; keeping the live socket`);
        }
        else if (this.#noAnswerStreak > settings_1.WEBSOCKET_NO_ANSWER_RETRIES) {
            this.#noAnswerStreak = 0;
            this.#scheduleReconnect('socket');
            return;
        }
        else if (this.#noAnswerStreak === 1) {
            this.#logOutage('info', `WebSocket reconnecting in ${delaySec}s`);
        }
        else {
            this.#log.debug(`WebSocket reconnecting in ${delaySec}s`);
        }
        const reason = isRefresh ? 'refresh' : 'drop';
        this.#connectReason = reason;
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            this.#reconnect(reason);
        }, settings_1.WEBSOCKET_NO_ANSWER_RETRY_MS);
        this.#reconnectTimer.unref?.();
    }
    #reconnect(reason = 'drop') {
        // Cancel a pending drop-reconnect so a refresh cannot race it into a
        // second concurrent #connect (two live sockets, doubled refresh cadence).
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = null;
        }
        this.#connectReason = reason;
        void this.#connect();
    }
    #scheduleReconnect(failure) {
        if (this.#isStopped || this.#reconnectTimer || this.#recoveryTimer) {
            return;
        }
        this.#lastFailure = failure;
        this.#consecutiveFailures++;
        this.#noAnswerStreak = 0;
        if (this.#consecutiveFailures > settings_1.WEBSOCKET_MAX_FAILURES) {
            this.#hasGivenUp = true;
            this.#giveUpCount++;
            // Once per outage, like the platform notification: a long outage gives
            // up again every recovery interval, and the first line already said so.
            const message = `WebSocket unavailable after ${settings_1.WEBSOCKET_MAX_FAILURES} attempts: `
                + `trying again in ${Math.round(settings_1.WEBSOCKET_RECOVERY_INTERVAL_MS / settings_1.MS_PER_MINUTE)} minutes`;
            if (this.#giveUpCount === 1) {
                this.#log.warn(message);
                this.#notify('unavailable', this.#onUnavailable);
            }
            else {
                this.#log.debug(message);
            }
            this.#scheduleRecovery();
            return;
        }
        const delayMs = (0, retry_1.computeBackoffMs)(this.#consecutiveFailures, settings_1.WEBSOCKET_RECONNECT_BASE_MS, settings_1.WEBSOCKET_RECONNECT_MAX_MS);
        this.#logOutage('info', `WebSocket reconnecting in ${Math.round(delayMs / settings_1.MS_PER_SECOND)}s `
            + `(${this.#consecutiveFailures}/${settings_1.WEBSOCKET_MAX_FAILURES})`);
        // Failure reconnects are outages, not proactive refreshes — even when the
        // attempt that failed began as a refresh cutover.
        this.#connectReason = 'drop';
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = null;
            void this.#connect();
        }, delayMs);
        // Unref'd: a 15-minute recovery timer is exactly what holds a child bridge
        // open and looks like a hang when shutdown does not arrive.
        this.#reconnectTimer.unref?.();
    }
    /** After give-up, periodically try to restore push updates. */
    #scheduleRecovery() {
        if (this.#isStopped || this.#recoveryTimer) {
            return;
        }
        this.#recoveryTimer = setTimeout(() => {
            this.#recoveryTimer = null;
            if (this.#isStopped) {
                return;
            }
            // Debug: whether it worked is what matters, and the ready line says so.
            this.#log.debug('WebSocket retrying after giving up');
            this.#consecutiveFailures = 0;
            this.#connectReason = 'drop';
            void this.#connect();
        }, settings_1.WEBSOCKET_RECOVERY_INTERVAL_MS);
        this.#recoveryTimer.unref?.();
    }
    #handleMessage(data) {
        let event;
        try {
            event = JSON.parse(decodeFrame(data));
        }
        catch {
            this.#log.debug('Failed to parse WebSocket message; discarding it');
            return;
        }
        if (!isUsableEvent(event)) {
            return;
        }
        if (event.EventType === events_1.EVENT_TYPE_USER_LOGGED_IN) {
            return;
        }
        // Device resource IDs are the unit and device numbers joined by a hyphen,
        // e.g. unit 1234 device 17 is sensor "1234-17".
        const deviceResourceId = `${event.UnitId}-${event.DeviceId}`;
        this.#lastEventAt = Date.now();
        // Guarded: this runs once per pushed frame, and the template is built before
        // the call whether or not the line is ever written. `isDebugEnabled` exists
        // for exactly this, and the hottest path was the one place not using it.
        if (this.#log.isDebugEnabled) {
            this.#log.debug(`WebSocket event type ${event.EventType} for device ${deviceResourceId}`);
        }
        this.#notify(() => `device event for ${deviceResourceId}`, () => this.#onDeviceEvent(deviceResourceId, event));
    }
}
exports.EventStream = EventStream;
/**
 * Decode a WebSocket frame to text.
 *
 * `RawData` is `Buffer | ArrayBuffer | Buffer[]`, and `toString()` is only
 * correct for the first: on an `ArrayBuffer` it yields `[object ArrayBuffer]`,
 * and on a fragment array it comma-joins the pieces. The default `binaryType`
 * means the plugin sees a `Buffer` today, so this is about the two shapes the
 * type permits rather than one observed — but silently parsing
 * `[object ArrayBuffer]` is a bad way to find that out.
 */
function decodeFrame(data) {
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8');
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data).toString('utf8');
    }
    return data.toString('utf8');
}
/**
 * Whether a parsed frame carries the three fields the plugin actually reads.
 *
 * `AlarmComEvent` declares eight required fields on a value that came from
 * `JSON.parse`, so the type is an assertion rather than a guarantee. `EventType`
 * is checked alongside the two identifiers because it is compared numerically
 * and then drives a `switch` — a string there fell through to `undefined`, which
 * was safe by luck rather than by construction.
 */
function isUsableEvent(event) {
    return typeof event?.UnitId === 'number'
        && typeof event?.DeviceId === 'number'
        && typeof event?.EventType === 'number';
}
//# sourceMappingURL=event-stream.js.map