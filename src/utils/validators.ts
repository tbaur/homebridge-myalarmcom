/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Configuration validation.
 *
 * Alarm.com punishes misconfiguration harshly: too-frequent polling or repeated
 * logins can get an account locked, which takes the alarm panel's app access
 * down with it. Values are therefore clamped to safe floors rather than trusted,
 * and the user is told when a clamp was applied.
 *
 * Nothing here throws. Homebridge does not guard a platform constructor, so a
 * thrown error escapes `loadPlatforms()` and terminates the whole bridge —
 * every other plugin and every other accessory in the house — over one typo in
 * this plugin's block. Fatal problems are returned as `errors` instead, and the
 * platform reports them and stays inert.
 */

import {
  DEFAULT_AUTH_INTERVAL_MIN,
  DEFAULT_POLL_INTERVAL_SEC,
  MAX_AUTH_INTERVAL_MIN,
  MAX_DIAGNOSTICS_INTERVAL_SEC,
  MAX_POLL_INTERVAL_SEC,
  MIN_AUTH_INTERVAL_MIN,
  MIN_DIAGNOSTICS_INTERVAL_SEC,
  MIN_POLL_INTERVAL_SEC,
  PLATFORM_NAME,
} from '../settings'
import type {
  ConfigValidationResult,
  MyAlarmComPlatformConfig,
  ResolvedConfig,
} from '../types/config'

/** A six-digit authenticator code, which is *not* what this plugin needs. */
const TOTP_CODE_PATTERN = /^\d{6}$/

/** Shortest plausible `twoFactorAuthenticationId`; real ones are far longer. */
const MIN_MFA_COOKIE_LENGTH = 20

/**
 * Longest any configured string may be.
 *
 * Not a security boundary — anyone who can edit `config.json` already holds the
 * credentials. It catches the paste error where a whole `document.cookie` or a
 * page of HTML lands in a field, and turns a baffling upstream rejection into a
 * message that names the field.
 */
const MAX_CONFIG_STRING_LENGTH = 4_096

/**
 * Whether `code` is an RFC 6265 cookie-octet.
 *
 * cookie-octet = %x21 / %x23-2B / %x2D-3A / %x3C-5B / %x5D-7E
 * (US-ASCII excluding CTLs, whitespace, DQUOTE, comma, semicolon, backslash).
 *
 * Written as explicit bounds rather than a character-class range: a regex form
 * like `<-[` is correct but overlaps `\w` and trips CodeQL `js/overly-large-range`.
 */
function isCookieOctet(code: number): boolean {
  return code === 0x21
    || (code >= 0x23 && code <= 0x2B)
    || (code >= 0x2D && code <= 0x3A)
    || (code >= 0x3C && code <= 0x5B)
    || (code >= 0x5D && code <= 0x7E)
}

/**
 * Whether every character is an RFC 6265 cookie-octet.
 *
 * The two-factor value is interpolated straight into a `Cookie` header, so a
 * pasted `name=value; other=value` string would inject a second cookie pair
 * rather than failing with something a user could act on.
 */
function isCookieValue(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!isCookieOctet(value.charCodeAt(index))) {
      return false
    }
  }
  return true
}

/** Accumulates fatal problems and non-fatal notes while reading the config. */
interface ValidationReport {
  errors: string[]
  warnings: string[]
}

/**
 * Read a required text setting, without spaces at either end.
 *
 * A secret that had spaces removed gets a warning. Trimming has always applied,
 * so an install with a stray space in its saved password signs in, and sending
 * the password as written would break it on upgrade and count a refused sign-in
 * against the account. The warning is for the rarer password that really starts
 * or ends with a space, which Alarm.com then refuses with no other clue.
 */
function readRequiredString(
  value: unknown,
  field: string,
  report: ValidationReport,
  options: { isSecret?: boolean } = {},
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    report.errors.push(`"${field}" is required in the ${PLATFORM_NAME} platform config`)
    return ''
  }

  const trimmed = value.trim()
  if (trimmed.length > MAX_CONFIG_STRING_LENGTH) {
    report.errors.push(
      `"${field}" is longer than ${MAX_CONFIG_STRING_LENGTH} characters; check for a paste error`,
    )
    return ''
  }

  if (options.isSecret === true && trimmed !== value) {
    report.warnings.push(
      `"${field}" starts or ends with a space, which is removed before signing in. `
      + 'If Alarm.com rejects the sign-in and your password really has a space there, this plugin cannot use it.',
    )
  }

  return trimmed
}

