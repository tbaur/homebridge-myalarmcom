/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Scrubs account-identifying data out of captured Alarm.com
 * payloads so they can be committed as test fixtures.
 *
 * The mappers under test care about `deviceType`, `state`, `openClosedStatus`,
 * and battery flags. None of them care what a sensor is called or which panel
 * it belongs to, so all of that is replaced. Identifiers are pseudonymized
 * consistently within a run, which preserves the cross-references between a
 * system's `relationships` and the device documents they point at.
 *
 * Data from Alarm.com is judged against an allowlist. A value it sent is kept
 * only when its field is one the plugin reads, or when it is a boolean, a null
 * or a small whole number. Anything else becomes `<redacted>`, so a field that
 * nobody has looked at yet, such as an address or a serial number, cannot reach
 * a fixture as it came. The key is kept, so a capture still shows which fields
 * exist.
 */

/** Device identifiers look like `<unitId>-<deviceId>`, e.g. `1234567-42`. */
const DEVICE_ID_PATTERN = /^\d{4,}-\d+$/

/** Bare numeric identifiers of this length or more are system/unit IDs. */
const BARE_ID_PATTERN = /^\d{4,}$/

/**
 * Alarm.com also issues identifiers with an environment prefix, e.g.
 * `PROD-9000999` for `customerId` and `visitorId`.
 *
 * These matched neither pattern above, so a customer number was written into
 * scrubbed output verbatim. The prefix names the environment and carries
 * nothing personal, so it is kept and only the number is rewritten.
 */
const PREFIXED_ID_PATTERN = /^([A-Z]{2,10})-(\d{4,})$/

/** Value-shape backstops, applied regardless of which key held the value. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_PATTERN = /^\+?\d[\d\s().-]{8,17}$/

/**
 * Replaced wholesale: these say nothing about protocol behavior.
 *
 * The contact fields are here because the two-factor document returns the
 * account's real phone number and email. Nothing in this codebase needs those
 * values, and a fixture must never carry them.
 */
const REDACTED_VALUES = {
  macAddress: '00:00:00:00:00:00',
  publicIp: '0.0.0.0',
  privateIp: '0.0.0.0',
  firmwareVersion: '0.0.0',
  deviceImagePath: '/redacted.png',
  email: 'user@example.com',
  emailAddress: 'user@example.com',
  mobileNumber: '5555550100',
  phoneNumber: '5555550100',
  phone: '5555550100',
  smsNumber: '5555550100',
  loginName: 'user@example.com',
  loginInitials: 'XX',

  // The monitoring provider's branding. `logoAlt` is the dealer's trading
  // name, which says who watches this particular house, and the image paths
  // identify the same dealer indirectly.
  logoAlt: 'Example Security',
  logoUrl: '/redacted.png',
  favIconUrl: '/redacted.png',

  // Coarse location, and Alarm.com's own server names. Neither affects any
  // mapping, and both describe the account holder or Alarm.com's estate.
  timezone: 'UTC',
  localizeTimeZone: 'UTC',
  country: 'XX',
  machineName: 'REDACTED',
}

/** Human-readable names. Personal, and irrelevant to state mapping. */
const NAME_KEYS = new Set([
  'description',
  'name',
  'displayName',
  'systemName',
  'dealerName',
  'providerName',
  'currentDeviceName',
  'selectedSystemDescription',
])

/** Keys whose values are identifiers needing consistent pseudonymization. */
const ID_KEYS = new Set([
  'id', 'unitId', 'UnitId', 'systemId', 'partitionId', 'customerId', 'dealerId', 'visitorId',
  // An event frame's correlation id. In a sign-in frame `EventValue` holds the
  // same number, so both share one pseudonym and the real one appears in neither.
  'CorrelatedId', 'EventValue',
])

/**
 * Fields whose values are kept as Alarm.com sent them: the ones the plugin
 * reads, from `src/types/alarm.ts` and `src/types/events.ts`.
 *
 * Add a field here only after reading what Alarm.com puts in it. A field that
 * is missing costs a duller fixture; a field that should not be here costs a
 * disclosure.
 */
const PROTOCOL_KEYS = new Set([
  // The JSON:API resource type, such as `devices/sensor`.
  'type',
  // Partitions and sensors.
  'batteryLevelClassification',
  'desiredState',
  'deviceType',
  'displayStateText',
  'manufacturer',
  'openClosedStatus',
  'state',
  // Event stream frames.
  'DeviceId',
  'DeviceType',
  'EventDateUtc',
  'EventType',
])

/**
 * Above this, a whole number of unknown meaning is replaced. States, device
 * types and counts sit well below it. A user code, a postcode or a serial
 * number does not.
 */
const SMALL_NUMBER_LIMIT = 999

/** What a value from Alarm.com becomes when its field is not on the allowlist. */
const REDACTED = '<redacted>'

