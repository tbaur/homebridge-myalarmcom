"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Plugin-wide constants and Alarm.com endpoints.
 *
 * Alarm.com publishes no consumer API and no documentation. Every value here
 * was confirmed empirically against a live account (see `scripts/probe.mjs`),
 * and each one that looks arbitrary has a comment explaining why it is what it
 * is. Treat this file as the record of what the service actually does, because
 * nothing external will tell you when it changes.
 *
 * Scope rule: endpoints, wire-protocol facts, and any tuning a user can see or
 * configure live here. Tuning internal to a single module (window sizes,
 * failure counters) stays in that module, next to the code that reasons about it.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.REFRESH_DEBOUNCE_MS = exports.MAX_RETRY_BACKOFF_MS = exports.MAX_API_RETRY_ATTEMPTS = exports.INITIAL_DISCOVERY_RETRY_MAX_MS = exports.INITIAL_DISCOVERY_RETRY_BASE_MS = exports.STALE_STATE_MIN_MS = exports.POLL_FAILURE_WARN_THRESHOLD = exports.POLL_CYCLE_DEADLINE_MS = exports.MAX_LOGIN_FLOOR_WAIT_MS = exports.KEEPALIVE_INTERVAL_MS = exports.MIN_DIAGNOSTICS_INTERVAL_SEC = exports.MAX_DIAGNOSTICS_INTERVAL_SEC = exports.MAX_AUTH_INTERVAL_MIN = exports.DEFAULT_AUTH_INTERVAL_MIN = exports.MIN_AUTH_INTERVAL_MIN = exports.MAX_POLL_INTERVAL_SEC = exports.DEFAULT_POLL_INTERVAL_SEC = exports.MIN_POLL_INTERVAL_SEC = exports.KEEPALIVE_REQUEST_TIMEOUT_MS = exports.LOGIN_REQUEST_TIMEOUT_MS = exports.PARTITION_COMMAND_TIMEOUT_MS = exports.DEFAULT_REQUEST_TIMEOUT_MS = exports.MAX_IDS_PER_REQUEST = exports.CSRF_HEADER_NAME = exports.CSRF_COOKIE_NAME = exports.MFA_COOKIE_NAME = exports.EVENT_FIELD_SENTINEL = exports.IS_FROM_NEW_SITE_FIELD = exports.PASSWORD_FIELD = exports.USERNAME_FIELD = exports.LOGIN_FORM_FIELDS = exports.REQUEST_CONTENT_TYPE = exports.JSON_API_ACCEPT = exports.HOME_REFERER = exports.WEBSOCKET_TOKEN_URL = exports.SENSORS_URL = exports.PARTITIONS_URL = exports.SYSTEM_URL = exports.KEEPALIVE_URL = exports.IDENTITIES_URL = exports.LOGIN_POST_URL = exports.LOGIN_PAGE_URL = exports.ALLOWED_API_ORIGIN = exports.BASE_URL = exports.MS_PER_MINUTE = exports.MS_PER_SECOND = exports.MANUFACTURER = exports.UUID_PREFIX = exports.PLATFORM_NAME = exports.PLUGIN_NAME = void 0;
