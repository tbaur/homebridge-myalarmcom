"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Alarm.com authentication and session lifecycle.
 *
 * Alarm.com has no consumer API. A browser signs in through an ASP.NET WebForms
 * postback and then calls a JSON:API surface using the resulting session cookies
 * plus an anti-CSRF value echoed back in a custom header. This module reproduces
 * exactly that and nothing more.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.scrapeHiddenFields = scrapeHiddenFields;
exports.buildLoginBody = buildLoginBody;
exports.authenticate = authenticate;
exports.keepAlive = keepAlive;
const errors_1 = require("../errors");
const settings_1 = require("../settings");
const cookie_jar_1 = require("./cookie-jar");
const http_1 = require("./http");
/**
 * One compiled pattern per hidden field, built once at module load.
 *
 * Scoped to a single tag with `[^>]*`. The earlier unbounded `[\s\S]*?` would
 * skip past an input that had no adjacent `value=` and capture some *other*
 * field's value, so a layout change looked like success with the wrong bytes —
 * defeating the missing-field detection that exists to make such a change
 * diagnosable.
 */
const HIDDEN_FIELD_PATTERNS = settings_1.LOGIN_FORM_FIELDS.map((name) => [name, new RegExp(`name="${name}"[^>]*?value="([^"]*)"`)]);
/**
 * Pull the hidden WebForms inputs out of the login page HTML.
 *
 * Reports what was missing rather than throwing on the first absent field,
 * because "Alarm.com changed its login form" is a far more actionable diagnosis
 * than a generic failure further downstream.
 */
function scrapeHiddenFields(html) {
    const found = {};
    const missing = [];
    for (const [name, pattern] of HIDDEN_FIELD_PATTERNS) {
        const value = pattern.exec(html)?.[1];
        if (value === undefined) {
            missing.push(name);
        }
        else {
            found[name] = value;
        }
    }
    return { found, missing };
}
/**
 * Build the login postback body.
 *
 * The three `__EVENT*` values are sent as the literal string `"null"`. That is
 * not a bug: it is what Alarm.com's endpoint demonstrably accepts today.
 * Against an undocumented service, matching known-working bytes beats sending
 * what ought to be correct.
 */
function buildLoginBody(username, password, hiddenFields) {
    return new URLSearchParams({
        __EVENTTARGET: settings_1.EVENT_FIELD_SENTINEL,
        __EVENTARGUMENT: settings_1.EVENT_FIELD_SENTINEL,
        __VIEWSTATEENCRYPTED: settings_1.EVENT_FIELD_SENTINEL,
        ...hiddenFields,
        [settings_1.IS_FROM_NEW_SITE_FIELD]: '1',
        [settings_1.USERNAME_FIELD]: username,
        [settings_1.PASSWORD_FIELD]: password,
    });
}
/**
 * Establish a signed-in session.
 *
 * Only the cookies returned by the login POST are kept. Cookies picked up from
 * the login page beforehand are deliberately discarded: replaying the full set
 * was tested against a live account and Alarm.com rejected it with a two-factor
 * challenge, while the login-response set alone was accepted. This is the one
 * non-obvious detail that makes the whole flow work.
 *
 * @param signal Cancels both requests when the platform shuts down.
 * @throws {LoginFormError} The login page could not be parsed.
 * @throws {TwoFactorRequiredError} Alarm.com demanded two-factor verification.
 * @throws {CredentialsRejectedError} The username or password was rejected.
 * @throws {AuthenticationError} The answer was neither a session nor a refusal,
 *   or it was a session without the cookie the API needs.
 */
async function authenticate(credentials, log, signal) {
    const pageResponse = await (0, http_1.httpRequest)(settings_1.LOGIN_PAGE_URL, {
        timeoutMs: settings_1.LOGIN_REQUEST_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
    });
    // Checked before scraping. A 503 maintenance page or a bot-check interstitial
    // has no `__VIEWSTATE` either, and reporting that as "Alarm.com changed its
    // sign-in page" sends people looking for an update that does not exist.
    if (!pageResponse.ok) {
        throw (0, errors_1.createApiError)(pageResponse.status, `Alarm.com returned ${pageResponse.status} for its sign-in page`, { body: pageResponse.text, ...retryAfterOf(pageResponse.headers) });
    }
    const { found: hiddenFields, missing } = scrapeHiddenFields(pageResponse.text);
    if (missing.length > 0) {
        throw new errors_1.LoginFormError(`Could not find the login form fields ${missing.join(', ')}. Alarm.com may be down for maintenance, `
            + 'or may have changed its sign-in page. If this continues, this plugin needs an update.');
    }
    const loginResponse = await (0, http_1.httpRequest)(settings_1.LOGIN_POST_URL, {
        method: 'POST',
        headers: buildLoginHeaders(credentials),
        body: buildLoginBody(credentials.username, credentials.password, hiddenFields),
        timeoutMs: settings_1.LOGIN_REQUEST_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
    });
    const jar = new cookie_jar_1.CookieJar();
    jar.absorb(loginResponse.headers);
    if (log.isDebugEnabled) {
        // Cookie *names* only — never values, fingerprints, or length bands.
        log.debug(`login responded ${loginResponse.status} with cookies [${jar.names.join(', ')}]`);
    }
    assertLoginSucceeded(loginResponse);
    const ajaxKey = jar.get(settings_1.CSRF_COOKIE_NAME);
    if (!ajaxKey) {
        throw new errors_1.AuthenticationError(`Signed in but Alarm.com did not return the "${settings_1.CSRF_COOKIE_NAME}" cookie needed to call its API.`);
    }
    warnOnReplacedTrustToken(credentials, jar.get(settings_1.MFA_COOKIE_NAME), log);
    return {
        cookieHeader: jar.toHeader(),
        ajaxKey,
    };
}
/** Headers for the login postback, including the trust cookie when there is one. */
function buildLoginHeaders(credentials) {
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
    };
    // Only send the trust cookie when there is one. Sending the literal string
    // "undefined" is worse than sending nothing.
    if (credentials.twoFactorAuthenticationId) {
        headers.Cookie = `${settings_1.MFA_COOKIE_NAME}=${credentials.twoFactorAuthenticationId}`;
    }
    return headers;
}
const REJECTED_MESSAGE = 'Alarm.com rejected the username or password. Repeated failures can lock the account.';
/**
 * Whether a page is the sign-in form.
 *
 * Either sign is enough. A page wrongly taken for the form stops the plugin
 * until a restart, and one wrongly taken for something else sends a refused
 * password again, which can lock the account.
 */
