"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Chooses a log level for platform-reported Alarm.com failures,
 * and decides when two failures are the same problem.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.failureLogLevel = failureLogLevel;
exports.failureSignature = failureSignature;
exports.shortFailureReason = shortFailureReason;
const errors_1 = require("../errors");
const sanitizers_1 = require("./sanitizers");
/**
 * Log level for a failure the user may or may not be able to act on.
 *
 * Open-circuit, forbidden (403), self-imposed pacing, and other
 * retryable/transient conditions are debug: they are already being handled
 * (backoff, circuit breaker, discovery retry). Credential and config problems
 * are error so they surface at default Homebridge log levels.
 *
 * Alarm.com 403s often clear without user action; the circuit breaker counts
 * them and logs CLOSED -> OPEN when access stays broken, so repeating "Poll
 * failed: 403" at error adds noise without a new remedy.
 *
 * This is a per-occurrence decision only. A failure that keeps happening is
 * surfaced by the platform's stale-state warning, because a sustained outage
 * logged only at debug is invisible at default log levels.
 */
function failureLogLevel(error) {
    // Cancellation is not a failure. Shutdown aborts in-flight work, so an
    // ordinary Homebridge restart that lands mid-poll would otherwise report
    // `Poll failed: … was cancelled` at error level — and it is not retryable, so
    // it took the loudest branch.
    if (error instanceof errors_1.OperationAbortedError) {
        return 'debug';
    }
    if (error instanceof errors_1.CircuitBreakerError
        || error instanceof errors_1.ForbiddenError
        || error instanceof errors_1.RequestPacingError) {
        return 'debug';
    }
    if (error instanceof errors_1.AlarmComError && error.isRetryable) {
        return 'debug';
    }
    return 'error';
}
/**
 * A key that is the same for two failures that are the same problem.
 *
 * A plugin error is keyed on its class, its code and any HTTP status, not on
 * its message. The message of an HTTP error carries a random request tag and
 * the request's duration, so no two were ever equal, and a lasting failure
 * that should have been reported once was reported on every poll. Any other
 * error is keyed on its name and message, which is all it has.
 */
function failureSignature(error) {
    if (error instanceof errors_1.ApiResponseError) {
        return `${error.name}:${error.code}:${error.status}`;
    }
    if (error instanceof errors_1.AlarmComError) {
        return `${error.name}:${error.code}`;
    }
    if (error instanceof Error) {
        return `${error.name}:${error.message}`;
    }
    return String(error);
}
/**
 * A failure as a few words for a line people read at default log levels.
 *
 * The full message names the URL, a request tag and the duration. That detail
 * belongs on the debug line next to it, not in a line meant to be scanned. An
 * open circuit breaker is described by what it means: its own message names a
 * UTC reset time, which reads as a wrong clock in a log written in local time.
 */
function shortFailureReason(error) {
    if (error instanceof errors_1.CircuitBreakerError) {
        return 'Alarm.com requests failing';
    }
    if (error instanceof errors_1.ApiResponseError) {
        return `Alarm.com returned ${error.status}`;
    }
    if (error instanceof errors_1.SessionExpiredError) {
        return 'Alarm.com returned 401';
    }
    if (error instanceof errors_1.SessionRedirectedError) {
        return 'Alarm.com redirected the request';
    }
    if (error instanceof errors_1.ForbiddenError) {
        return 'Alarm.com returned 403';
    }
    if (error instanceof errors_1.RateLimitError) {
        return 'Alarm.com returned 429';
    }
    if (error instanceof errors_1.TimeoutError) {
        return 'request timed out';
    }
    if (error instanceof errors_1.NetworkError) {
        return 'network error';
    }
    if (error instanceof errors_1.ApiParseError) {
        return 'Alarm.com sent an answer this plugin cannot read';
    }
    return (0, sanitizers_1.sanitizeError)(error);
}
//# sourceMappingURL=failure-log-level.js.map