exports.WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS = exports.WEBSOCKET_TOKEN_LIFETIME_MS = exports.WEBSOCKET_REFRESH_JITTER_MS = exports.WEBSOCKET_REFRESH_INTERVAL_MS = exports.WEBSOCKET_STABLE_AFTER_MS = exports.WEBSOCKET_RECOVERY_INTERVAL_MS = exports.WEBSOCKET_MAX_FAILURES = exports.WEBSOCKET_RECONNECT_MAX_MS = exports.WEBSOCKET_RECONNECT_BASE_MS = exports.WEBSOCKET_TOKEN_REUSE_MS = exports.WEBSOCKET_NO_ANSWER_RETRIES = exports.WEBSOCKET_NO_ANSWER_RETRY_MS = exports.WEBSOCKET_CONNECT_TIMEOUT_MS = exports.WEBSOCKET_HANDSHAKE_TIMEOUT_MS = exports.ALARM_COM_APEX_HOST = exports.WEBSOCKET_HOST_SUFFIX = exports.DEFAULT_WEBSOCKET_ENDPOINT = exports.REDISCOVERY_INTERVAL_MS = exports.REMOVAL_CONFIRM_MS = exports.PARTITION_COMMAND_DEADLINE_MS = exports.PARTITION_TARGET_SETTLE_MS = exports.PUSH_FOLLOW_UP_DELAYS_MS = exports.PUSH_SETTLE_GRACE_MS = exports.PUSH_CONFIRM_WINDOW_MS = exports.TRANSIENT_HINT_RESET_MS = void 0;
/** Name used to register the plugin with Homebridge (must match package.json name). */
exports.PLUGIN_NAME = 'homebridge-myalarmcom';
/** Platform identifier referenced in the user's Homebridge config. */
exports.PLATFORM_NAME = 'MyAlarmCom';
/** Prefix used when generating stable HAP accessory UUIDs. */
exports.UUID_PREFIX = 'myalarmcom-';
/** Reported as the HomeKit accessory manufacturer. */
exports.MANUFACTURER = 'Alarm.com';
// ---------------------------------------------------------------------------
// Time units
// ---------------------------------------------------------------------------
/** Milliseconds in one second, for conversions that would otherwise be bare literals. */
exports.MS_PER_SECOND = 1_000;
/** Milliseconds in one minute. */
exports.MS_PER_MINUTE = 60_000;
// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
/** Root of the Alarm.com web application. */
exports.BASE_URL = 'https://www.alarm.com';
/**
 * The only origin the plugin will send session cookies to.
 *
 * Enforced in {@link httpRequest} rather than left as an emergent property of
 * "every URL happens to be a compile-time constant". A future change that
 * follows a redirect or accepts a server-supplied URL must fail loudly here
 * instead of quietly replaying the session cookie to another host.
 */
exports.ALLOWED_API_ORIGIN = exports.BASE_URL;
/** Page whose HTML carries the hidden WebForms fields needed to post a login. */
exports.LOGIN_PAGE_URL = `${exports.BASE_URL}/login`;
/** WebForms postback target that authenticates the credentials. */
exports.LOGIN_POST_URL = `${exports.BASE_URL}/web/Default.aspx`;
/** Returns the signed-in user, their systems, and account preferences. */
exports.IDENTITIES_URL = `${exports.BASE_URL}/web/api/identities`;
/**
 * Cheap session touch. Returns `{ status: <number> }`.
 *
 * Confirmed present and returning 200 on a live account. This matters more than
 * it looks: re-authenticating is the operation Alarm.com polices for abuse, so
 * refreshing an existing session is materially safer than establishing a new
 * one.
 */
exports.KEEPALIVE_URL = `${exports.BASE_URL}/web/KeepAlive.aspx`;
/** System overview. Append the system ID; its `relationships` list device IDs. */
exports.SYSTEM_URL = `${exports.BASE_URL}/web/api/systems/systems/`;
/** Partition (security panel) collection. Append an ID, or query with `ids[]`. */
exports.PARTITIONS_URL = `${exports.BASE_URL}/web/api/devices/partitions`;
/** Sensor collection. Append an ID, or query with `ids[]`. */
exports.SENSORS_URL = `${exports.BASE_URL}/web/api/devices/sensors`;
/** Issues a short-lived token plus the endpoint for the event stream. */
exports.WEBSOCKET_TOKEN_URL = `${exports.BASE_URL}/web/api/websockets/token`;
/**
 * Sent as `Referer` on every JSON:API request.
 *
 * Alarm.com's API is the web app's own backend and expects requests to look
 * like they came from it.
 */
