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

import {
  AccountLockedError,
  AuthenticationError,
  createApiError,
  CredentialsRejectedError,
  LoginFormError,
  parseRetryAfterMs,
  TwoFactorRequiredError,
} from '../errors'
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  EVENT_FIELD_SENTINEL,
  IS_FROM_NEW_SITE_FIELD,
  KEEPALIVE_REQUEST_TIMEOUT_MS,
  KEEPALIVE_URL,
  LOGIN_FORM_FIELDS,
  LOGIN_PAGE_URL,
  LOGIN_POST_URL,
  LOGIN_REQUEST_TIMEOUT_MS,
  MFA_COOKIE_NAME,
  PASSWORD_FIELD,
  USERNAME_FIELD,
} from '../settings'
import type { Logger } from '../utils/logger'
import { CookieJar } from './cookie-jar'
import { httpRequest, type HttpResponse } from './http'

/** Credentials needed to establish a session. */
export interface Credentials {
  username: string
  password: string
  /** The `twoFactorAuthenticationId` cookie value, or empty if 2FA is off. */
  twoFactorAuthenticationId: string
}

/** An authenticated Alarm.com web session. */
export interface Session {
  /** Serialized `Cookie` header to replay on every API request. */
  cookieHeader: string
  /** Anti-CSRF value for the `ajaxrequestuniquekey` header. */
  ajaxKey: string
}

/** Result of scraping the login page. */
interface HiddenFields {
  found: Record<string, string>
  missing: string[]
}

/**
 * One compiled pattern per hidden field, built once at module load.
 *
 * Scoped to a single tag with `[^>]*`. The earlier unbounded `[\s\S]*?` would
 * skip past an input that had no adjacent `value=` and capture some *other*
 * field's value, so a layout change looked like success with the wrong bytes —
 * defeating the missing-field detection that exists to make such a change
 * diagnosable.
 */
const HIDDEN_FIELD_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = LOGIN_FORM_FIELDS.map(
  (name) => [name, new RegExp(`name="${name}"[^>]*?value="([^"]*)"`)] as const,
)

/**
 * Pull the hidden WebForms inputs out of the login page HTML.
 *
 * Reports what was missing rather than throwing on the first absent field,
 * because "Alarm.com changed its login form" is a far more actionable diagnosis
 * than a generic failure further downstream.
 */
export function scrapeHiddenFields(html: string): HiddenFields {
  const found: Record<string, string> = {}
  const missing: string[] = []

  for (const [name, pattern] of HIDDEN_FIELD_PATTERNS) {
    const value = pattern.exec(html)?.[1]
    if (value === undefined) {
      missing.push(name)
    } else {
      found[name] = value
    }
  }

  return { found, missing }
}

/**
 * Build the login postback body.
 *
 * The three `__EVENT*` values are sent as the literal string `"null"`. That is
 * not a bug: it is what Alarm.com's endpoint demonstrably accepts today.
 * Against an undocumented service, matching known-working bytes beats sending
 * what ought to be correct.
 */
export function buildLoginBody(
  username: string,
  password: string,
  hiddenFields: Record<string, string>,
): URLSearchParams {
  return new URLSearchParams({
    __EVENTTARGET: EVENT_FIELD_SENTINEL,
    __EVENTARGUMENT: EVENT_FIELD_SENTINEL,
    __VIEWSTATEENCRYPTED: EVENT_FIELD_SENTINEL,
    ...hiddenFields,
    [IS_FROM_NEW_SITE_FIELD]: '1',
    [USERNAME_FIELD]: username,
    [PASSWORD_FIELD]: password,
  })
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
export async function authenticate(
  credentials: Credentials,
  log: Logger,
  signal?: AbortSignal,
): Promise<Session> {
  const pageResponse = await httpRequest(LOGIN_PAGE_URL, {
    timeoutMs: LOGIN_REQUEST_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  })

  // Checked before scraping. A 503 maintenance page or a bot-check interstitial
  // has no `__VIEWSTATE` either, and reporting that as "Alarm.com changed its
  // sign-in page" sends people looking for an update that does not exist.
  if (!pageResponse.ok) {
    throw createApiError(
      pageResponse.status,
      `Alarm.com returned ${pageResponse.status} for its sign-in page`,
      { body: pageResponse.text, ...retryAfterOf(pageResponse.headers) },
    )
  }

  const { found: hiddenFields, missing } = scrapeHiddenFields(pageResponse.text)

  if (missing.length > 0) {
    throw new LoginFormError(
      `Could not find the login form fields ${missing.join(', ')}. Alarm.com may be down for maintenance, `
      + 'or may have changed its sign-in page. If this continues, this plugin needs an update.',
    )
  }

  const loginResponse = await httpRequest(LOGIN_POST_URL, {
    method: 'POST',
    headers: buildLoginHeaders(credentials),
    body: buildLoginBody(credentials.username, credentials.password, hiddenFields),
    timeoutMs: LOGIN_REQUEST_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  })

  const jar = new CookieJar()
  jar.absorb(loginResponse.headers)

  if (log.isDebugEnabled) {
    // Cookie *names* only — never values, fingerprints, or length bands.
    log.debug(
      `login responded ${loginResponse.status} with cookies [${jar.names.join(', ')}]`,
    )
  }

  assertLoginSucceeded(loginResponse)

  const ajaxKey = jar.get(CSRF_COOKIE_NAME)
  if (!ajaxKey) {
    throw new AuthenticationError(
      `Signed in but Alarm.com did not return the "${CSRF_COOKIE_NAME}" cookie needed to call its API.`,
    )
  }

  warnOnReplacedTrustToken(credentials, jar.get(MFA_COOKIE_NAME), log)

  return {
    cookieHeader: jar.toHeader(),
    ajaxKey,
  }
}

/** Headers for the login postback, including the trust cookie when there is one. */
function buildLoginHeaders(credentials: Credentials): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  }

  // Only send the trust cookie when there is one. Sending the literal string
  // "undefined" is worse than sending nothing.
  if (credentials.twoFactorAuthenticationId) {
    headers.Cookie = `${MFA_COOKIE_NAME}=${credentials.twoFactorAuthenticationId}`
  }
  return headers
}