/**
 * Keys under which a script's report holds data exactly as Alarm.com sent it:
 * a JSON:API resource's `attributes` and `meta`, an event stream frame in the
 * watch timeline, and a command response in the command probe report.
 */
const PAYLOAD_KEYS = new Set(['attributes', 'meta', 'event', 'responseBody'])

/** Whether a value from Alarm.com, that no other rule replaced, may be kept as it came. */
function isKnownValue(key, value) {
  // `undefined` is a change record's side for an attribute that was absent, and
  // it is dropped when the record is written.
  if (value === undefined || value === null || typeof value === 'boolean') {return true}
  if (PROTOCOL_KEYS.has(key)) {return true}
  // An identifier number above 9999 was already pseudonymized, so this is a
  // small one, such as a partition number.
  if (typeof value === 'number' && ID_KEYS.has(key)) {return true}
  return Number.isInteger(value) && Math.abs(value) <= SMALL_NUMBER_LIMIT
}

/**
 * WebSocket frames carry a `QstringForExtraData` query string that mixes
 * protocol data with account data: a login event includes the account email
 * (URL-encoded, so it evades a plain email match) and the originating public
 * IP, while a sensor event includes `openClosedStatusWord`, which the mappers
 * genuinely need. Keep the protocol params, drop the rest.
 */
const QSTRING_SAFE_PARAMS = new Set(['openClosedStatusWord', 'src', 'mrid', 'state', 'zone'])

function scrubQueryString(value) {
  const params = new URLSearchParams(value)
  const kept = [...params].filter(([key]) => QSTRING_SAFE_PARAMS.has(key))
  const dropped = [...params].length - kept.length
  const rendered = kept.map(([key, item]) => `${key}=${item}`).join('&')
  return dropped > 0 ? `${rendered}${rendered ? '&' : ''}redacted=${dropped}` : rendered
}

/**
 * Free-text equivalents of the shape patterns above.
 *
 * The anchored versions only match a value that is nothing but an identifier.
 * Error messages quote them mid-sentence.
 */
/**
 * Every quantifier is bounded, and the dot is excluded from the label classes.
 *
 * Both matter, and only the second was done first. Excluding `.` stops the
 * label class overlapping the following literal `\.`; but with the repetition
 * still unbounded, a long run of matching characters costs O(n) per start
 * position and O(n²) overall — measurably, at 1.7 seconds for a 32 KB input.
 * These patterns are applied to error bodies quoted verbatim from Alarm.com,
 * so the bound is what makes the cost independent of what the server sends.
 *
 * The limits are the real ones: 64 characters of local part, 63 per DNS label,
 * and a handful of labels, so no legitimate address is missed.
 */
const EMAIL_IN_TEXT = /[^\s@"'<>]{1,64}@[^\s@"'<>.]{1,63}(?:\.[^\s@"'<>.]{1,63}){0,4}\.[a-z]{2,24}/gi
/** The same address percent-encoded, which is how it arrives in query strings. */
const ENCODED_EMAIL_IN_TEXT
  = /[^\s@"'<>&=]{1,64}%40[^\s@"'<>&=.]{1,63}(?:\.[^\s@"'<>&=.]{1,63}){0,4}\.[a-z]{2,24}/gi
const PHONE_IN_TEXT = /\+?\d[\d\s().-]{7,16}\d/g
/** Below this many digits a run is a date or a version, not a phone number. */
const PHONE_MIN_DIGITS = 10
const PREFIXED_ID_IN_TEXT = /\b[A-Z]{2,10}-\d{4,}\b/g
/**
 * Ceiling on text handed to {@link redactFreeText}.
 *
 * Generous for an error message and small enough that the scan cost cannot be
 * chosen by the far end. Matches the plugin sanitizer's own cap.
 */
const MAX_FREE_TEXT_LENGTH = 8 * 1024
/**
 * A device identifier in prose.
 *
 * The trailing lookahead keeps `2026-07-29` out of it. An ISO date has the
 * same shape as `<unitId>-<deviceId>` up to its second hyphen, and rewriting
 * the timestamps in an error message makes it harder to read for no gain.
 */
const DEVICE_ID_IN_TEXT = /\b\d{4,}-\d+\b(?!-\d)/g
const BARE_ID_IN_TEXT = /\b\d{7,}\b/g

/**
 * Redact identifiers and contact details from a free-text string.
 *
 * For text that is printed rather than stored as a document: API error
 * messages, redirect targets, and the like. These are quoted verbatim from
 * Alarm.com, and the terminal they land in is what gets pasted into an issue.
 *
 * Deliberately blunt, and not a substitute for {@link createScrubber}: it has
 * no memory, so the placeholders it writes do not cross-reference anything.
 */