exports.HOME_REFERER = `${exports.BASE_URL}/web/system/home`;
/** JSON:API content type Alarm.com answers in, sent as `Accept`. */
exports.JSON_API_ACCEPT = 'application/vnd.api+json';
/**
 * Content type for a request *body*, which is not the one we ask for back.
 *
 * The asymmetry is real and was measured, not assumed. Alarm.com replies in
 * `application/vnd.api+json` but has no reader for it: label a command body
 * that way and the endpoint answers `500`, whether the body is the flat object
 * it expects or a JSON:API document. Send `application/json` and the identical
 * command is accepted. The charset carries no weight — bare `application/json`
 * works too — and it is kept only because it is the exact string every client
 * known to drive a real panel sends.
 *
 * Reusing {@link JSON_API_ACCEPT} for both headers is what made every arm and
 * disarm fail with `500` while reads succeeded, which is issue #65.
 */
exports.REQUEST_CONTENT_TYPE = 'application/json; charset=UTF-8';
// ---------------------------------------------------------------------------
// Login form
// ---------------------------------------------------------------------------
/**
 * Hidden ASP.NET WebForms inputs scraped from the login page and echoed back on
 * the postback. If Alarm.com reworks its login page, these break first.
 */
exports.LOGIN_FORM_FIELDS = [
    '__VIEWSTATE',
    '__VIEWSTATEGENERATOR',
    '__EVENTVALIDATION',
    '__PREVIOUSPAGE',
];
/** Form field carrying the username on the login postback. */
exports.USERNAME_FIELD = 'ctl00$ContentPlaceHolder1$loginform$txtUserName';
/** Form field carrying the password on the login postback. */
exports.PASSWORD_FIELD = 'txtPassword';
/**
 * Extra field the current login postback expects.
 *
 * Undocumented like everything else here, but the endpoint is sent it by the
 * real web app and this client matches known-working bytes.
 */
exports.IS_FROM_NEW_SITE_FIELD = 'IsFromNewSite';
/**
 * The three `__EVENT*` fields are posted as the literal string `"null"`.
 *
 * This is not a typo. It is what the endpoint accepts today. Against an
 * undocumented black box, matching known-working bytes beats sending what
 * ought to be correct.
 */
exports.EVENT_FIELD_SENTINEL = 'null';
/**
 * Cookie carrying the two-factor trust token.
 *
 * The token is a bearer credential scoped to one Alarm.com *user*, not to a
 * machine or browser, so it can be replayed by any client. That is why this
 * approach works at all, and also why it is a liability: it is a durable 2FA
 * bypass sitting in plaintext Homebridge config.
 */
exports.MFA_COOKIE_NAME = 'twoFactorAuthenticationId';
/** Cookie holding the anti-CSRF value echoed back on every API request. */
exports.CSRF_COOKIE_NAME = 'afg';
/** Header carrying the anti-CSRF value from {@link CSRF_COOKIE_NAME}. */
exports.CSRF_HEADER_NAME = 'ajaxrequestuniquekey';
// ---------------------------------------------------------------------------
// Request tuning
// ---------------------------------------------------------------------------
/**
 * Maximum `ids[]` query parameters per batch read.
 *
 * Alarm.com answers a longer query string with a 404 rather than a useful
 * error, so oversized batches fail as "no such endpoint".
 */
exports.MAX_IDS_PER_REQUEST = 50;
/**
 * Hard ceiling on any single request, headers *and* body.
 *
 * Never wait on Alarm.com indefinitely: `fetch` resolves as soon as headers
 * arrive, so a deadline that stops there leaves a stalled body read hanging
 * forever. {@link httpRequest} keeps the abort armed until the body is read.
 */
exports.DEFAULT_REQUEST_TIMEOUT_MS = 30 * exports.MS_PER_SECOND;
/**
 * Ceiling on an arming command, which is far slower than a read.
 *
 * Alarm.com holds a command request open until the panel acknowledges, so the
 * panel's response time is inside the request rather than after it. Measured on
 * a live panel: 17.6s and 19.4s to arm, 25.4s to disarm. The read ceiling of
 * 30s left 4.6s of headroom on the worst of those, which is not enough — a
 * command timing out is reported to the user as a failed arm while the panel
 * carries on and arms.
 *
 * Doubled rather than nudged, because the cost of waiting too long is a slow
 * log line and the cost of waiting too little is a security system whose state
 * disagrees with what the user was told. Reads keep the shorter ceiling, since
 * nothing about this applies to them.
 */