const REJECTED_MESSAGE = 'Alarm.com rejected the username or password. Repeated failures can lock the account.'

/**
 * Whether a page is the sign-in form.
 *
 * Either sign is enough. A page wrongly taken for the form stops the plugin
 * until a restart, and one wrongly taken for something else sends a refused
 * password again, which can lock the account.
 */
function isLoginForm(html: string): boolean {
  return html.includes(`name="${PASSWORD_FIELD}"`) || scrapeHiddenFields(html).missing.length === 0
}

/**
 * The refusal that a sign-in redirect carries, if it carries one.
 *
 * Alarm.com also reports a refused sign-in by redirecting to its public login
 * page, with the reason in the query. Without this check that looked like a
 * sign-in without its cookie, which is tried again every ten minutes, and a
 * wrong password sent that often locks the account.
 */
function refusalIn(location: string | null): CredentialsRejectedError | undefined {
  if (/\blockedout\b/i.test(location ?? '')) {
    return new AccountLockedError()
  }
  if (/\blogin_fail\b/i.test(location ?? '')) {
    return new CredentialsRejectedError(REJECTED_MESSAGE)
  }
  return undefined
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
function assertLoginSucceeded({ status, headers, text }: HttpResponse): void {
  if (status === 409) {
    throw new TwoFactorRequiredError()
  }
  if (status === 200) {
    if (isLoginForm(text)) {
      throw new CredentialsRejectedError(REJECTED_MESSAGE)
    }
    // Not retried in seconds like an outage: a password was sent, so the next
    // attempt waits for the full sign-in floor.
    throw new AuthenticationError(
      'Alarm.com neither accepted nor refused the sign-in: it answered with a page this plugin does not know. '
      + 'It may be down for maintenance.',
    )
  }
  // Success is a redirect. Any other status is the service answering with
  // something other than a rejected password, and must not be reported as one.
  if (status < 300 || status >= 400) {
    throw createApiError(status, `Alarm.com returned ${status} when signing in`, retryAfterOf(headers))
  }
  const refusal = refusalIn(headers.get('location'))
  if (refusal) {
    throw refusal
  }
}

/** A server-requested wait, so a throttled sign-in backs off for at least that long. */
function retryAfterOf(headers: Headers): { retryAfterMs?: number } {
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'))
  return retryAfterMs === undefined ? {} : { retryAfterMs }
}

/**
 * Warn when Alarm.com hands back a different trust token than the one supplied.
 *
 * That means the supplied one was not honoured. Surfacing it early turns an
 * eventual mystery 409 into a clear warning while the plugin still works.
 */
function warnOnReplacedTrustToken(
  credentials: Credentials,
  returnedTrustToken: string | undefined,
  log: Logger,
): void {
  if (
    credentials.twoFactorAuthenticationId
    && returnedTrustToken
    && returnedTrustToken !== credentials.twoFactorAuthenticationId
  ) {
    log.warn(
      'Alarm.com issued a new two-factor trust token, which means the configured one was not accepted. Re-copy the cookie from a browser you signed in to with "remember this device" ticked, if requests start failing.',
    )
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
export async function keepAlive(session: Session, signal?: AbortSignal): Promise<boolean> {
  const response = await httpRequest(KEEPALIVE_URL, {
    headers: {
      Cookie: session.cookieHeader,
      [CSRF_HEADER_NAME]: session.ajaxKey,
    },
    timeoutMs: KEEPALIVE_REQUEST_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  })

  if (response.status === 200) {
    return true
  }
  const isRedirect = response.status >= 300 && response.status < 400
  if (isRedirect || response.status === 401) {
    return false
  }
  throw createApiError(response.status, `Alarm.com returned ${response.status} for the session keep-alive`)
}