export function redactFreeText(value) {
  if (typeof value !== 'string') {return value}

  // Bounded before scanning, matching the plugin's own sanitizer. The input is a
  // response body chosen by a remote service, and the cost of the scan should
  // not be either.
  const bounded = value.length > MAX_FREE_TEXT_LENGTH
    ? `${value.slice(0, MAX_FREE_TEXT_LENGTH)}… (${value.length} chars truncated)`
    : value

  // Identifiers before phone numbers: a bare identifier is a run of digits and
  // would otherwise be claimed by the phone pattern and mislabelled.
  return bounded
    .replace(EMAIL_IN_TEXT, 'user@example.com')
    .replace(ENCODED_EMAIL_IN_TEXT, 'user%40example.com')
    .replace(PREFIXED_ID_IN_TEXT, '<id>')
    .replace(DEVICE_ID_IN_TEXT, '<device-id>')
    .replace(BARE_ID_IN_TEXT, '<id>')
    .replace(PHONE_IN_TEXT, (match) =>
      match.replace(/\D/g, '').length >= PHONE_MIN_DIGITS ? '<phone>' : match)
}

/** A character that joins a name to the word around it. */
const WORD_CHARACTER = String.raw`[\p{L}\p{N}_]`

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

/**
 * Build a function that replaces each of `names` in a string with a stable
 * placeholder, `Device 1`, `Device 2` and so on.
 *
 * A name is replaced only where it stands as a word or a phrase of its own, so
 * a partition called "Home" leaves "HomeKit" alone. Case is ignored, because
 * Alarm.com does not always quote a name the way it was typed. Every name is
 * matched in one pass, longest first, so "Front Door Lock" is not left as
 * "Device 2 Lock", and a placeholder that was just written is never matched
 * again.
 */
function nameReplacer(names) {
  const placeholders = new Map()
  for (const name of names) {
    if (typeof name !== 'string') {continue}
    const trimmed = name.trim()
    const folded = trimmed.toLowerCase()
    if (trimmed === '' || placeholders.has(folded)) {continue}
    placeholders.set(folded, { name: trimmed, placeholder: `Device ${placeholders.size + 1}` })
  }
  if (placeholders.size === 0) {return (text) => text}

  const alternatives = [...placeholders.values()]
    .map((entry) => entry.name)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
  const pattern = new RegExp(`(?<!${WORD_CHARACTER})(?:${alternatives.join('|')})(?!${WORD_CHARACTER})`, 'giu')
  // `toLowerCase` and the `i` flag can disagree on a few letters. Such a match
  // is still a name, so it gets a placeholder rather than being kept.
  return (text) => text.replace(pattern, (match) => placeholders.get(match.toLowerCase())?.placeholder ?? 'Device')
}

/**
 * Redact a report whose strings are prose rather than fields: log lines, and
 * error text quoted from Alarm.com.
 *
 * Every string has each of `names` replaced and then goes through
 * {@link redactFreeText}. The names are the ones the account gave its
 * partitions and sensors. A log line names the accessory it is about, and a
 * refusal from Alarm.com can name the open sensor, but a name has no shape
 * that a pattern could find.
 *
 * Redacted string by string rather than as serialized JSON, which keeps the
 * file valid. Run over the whole text, the identifier pattern turned every
 * millisecond timestamp into `<id>`, and the length cap cut a long report off
 * in the middle.
 */
export function redactReport(value, names = []) {
  const replaceNames = nameReplacer(names)
  const walk = (node) => {
    if (typeof node === 'string') {return redactFreeText(replaceNames(node))}
    if (Array.isArray(node)) {return node.map(walk)}
    if (node !== null && typeof node === 'object') {
      // What JSON.stringify would write for a Date or anything else with its
      // own JSON form.
      if (typeof node.toJSON === 'function') {return walk(node.toJSON())}
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]))
    }
    return node
  }
  return walk(value)
}

/**
 * Build a scrubber with its own identifier namespace.
 *
 * Each real identifier maps to one stable fake for the lifetime of the
 * scrubber, so `relationships.sensors.data[3].id` still resolves to the same
 * document it did before scrubbing.
 */