exports.PARTITION_COMMAND_TIMEOUT_MS = 60 * exports.MS_PER_SECOND;
/**
 * Deadline for the login postback and the login-page scrape.
 *
 * Longer than the default: the WebForms postback is the slowest thing Alarm.com
 * serves, and a login that times out costs a slot against the re-auth floor.
 */
exports.LOGIN_REQUEST_TIMEOUT_MS = 45 * exports.MS_PER_SECOND;
/**
 * Deadline for the session keep-alive.
 *
 * Short on purpose. Keep-alive is a cheap liveness probe on a 4-minute timer;
 * anything slow enough to need 30 seconds has already told us what we needed
 * to know, and holding the socket open that long only wastes a pooled
 * connection.
 */
exports.KEEPALIVE_REQUEST_TIMEOUT_MS = 10 * exports.MS_PER_SECOND;
/**
 * Floor on the polling interval, in seconds.
 *
 * Alarm.com locks accounts that poll too often. A locked panel is a far worse
 * outcome than slightly stale state, so this is enforced rather than merely
 * defaulted.
 */
exports.MIN_POLL_INTERVAL_SEC = 60;
/** Default polling interval when the user does not choose one. */
exports.DEFAULT_POLL_INTERVAL_SEC = 60;
/** Cap on the polling interval, in seconds (one day). */
exports.MAX_POLL_INTERVAL_SEC = 86_400;
/**
 * Floor on how often a full re-authentication may occur, in minutes.
 *
 * Same rationale as {@link MIN_POLL_INTERVAL_SEC}: login is the request most
 * likely to trip abuse detection.
 */
exports.MIN_AUTH_INTERVAL_MIN = 10;
/** Default session lifetime before re-authenticating, in minutes. */
exports.DEFAULT_AUTH_INTERVAL_MIN = 10;
/** Cap on the re-authentication interval, in minutes (one day). */
exports.MAX_AUTH_INTERVAL_MIN = 1_440;
/**
 * Cap on the diagnostics heartbeat interval, in seconds (one day).
 *
 * Heartbeats denser than this are fine; rarer ones are clamped down so a typo
 * cannot silently disable useful logging for weeks.
 */
exports.MAX_DIAGNOSTICS_INTERVAL_SEC = 86_400;
/**
 * Floor on the diagnostics heartbeat interval, in seconds.
 *
 * At 30s a heartbeat is already 2,880 log lines a day; anything denser is
 * noise rather than diagnosis.
 */
exports.MIN_DIAGNOSTICS_INTERVAL_SEC = 30;
/** How often to touch {@link KEEPALIVE_URL} to hold the session open. */
exports.KEEPALIVE_INTERVAL_MS = 4 * exports.MS_PER_MINUTE;
/**
 * Longest the login floor will make a caller wait inline before giving up.
 *
 * The floor itself is minutes long, and longer when Alarm.com asks. Sleeping
 * through that inside `getSession()` blocks the poll cycle and any HomeKit arm
 * or disarm behind it, so beyond this bound the request is refused with a
 * retryable error carrying the remaining wait, and the caller decides when to
 * come back.
 */
exports.MAX_LOGIN_FLOOR_WAIT_MS = 5 * exports.MS_PER_SECOND;
/**
 * Deadline on a whole poll cycle.
 *
 * `#refreshAll` guards against overlapping cycles with an in-flight flag. If a
 * cycle can never settle, that flag never clears and polling stops silently
 * for the life of the process, so the cycle needs a bound of its own on top of
 * the per-request deadlines.
 */
exports.POLL_CYCLE_DEADLINE_MS = 5 * exports.MS_PER_MINUTE;
/**
 * Consecutive failures before a debug summary of the run is logged.
 *
 * Individual retryable failures stay at debug so a blip is not alarming. What
 * a user sees at default log levels is the stale-state warning, which is keyed
 * on time instead (see {@link STALE_STATE_MIN_MS}).
 */
exports.POLL_FAILURE_WARN_THRESHOLD = 3;
/**
 * Least time without a successful full read before HomeKit is told the state
 * is stale.
 *
 * The plugin uses twice the poll interval when that is longer, so a long
 * interval the user chose does not mark a quiet house stale between polls.
 */