/** Why the polling and re-authentication floors exist. */
const ACCOUNT_LOCKOUT_RATIONALE
  = 'Alarm.com may lock accounts that poll or re-authenticate more aggressively than this'

/**
 * Clamp a numeric setting into [floor, ceiling], recording a warning if adjusted.
 *
 * Silently correcting would leave the user believing their configured interval
 * is in effect; refusing to start over a too-eager poll interval would be worse.
 * Config.json edits that skip the UI still need the same bounds.
 *
 * Rounded to an integer to match `config.schema.json`, which declares these
 * fields as integers and so never produced a fractional value through the UI.
 */
function clampToRange(
  value: unknown,
  { field, fallback, floor, ceiling, unit, warnings, floorRationale = ACCOUNT_LOCKOUT_RATIONALE }: {
    field: string
    fallback: number
    floor: number
    ceiling: number
    unit: string
    warnings: string[]
    /** Why the floor exists, for the warning. Not every field shares a reason. */
    floorRationale?: string
  },
): number {
  if (value === undefined || value === null) {
    return fallback
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    warnings.push(`"${field}" must be a number; using the default of ${fallback} ${unit}`)
    return fallback
  }

  const rounded = Math.round(value)

  if (rounded < floor) {
    warnings.push(
      `"${field}" was raised from ${value} to ${floor} ${unit}; ${floorRationale}.`,
    )
    return floor
  }

  if (rounded > ceiling) {
    warnings.push(`"${field}" was lowered from ${value} to ${ceiling} ${unit}.`)
    return ceiling
  }

  return rounded
}

/**
 * Read a true/false setting, warning about anything else.
 *
 * A hand-edited `config.json` easily carries `"false"` as a string. Taking the
 * default silently left the user believing their choice was in effect.
 *
 * `whenInvalid` is used instead of the default when the value is present but
 *   not a boolean. For a safety gate this is the safe value, not the
 *   default: `"allowHomeKitArming": "false"` meant off, and became on.
 */
function parseBoolean(
  value: unknown,
  { field, fallback, warnings, whenInvalid = fallback }: {
    field: string
    fallback: boolean
    warnings: string[]
    whenInvalid?: boolean
  },
): boolean {
  if (value === undefined || value === null) {
    return fallback
  }
  if (typeof value === 'boolean') {
    return value
  }
  warnings.push(`"${field}" must be true or false, without quotes; using ${String(whenInvalid)}`)
  return whenInvalid
}

/**
 * Why a value below the diagnostics floor is raised.
 *
 * The shared message is about Alarm.com locking accounts that poll too hard,
 * which has nothing to do with a log heartbeat — diagnostics generate no
 * Alarm.com traffic at all. Telling a user that a logging interval risks their
 * alarm account is worse than saying nothing.
 */
const DIAGNOSTICS_FLOOR_RATIONALE = 'a denser heartbeat is more than 2,880 log lines a day'

/**
 * Parse the diagnostics heartbeat interval.
 *
 * `0` (or omitted) disables emission. Everything else is clamped (floor 30s,
 * ceiling one day) with a warning: a mistyped optional diagnostics interval is
 * not a reason to leave a security integration switched off.
 */
function parseDiagnosticsInterval(value: unknown, warnings: string[]): number {
  if (value === undefined || value === null || value === 0) {
    return 0
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    warnings.push('"diagnosticsInterval" must be a number of seconds; diagnostics are disabled')
    return 0
  }

  if (value < 0) {
    warnings.push('"diagnosticsInterval" cannot be negative; diagnostics are disabled')
    return 0
  }

  return clampToRange(value, {
    field: 'diagnosticsInterval',
    fallback: 0,
    floor: MIN_DIAGNOSTICS_INTERVAL_SEC,
    ceiling: MAX_DIAGNOSTICS_INTERVAL_SEC,
    unit: 'seconds',
    warnings,
    floorRationale: DIAGNOSTICS_FLOOR_RATIONALE,
  })
}

function parseIgnoredIds(value: unknown, warnings: string[]): ReadonlySet<string> {
  if (value === undefined || value === null) {
    return new Set()
  }
  if (!Array.isArray(value)) {
    warnings.push('"ignoredDeviceIds" must be a list of device IDs; ignoring it')
    return new Set()
  }

  const usable = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

  // Counted against the usable list, not the deduplicated set. Comparing with
  // the set meant listing the same ID twice was reported as an unusable entry,
  // which sent the user looking for a typo that was not there.
  const rejected = value.length - usable.length
  if (rejected > 0) {
    warnings.push(
      `"ignoredDeviceIds" contained ${rejected} entr${rejected === 1 ? 'y' : 'ies'} that ${rejected === 1 ? 'was' : 'were'} not a usable device ID; skipped`,
    )
  }

  return new Set(usable)
}