function isLoginForm(html) {
    return html.includes(`name="${settings_1.PASSWORD_FIELD}"`) || scrapeHiddenFields(html).missing.length === 0;
}
/**
 * The refusal that a sign-in redirect carries, if it carries one.
 *
 * Alarm.com also reports a refused sign-in by redirecting to its public login
 * page, with the reason in the query. Without this check that looked like a
 * sign-in without its cookie, which is tried again every ten minutes, and a
 * wrong password sent that often locks the account.
 */
function refusalIn(location) {
    if (/\blockedout\b/i.test(location ?? '')) {
        return new errors_1.AccountLockedError();
    }
    if (/\blogin_fail\b/i.test(location ?? '')) {
        return new errors_1.CredentialsRejectedError(REJECTED_MESSAGE);
    }
    return undefined;
}
/**
 * Turn the answer to a sign-in into the right error, or return for success.
 *
 * A refused password comes back in one of two ways: the form again with a 200,
 * or a redirect that names the refusal. Any other redirect is success. With a
 * 200 the form has to be there: a maintenance page is a 200 as well, and calling
 * that a rejected password stopped the plugin for good with the right one
 * configured.
 */
function assertLoginSucceeded({ status, headers, text }) {
    if (status === 409) {
        throw new errors_1.TwoFactorRequiredError();
    }
    if (status === 200) {
        if (isLoginForm(text)) {
            throw new errors_1.CredentialsRejectedError(REJECTED_MESSAGE);
        }
        // Not retried in seconds like an outage: a password was sent, so the next
        // attempt waits for the full sign-in floor.
        throw new errors_1.AuthenticationError('Alarm.com neither accepted nor refused the sign-in: it answered with a page this plugin does not know. '
            + 'It may be down for maintenance.');
    }
    // Success is a redirect. Any other status is the service answering with
    // something other than a rejected password, and must not be reported as one.
    if (status < 300 || status >= 400) {
        throw (0, errors_1.createApiError)(status, `Alarm.com returned ${status} when signing in`, retryAfterOf(headers));
    }
    const refusal = refusalIn(headers.get('location'));
    if (refusal) {
        throw refusal;
    }
}
/** A server-requested wait, so a throttled sign-in backs off for at least that long. */
function retryAfterOf(headers) {
    const retryAfterMs = (0, errors_1.parseRetryAfterMs)(headers.get('retry-after'));
    return retryAfterMs === undefined ? {} : { retryAfterMs };
}
/**
 * Warn when Alarm.com hands back a different trust token than the one supplied.
 *
 * That means the supplied one was not honoured. Surfacing it early turns an
 * eventual mystery 409 into a clear warning while the plugin still works.
 */
function warnOnReplacedTrustToken(credentials, returnedTrustToken, log) {
    if (credentials.twoFactorAuthenticationId
        && returnedTrustToken
        && returnedTrustToken !== credentials.twoFactorAuthenticationId) {
        log.warn('Alarm.com issued a new two-factor trust token, which means the configured one was not accepted. Re-copy the cookie from a browser you signed in to with "remember this device" ticked, if requests start failing.');
    }
}
/**
 * Touch the session so Alarm.com keeps it alive.
 *
 * Materially safer than re-authenticating: signing in is the request Alarm.com
 * polices for abuse, so refreshing an existing session avoids the operation
 * most likely to lock the account.
 *
 * Only a redirect or a 401 says the session is gone. Anything else, such as a
 * 403, a 429 or a 503, says nothing about the session, so it is thrown for the
 * session manager to note without discarding anything. Treating it as dead
 * threw away a working session and forced a sign-in at the moment Alarm.com
 * was struggling. A 403 in particular is something Alarm.com hands out and
 * withdraws on its own (see `discovery-retry.ts`). After a read was refused
 * with a 403 too, the session manager reads it as the session being gone.
 *
 * @param signal Cancels the probe when the platform shuts down.
 * @returns Whether the session is still valid.
 * @throws {AlarmComError} The answer was not about the session.
 */
async function keepAlive(session, signal) {
    const response = await (0, http_1.httpRequest)(settings_1.KEEPALIVE_URL, {
        headers: {
            Cookie: session.cookieHeader,
            [settings_1.CSRF_HEADER_NAME]: session.ajaxKey,
        },
        timeoutMs: settings_1.KEEPALIVE_REQUEST_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
    });
    if (response.status === 200) {
        return true;
    }
    const isRedirect = response.status >= 300 && response.status < 400;
    if (isRedirect || response.status === 401) {
        return false;
    }
    throw (0, errors_1.createApiError)(response.status, `Alarm.com returned ${response.status} for the session keep-alive`);
}
//# sourceMappingURL=auth.js.map