exports.STALE_STATE_MIN_MS = 5 * exports.MS_PER_MINUTE;
/**
 * Base delay before retrying a failed initial device discovery.
 *
 * Startup cannot reach Ready without a successful discovery. Transient failures
 * must retry with backoff rather than leaving the platform idle forever.
 */
exports.INITIAL_DISCOVERY_RETRY_BASE_MS = 5 * exports.MS_PER_SECOND;
/** Cap on the delay between initial discovery retries. */
exports.INITIAL_DISCOVERY_RETRY_MAX_MS = 5 * exports.MS_PER_MINUTE;
/** Maximum attempts for a single API request before surfacing the failure. */
exports.MAX_API_RETRY_ATTEMPTS = 3;
/**
 * Cap on how long a retry may back off.
 *
 * Applies to a server-supplied `Retry-After` as well as to computed backoff. A
 * `Retry-After: 86400` is either a mistake or a punishment; either way, parking
 * an in-flight poll cycle for a day is never the right response, so a longer
 * hint abandons the retry rather than sleeping through it.
 */
exports.MAX_RETRY_BACKOFF_MS = 60 * exports.MS_PER_SECOND;
/**
 * Window over which event-triggered refreshes are coalesced.
 *
 * A single physical action (a door opening) often produces several stream
 * frames; without coalescing each one would spend a request.
 */
exports.REFRESH_DEBOUNCE_MS = 750;
/**
 * How long a transient event hint (open-and-close) may stand before the
 * resting value is published anyway.
 *
 * The confirming re-read normally clears it within a couple of seconds. If that
 * read fails, this is what stops a door that has already shut from showing open
 * in HomeKit until the next poll — which at the maximum poll interval is a day.
 */
exports.TRANSIENT_HINT_RESET_MS = 10 * exports.MS_PER_SECOND;
/**
 * How long a contact state from the event stream stands against reads that
 * disagree with it.
 *
 * Verified live: Alarm.com's API lags its event stream. A contact's close was
 * pushed at once, but the API still read it as open one second and seven
 * seconds later, and read it as closed within about a minute. Letting the read
 * win put the tile back to "open" for that minute. Past this window, a read
 * that still disagrees wins, with a warning.
 */
exports.PUSH_CONFIRM_WINDOW_MS = 60 * exports.MS_PER_SECOND;
/**
 * How long after {@link PUSH_CONFIRM_WINDOW_MS} a held read is shown anyway.
 *
 * The last follow-up read is sent as the window ends and decides. Only if that
 * read never arrives or is slow, because Alarm.com cannot be reached, is the latest read
 * held during the window shown instead. Ending the wait at the window itself
 * raced that last read and skipped it.
 */
exports.PUSH_SETTLE_GRACE_MS = 15 * exports.MS_PER_SECOND;
/**
 * Gaps between the reads that follow a contact's push event, until Alarm.com's
 * API agrees with it. The reads land about 2, 5, 10, 20, 40 and 60 seconds
 * after the event, so the last one falls just after
 * {@link PUSH_CONFIRM_WINDOW_MS} and settles any disagreement.
 */
exports.PUSH_FOLLOW_UP_DELAYS_MS = [2, 3, 5, 10, 20, 20].map((seconds) => seconds * exports.MS_PER_SECOND);
/**
 * How long HomeKit may show a requested arming state before it is abandoned.
 *
 * Past this the request is treated as unconfirmed and the panel's real state is
 * shown instead, because two things stop a target from ever being confirmed:
 * night arming is sent as a stay command and lands on a different state, and a
 * user can abort an arm at the keypad. Either one leaves the Home app stuck on
 * "Arming…" forever.
 *
 * Derived from the command ceiling rather than restated as a number. Both
 * clocks start when the command is sent (for a held command, when it leaves,
 * not when it was tapped), so a settle window merely *equal* to the
 * ceiling gives a command that succeeds late nowhere to land: the target is
 * retired before the confirming read arrives, and the user is told the arm did
 * not happen when it did. They were briefly equal at 60s after the ceiling was
 * raised, which is how that came about. The margin covers the command itself
 * plus the debounced re-read that confirms it.
 */