/**
 * Validate the two-factor cookie.
 *
 * The six-digit check exists because the mistake is genuinely easy to make and
 * otherwise produces a baffling `409 TwoFactorAuthenticationRequired` at
 * runtime rather than anything pointing at the config.
 */
function parseMfaCookie(value: unknown, report: ValidationReport): string {
  if (value === undefined || value === null || value === '') {
    report.warnings.push(
      'No "twoFactorAuthenticationId" is configured. This is only workable on an Alarm.com account with two-factor authentication disabled.',
    )
    return ''
  }

  if (typeof value !== 'string') {
    report.errors.push('"twoFactorAuthenticationId" must be a string')
    return ''
  }

  const cookie = value.trim()

  if (cookie.length > MAX_CONFIG_STRING_LENGTH) {
    report.errors.push(
      `"twoFactorAuthenticationId" is longer than ${MAX_CONFIG_STRING_LENGTH} characters; check for a paste error`,
    )
    return ''
  }

  if (TOTP_CODE_PATTERN.test(cookie)) {
    report.errors.push(
      '"twoFactorAuthenticationId" looks like a six-digit authenticator code. It must instead be the value of the browser cookie of that name, copied from a signed-in Alarm.com session. See docs/AUTH.md for how to find it.',
    )
    return ''
  }

  if (!isCookieValue(cookie)) {
    report.errors.push(
      '"twoFactorAuthenticationId" contains characters that are not valid in a cookie value. Copy only the value of that one cookie, not the whole cookie header.',
    )
    return ''
  }

  if (cookie.length < MIN_MFA_COOKIE_LENGTH) {
    report.warnings.push(
      '"twoFactorAuthenticationId" is shorter than expected and may be truncated; authentication will likely fail.',
    )
  }

  return cookie
}

/**
 * Validate and normalise the user's platform configuration.
 *
 * @returns `config` is `null` when a fatal problem was found; `errors` then
 *   explains what the user must fix.
 */
export function validateConfig(raw: MyAlarmComPlatformConfig): ConfigValidationResult {
  const report: ValidationReport = { errors: [], warnings: [] }
  const { warnings } = report

  const config: ResolvedConfig = {
    username: readRequiredString(raw.username, 'username', report),
    password: readRequiredString(raw.password, 'password', report, { isSecret: true }),
    twoFactorAuthenticationId: parseMfaCookie(raw.twoFactorAuthenticationId, report),
    pollIntervalSeconds: clampToRange(raw.pollIntervalSeconds, {
      field: 'pollIntervalSeconds',
      fallback: DEFAULT_POLL_INTERVAL_SEC,
      floor: MIN_POLL_INTERVAL_SEC,
      ceiling: MAX_POLL_INTERVAL_SEC,
      unit: 'seconds',
      warnings,
    }),
    authIntervalMinutes: clampToRange(raw.authIntervalMinutes, {
      field: 'authIntervalMinutes',
      fallback: DEFAULT_AUTH_INTERVAL_MIN,
      floor: MIN_AUTH_INTERVAL_MIN,
      ceiling: MAX_AUTH_INTERVAL_MIN,
      unit: 'minutes',
      warnings,
    }),
    useEventStream: parseBoolean(raw.useEventStream, { field: 'useEventStream', fallback: true, warnings }),
    ignoredDeviceIds: parseIgnoredIds(raw.ignoredDeviceIds, warnings),
    includeUnmonitoredSensors: parseBoolean(raw.includeUnmonitoredSensors, { field: 'includeUnmonitoredSensors', fallback: false, warnings }),
    allowSensorBypass: parseBoolean(raw.allowSensorBypass, { field: 'allowSensorBypass', fallback: false, warnings }),
    // A malformed value means display-only: whoever wrote it may have meant off.
    allowHomeKitArming: parseBoolean(raw.allowHomeKitArming, { field: 'allowHomeKitArming', fallback: true, warnings, whenInvalid: false }),
    debug: parseBoolean(raw.debug, { field: 'debug', fallback: false, warnings }),
    diagnosticsInterval: parseDiagnosticsInterval(raw.diagnosticsInterval, warnings),
    pagerdutySignals: parseBoolean(raw.pagerdutySignals, { field: 'pagerdutySignals', fallback: false, warnings }),
  }

  return {
    config: report.errors.length > 0 ? null : config,
    warnings: report.warnings,
    errors: report.errors,
  }
}