export function createScrubber() {
  const units = new Map()
  const names = new Map()

  /** Map one real panel/unit identifier to a stable fake one. */
  const pseudonymizeUnit = (value) => {
    if (!units.has(value)) {units.set(value, String(9000000 + units.size + 1))}
    return units.get(value)
  }

  /**
   * Device identifiers are `<unitId>-<deviceId>`. Rewrite only the unit half,
   * using the same mapping as bare system identifiers, and keep the trailing
   * ordinal as-is.
   *
   * Preserving that structure is not cosmetic: WebSocket frames identify a
   * device by `UnitId` and `DeviceId` separately, and the plugin matches them
   * against the composite id. A fixture that broke the correspondence would
   * quietly invalidate every test of that matching logic.
   */
  const pseudonymizeId = (value) => {
    const prefixed = PREFIXED_ID_PATTERN.exec(value)
    if (prefixed) {
      const [, prefix, number] = prefixed
      return `${prefix}-${pseudonymizeUnit(number)}`
    }

    const separator = value.indexOf('-')
    if (separator === -1) {return pseudonymizeUnit(value)}
    return `${pseudonymizeUnit(value.slice(0, separator))}-${value.slice(separator + 1)}`
  }

  const pseudonymizeName = (value) => {
    if (!names.has(value)) {names.set(value, `Device ${names.size + 1}`)}
    return names.get(value)
  }

  /**
   * The value a known rule replaces a string with, or `null` if no rule
   * applies to it.
   */
  const scrubString = (key, value) => {
    if (key === 'QstringForExtraData') {return scrubQueryString(value)}
    if (NAME_KEYS.has(key)) {return pseudonymizeName(value)}
    if (ID_KEYS.has(key)
      && (DEVICE_ID_PATTERN.test(value) || BARE_ID_PATTERN.test(value) || PREFIXED_ID_PATTERN.test(value))) {
      return pseudonymizeId(value)
    }
    // Identifiers also appear embedded in values that are not under an `id`
    // key, such as `included` references and self links. Matching on shape
    // rather than on key is what catches the ones nobody thought to list:
    // `visitorId` held a real customer number under a key of its own.
    if (DEVICE_ID_PATTERN.test(value) || PREFIXED_ID_PATTERN.test(value)) {
      return pseudonymizeId(value)
    }
    // Backstop. A list of keys only redacts what was anticipated, and the
    // two-factor document proved that assumption wrong by returning contact
    // details under keys nothing else uses. Catch the shapes regardless of key.
    if (EMAIL_PATTERN.test(value)) {return 'user@example.com'}
    if (PHONE_PATTERN.test(value)) {return '5555550100'}
    return null
  }

  /**
   * Scrub one value. `isPayload` says the value came from Alarm.com rather
   * than from the script that built the report.
   */
  const scrubValue = (key, value, isPayload) => {
    // Key before type. The known-sensitive keys are checked first because a
    // phone number serialised as a JSON *number* used to slip straight past the
    // string guard and into the fixture — the exact case REDACTED_VALUES exists
    // for. `Object.hasOwn`, not `in`: `in` walks the prototype chain, so a key
    // of `toString` or `constructor` returned a function.
    if (Object.hasOwn(REDACTED_VALUES, key)) {return REDACTED_VALUES[key]}
    if (typeof value === 'string') {
      const replaced = scrubString(key, value)
      if (replaced !== null) {return replaced}
    }
    // A script's own fields hold what the script chose to record, and the
    // script already reduces paths and error text before recording them.
    if (!isPayload || isKnownValue(key, value)) {return value}
    return REDACTED
  }

  /**
   * A recorded before/after change, as the watch script emits.
   *
   * The value lives under `from` and `to` while the attribute it belongs to is
   * named in a sibling `key`, so scrubbing against the literal names `from`
   * and `to` decides nothing. The values have to be judged against the
   * attribute they describe.
   */
  const isChangeRecord = (node) =>
    typeof node.key === 'string' && 'from' in node && 'to' in node && Object.keys(node).length === 3

  const walk = (node, key, isPayload) => {
    if (Array.isArray(node)) {return node.map((item) => walk(item, key, isPayload))}
    if (node !== null && typeof node === 'object') {
      // Only a script records changes. Inside a payload the same three keys
      // are Alarm.com's, and `key` would be kept as it came.
      if (!isPayload && isChangeRecord(node)) {
        // The values are attribute values, so they are Alarm.com's.
        return { key: node.key, from: walk(node.from, node.key, true), to: walk(node.to, node.key, true) }
      }
      return Object.fromEntries(Object.entries(node).map(([childKey, child]) =>
        [childKey, walk(child, childKey, isPayload || PAYLOAD_KEYS.has(childKey))]))
    }
    if (typeof node === 'number' && ID_KEYS.has(key) && node > 9999) {
      return Number(pseudonymizeId(String(node)))
    }
    return scrubValue(key, node, isPayload)
  }

  return {
    /**
     * Scrub a report that a script built. Alarm.com data inside it is judged
     * against the allowlist: everything under a key in `PAYLOAD_KEYS`, and the
     * values of a recorded change. The script's own fields are not.
     */
    scrub: (node) => walk(node, '', false),
    /** Scrub a payload exactly as Alarm.com sent it, against the allowlist from the root. */
    scrubPayload: (node) => walk(node, '', true),
    /** Count of distinct panels rewritten, for the run summary. */
    get identifierCount() {
      return units.size
    },
  }
}