exports.PARTITION_TARGET_SETTLE_MS = exports.PARTITION_COMMAND_TIMEOUT_MS + 30 * exports.MS_PER_SECOND;
/**
 * How long a HomeKit-initiated arming command is waited on before HomeKit is
 * answered without it.
 *
 * HAP answers a write as timed out after 9 seconds: 3 until it warns, and 6
 * more. At 9 seconds here the two timers raced, and one or two in a hundred
 * arms that went through were reported as failed.
 *
 * It bounds the wait, not the command. Alarm.com holds the command request open
 * until the panel acknowledges, for the measured durations recorded on
 * {@link PARTITION_COMMAND_TIMEOUT_MS} — every one of them far longer than this.
 * A command that really changes state therefore cannot answer inside HAP's
 * window, and an earlier version treated that as a timeout — reporting a failed
 * arm for every arm that was seconds from succeeding.
 *
 * So expiry here means "not finished yet", not "failed". The request is
 * reported to HomeKit as accepted, the pending target holds the tile, and
 * {@link PARTITION_TARGET_SETTLE_MS} retires it if the panel never confirms.
 */
exports.PARTITION_COMMAND_DEADLINE_MS = 8 * exports.MS_PER_SECOND;
/**
 * How long a removal waits for a second look.
 *
 * Unregistering an accessory loses its room, name and every automation bound
 * to it, and a list with a device missing can be a partial answer. So it waits
 * until a check at least this much later says the same.
 */
exports.REMOVAL_CONFIRM_MS = 15 * exports.MS_PER_MINUTE;
/**
 * How often to re-enumerate the account's devices.
 *
 * Polling refreshes known devices only, so this is what notices a sensor being
 * added or removed at the panel. Hourly keeps a rare event reasonably fresh
 * without spending requests on a list that almost never changes.
 */
exports.REDISCOVERY_INTERVAL_MS = 60 * exports.MS_PER_MINUTE;
// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------
/** Fallback event-stream endpoint when the token response omits one. */
exports.DEFAULT_WEBSOCKET_ENDPOINT = 'wss://webskt.alarm.com:8443';
/**
 * The only domain the event-stream token may be sent to.
 *
 * The endpoint is read from a server response and the token is appended to it,
 * so without this the response decides where a live credential goes. Both the
 * apex and the subdomain suffix are declared explicitly: deriving one from the
 * other at runtime is the wrong amount of cleverness for a control that decides
 * where a live credential may go.
 */
exports.WEBSOCKET_HOST_SUFFIX = '.alarm.com';
/** The apex host permitted alongside {@link WEBSOCKET_HOST_SUFFIX}. */
exports.ALARM_COM_APEX_HOST = 'alarm.com';
/** Upper bound on waiting for the first WebSocket open/close during connect. */
exports.WEBSOCKET_HANDSHAKE_TIMEOUT_MS = 15 * exports.MS_PER_SECOND;
/**
 * How long a WebSocket server gets to answer a new connection, counted from
 * when DNS has given its address.
 *
 * An answered connection takes about one round trip, well under a second.
 * Some of Alarm.com's WebSocket servers intermittently leave a new connection
 * unanswered, and waiting out {@link WEBSOCKET_HANDSHAKE_TIMEOUT_MS} on one of
 * them used up most of a refresh's time. Three seconds still allows for a lost
 * first packet being sent again.
 */
exports.WEBSOCKET_CONNECT_TIMEOUT_MS = 3 * exports.MS_PER_SECOND;
/**
 * Wait before trying again after a server left the connection unanswered.
 *
 * Short, because nothing answered: a quick retry adds no load to a server that
 * is answering. A failure where a server did answer keeps the usual backoff.
 */
exports.WEBSOCKET_NO_ANSWER_RETRY_MS = 2 * exports.MS_PER_SECOND;
/**
 * Quick retries in a row after a drop before one step of the usual backoff.
 *
 * Keeps a long outage on the backoff and give-up schedule, rather than
 * retrying every few seconds for as long as it lasts.
 */
