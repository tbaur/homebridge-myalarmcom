"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Logging wrapper that enforces redaction.
 *
 * Every log line the plugin emits passes through here, so redaction cannot be
 * forgotten at an individual call site. Messages are not component-prefixed:
 * Homebridge already tags lines with the plugin name (e.g. `[myalarmcom]`).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEBUG_PREFIX = void 0;
exports.createScopedLogger = createScopedLogger;
const sanitizers_1 = require("./sanitizers");
/**
 * Marks a debug line, which is written at info level.
 *
 * Homebridge drops its own debug level unless it runs in Debug Mode, so the
 * plugin's `debug` setting alone used to print nothing. Writing at info with
 * this prefix makes the setting work on its own.
 */
exports.DEBUG_PREFIX = '[debug] ';
/**
 * Wrap a log sink so messages and parameters are stripped of secrets.
 *
 * Always wrap the *raw* sink. Wrapping an already-wrapped logger runs the whole
 * pattern set twice on every line — in the polling hot path.
 *
 * @param _scope Retained for call-site documentation only (auth, events, …).
 *   Not written into the log line — Homebridge already scopes by plugin name.
 * @param isDebugEnabled When false, `debug` calls are dropped entirely rather
 *   than delegated, so verbose paths cost nothing in normal operation. When
 *   true, they are written at info level with {@link DEBUG_PREFIX}.
 */
function createScopedLogger(base, _scope, isDebugEnabled) {
    const format = (message) => (0, sanitizers_1.sanitizeString)(message);
    // Parameters are redacted too. Sanitizing only the message left the wrapper
    // claiming a guarantee it did not provide: `log.debug('cookies', header)`
    // handed the header straight to Homebridge untouched.
    const clean = (parameters) => parameters.map(sanitizers_1.sanitizeLogParameter);
    return {
        isDebugEnabled,
        debug: isDebugEnabled
            ? (message, ...parameters) => base.info(`${exports.DEBUG_PREFIX}${format(message)}`, ...clean(parameters))
            : () => undefined,
        info: (message, ...parameters) => base.info(format(message), ...clean(parameters)),
        warn: (message, ...parameters) => base.warn(format(message), ...clean(parameters)),
        error: (message, ...parameters) => base.error(format(message), ...clean(parameters)),
    };
}
//# sourceMappingURL=logger.js.map