exports.WEBSOCKET_NO_ANSWER_RETRIES = 5;
/**
 * How long a WebSocket token that was never presented is reused for retries.
 *
 * Reusing it keeps quick retries from adding requests to Alarm.com's API, which
 * is answering. A socket's refresh and expiry are timed from when its token
 * arrived, so reuse cannot leave a dead socket looking connected; the bound
 * keeps a socket from opening late in its token's life.
 */
exports.WEBSOCKET_TOKEN_REUSE_MS = 30 * exports.MS_PER_SECOND;
/** Delay before the first reconnect attempt after the stream drops. */
exports.WEBSOCKET_RECONNECT_BASE_MS = 5 * exports.MS_PER_SECOND;
/** Upper bound on the reconnect backoff. */
exports.WEBSOCKET_RECONNECT_MAX_MS = 5 * exports.MS_PER_MINUTE;
/**
 * Consecutive stream failures tolerated before falling back to polling.
 *
 * The event stream is the primary state source; polling is the safety net.
 * After this many failures the stream schedules a longer recovery attempt
 * rather than giving up for the process lifetime.
 */
exports.WEBSOCKET_MAX_FAILURES = 5;
/**
 * How long to wait after giving up before trying the event stream again.
 *
 * Polling continues in the meantime. Without this, a transient outage would
 * leave push updates dead until Homebridge restarted.
 */
exports.WEBSOCKET_RECOVERY_INTERVAL_MS = 15 * exports.MS_PER_MINUTE;
/**
 * How long a WebSocket connection must last before earlier failures are forgotten.
 *
 * Not at open: Alarm.com can accept the upgrade and close the socket at once.
 * Forgetting failures there would hold that loop at its first reconnect, so
 * it would never give up.
 */
exports.WEBSOCKET_STABLE_AFTER_MS = 60 * exports.MS_PER_SECOND;
/**
 * Proactively re-establish the event stream on this interval (3.5 minutes).
 *
 * Alarm.com's stream token dies around five minutes; refreshing at five minutes
 * races the server close and loses — the drop path then logs a noisy info-level
 * "reconnected". Refresh well before expiry so the routine path (`refreshed` at
 * debug) wins instead. Jitter *subtracts* from this value (see
 * {@link WEBSOCKET_REFRESH_JITTER_MS}).
 */
exports.WEBSOCKET_REFRESH_INTERVAL_MS = 3.5 * exports.MS_PER_MINUTE;
/**
 * Random amount subtracted from {@link WEBSOCKET_REFRESH_INTERVAL_MS}.
 *
 * Subtractive (not additive) so refresh always lands earlier than the base,
 * preserving margin before the ~5-minute token lifetime. Also desynchronizes
 * multiple Homebridge instances.
 */
exports.WEBSOCKET_REFRESH_JITTER_MS = 30 * exports.MS_PER_SECOND;
/**
 * How long a stream token lasts. Inferred, see docs/PROTOCOL.md.
 *
 * A socket stops receiving frames about this long after its token was issued,
 * and is not always closed. A socket this old that could not be refreshed is
 * treated as dropped, even if it still reads as open.
 */
exports.WEBSOCKET_TOKEN_LIFETIME_MS = 5 * exports.MS_PER_MINUTE;
/**
 * Timeout for the token request of a proactive refresh, which gets one attempt.
 *
 * A refresh must finish before the live socket's token runs out, 1.5 to 2
 * minutes after it starts. An ordinary request may take three attempts of 30
 * seconds each, so one slow answer from Alarm.com could use the whole window
 * and let the token expire. With one short attempt, an answer that is not
 * coming gives up after 10 seconds, which leaves room for the stream's own
 * refresh retries. Token answers normally take well under a second.
 *
 * It bounds the HTTP exchange only. A sign-in or pacing wait that the request
 * has to go through first is not included.
 */
exports.WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS = 10 * exports.MS_PER_SECOND;
//# sourceMappingURL=settings.js.map