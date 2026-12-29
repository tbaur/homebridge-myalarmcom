# Development

For users: [README.md](README.md) and [docs/README-DETAILED.md](docs/README-DETAILED.md). What Alarm.com actually does on the wire: [docs/PROTOCOL.md](docs/PROTOCOL.md). Security model: [SECURITY.md](SECURITY.md).

## Layout

Two halves meet in `src/platform.ts`. `src/devices/` speaks HomeKit and knows nothing about Alarm.com. `src/api/` speaks Alarm.com and knows nothing about HomeKit. Every API request goes through the same steps in the same order: sign-in if needed, then the rate limiter, then the circuit breaker, then the transport.

- `src/platform.ts`: discovery, polling, push events, staleness, and the accessory lifecycle.
- `src/devices/`: the HomeKit accessories, and the helpers they share.
- `src/api/`: sign-in and session upkeep, pacing, the circuit breaker, the JSON:API client, and the event stream.
- `src/types/`: payload shapes and the pure functions that read them.
- `src/utils/`: helpers such as config validation, mapping, redaction and retry.
- `src/alarmcom-signals.ts`: decides when each PagerDuty signal turns on and off.
- `src/diagnostics/`: the optional `Health:` lines.
- `src/errors/`: the typed error hierarchy.
- `src/settings.ts`: endpoints and every tuning constant, each with the reason for its value. Read it as the record of what Alarm.com does.

Each source file starts with a `@fileoverview` saying what it is for. The exception is `src/pagerduty-signals.ts`, a verbatim copy from homebridge-pagerduty: change it there, then copy it again. Keep logic out of `src/index.ts` and `src/settings.ts`; they are excluded from coverage.

The development scripts in `scripts/` are not shipped. [scripts/README.md](scripts/README.md) describes each one.

## Design principles

- **Alarm.com is an undocumented black box.** No API, no contract, no changelog. Record each finding in code next to the value it justifies, and mark it verified or inferred.
- **One runtime dependency.** `ws`, for the event stream. All HTTP goes through Node's own `fetch`. `homebridge` is a dev dependency for types only.
- **Overrides are a last resort.** Fix an advisory by updating the package that pulls it in. Use `overrides` only when no release of that package accepts a patched version, and remove the override as soon as one does. `npm view <package> dependencies` shows what a release accepts.
- **Typed errors, not string matching.** Alarm.com's error text is inconsistent, so code branches on an error's class, `code` and `isRetryable`. A new failure mode gets a new class.
- **Strict everywhere.** TypeScript runs with the strict settings in `tsconfig.json`, and linting is type-aware, so a floating promise is an error. That matters in a codebase built from timers and background work.
- **Remote data is untrusted.** Payloads are parsed without validation, so readers take `unknown` and check before use. Lookup tables keyed by remote values are `Map`s: an object literal resolves `"constructor"` to a function.
- **Never take the bridge down.** Homebridge does not guard a platform constructor, and a throw there stops every plugin in the house. Config validation reports problems and leaves this platform off instead of throwing.
- **Never show a guess as fact.** A reading that is missing, stale or cannot be interpreted answers "No Response" with a fault. Never fill in a safe-looking default ("disarmed", "closed", "no smoke"): on an alarm that is a false-safety signal. When a sensor's `state` and `openClosedStatus` disagree, show the tripped one.
- **One-way coupling.** `platform.ts` imports the accessories; the accessories import the platform only as a type. `consistent-type-imports` is an error so that cannot become a runtime cycle.
- **Secrets never reach the log.** All logging goes through `createScopedLogger`, which redacts. The rules are in [SECURITY.md](SECURITY.md).

## Reliability rules

Alarm.com locks accounts that sign in or poll too often, and a locked account also loses the owner's Alarm.com app. This is also a live security system. Those two facts drive the rules below. The constants named here are in `src/settings.ts` or at the top of the module that uses them, with the reasoning.

**Signing in**

- Hold one session open with a keep-alive instead of signing in again. A successful keep-alive counts as verifying the session.
- Never sign in sooner than `MIN_AUTH_INTERVAL_MIN` after a successful sign-in. The gap grows toward `authIntervalMinutes` only while sessions keep dying before a keep-alive confirms them.
- Back off after a failed sign-in, doubling from a few seconds up to the same floor, and honour `Retry-After`. Sign-in bypasses the rate limiter and the breaker, so this is its only pacing. Neither the client's retry nor its session recovery tries a failed sign-in again within a request.
- Stop for good once Alarm.com refuses the password or the two-factor cookie, whether at sign-in or on an API request. Only a restart signs in again. A refused password is a `200` with the sign-in form in it. A `200` with any other page is tried again after `MIN_AUTH_INTERVAL_MIN`.
- Never wait out the sign-in floor inside a request for more than `MAX_LOGIN_FLOOR_WAIT_MS`. Refuse a longer wait with `LoginThrottledError` and let the caller retry on its own schedule.
- When a request fails on an old session, discard only that session. A newer one may already have replaced it.

**Reading**

- The event stream is the main source; polling is the safety net. The stream is refreshed before its token expires. A refresh's token request gets `WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS` and one attempt, so a slow answer leaves time for another try. A failed refresh is retried with backoff, and a socket that outlives its token is treated as dropped. A dropped stream reconnects with backoff, and is retried on a long interval if it keeps failing. Failures are forgotten once a connection lasts `WEBSOCKET_STABLE_AFTER_MS`, not when it opens, so a socket that Alarm.com accepts and closes at once still leads to a give-up. Each connection gets `WEBSOCKET_CONNECT_TIMEOUT_MS` to be answered (`src/api/websocket-connect.ts`). A connection no server answered is retried after `WEBSOCKET_NO_ANSWER_RETRY_MS` with the same, never-presented token, while it is younger than `WEBSOCKET_TOKEN_REUSE_MS`; everything a server answered keeps the usual backoff. The first unanswered try of a run logs a warning, and the last quick try before the backoff logs an error. `start()` waits through a run of quick retries, so the platform logs Ready after the stream's result, not between two tries. DNS chooses the server every time. When it gave up because the stream token request failed, the first successful read retries it at once, once per outage.
- Alarm.com's API lags its event stream. A contact state from a push event stands against reads that disagree for up to `PUSH_CONFIRM_WINDOW_MS`, and the contact is read again until one agrees. After that, the API's reading wins.
- Every request has a deadline that covers the body as well as the headers, and a poll cycle has its own deadline that cancels its work. A hung read once stopped polling for good.
- Reads can overlap, and the older one can be answered last. An answer is dropped when a read sent after it has already been shown for that device.
- Each device's last read time decides whether HomeKit may show its value. The check is per device and keyed on time, so it covers failures the breaker never sees.
- A lapsed session (a 401, a redirect, or an HTML page where JSON was expected) gets one recovery, not the retry loop. A redirect counts only once the keep-alive confirms the session has ended.
- Retries use jittered exponential backoff, capped, and only for failures that can clear on their own.

**Changing state**

- Permission is checked before sending. Anything but a literal `hasPermissionToChangeState: true`, or `allowHomeKitArming` off, makes the tile display-only.
- An arm over an open contact is refused before sending, unless the arm will bypass it (`allowSensorBypass` on and the panel offers bypass for that mode). A bypass is logged as a warning that names the contacts. The check runs only when the account has exactly one partition, ignored ones included. A contact that Alarm.com flags as bypassed, or whose `state` and `openClosedStatus` disagree, does not cause a refusal, but is still named in the warning.
- HAP stores a written value when its `onSet` handler returns, and tells the other phones. So earlier writes are answered before a newer one is held, and every write waits for its own outcome up to the deadline. A held request that is replaced before it was sent is answered as failed. After a command that was accepted, or whose outcome is not known, the last reading is not shown as the state on its own until a new one arrives.
- A target that was asked for is not a reading. It is put back to the last reading as soon as its command fails, and it never becomes the target shown during an alarm.
- Commands are sent one at a time. A command never replays except after a plain 401, because a replay can arm twice. A redirected command is reported as having an unknown outcome.
- A slow command is not a failed one. HomeKit is answered at `PARTITION_COMMAND_DEADLINE_MS`, the command keeps running up to `PARTITION_COMMAND_TIMEOUT_MS`, and the outcome is reconciled from a read.
- A lost or unreadable reply is reported as unknown, never as done or as failed.
- `scripts/probe.mjs` issues `GET` requests only. The scripts that arm require a typed confirmation.

**Changing HomeKit**

- Unregistering an accessory loses its room, name and automations. A device that leaves the list is removed only when a later check agrees (`REMOVAL_CONFIRM_MS`). A device Alarm.com lists but does not describe is kept, and so is a published one whose type the plugin does not know. A cached accessory is matched to its device by UUID, so a lost or unreadable saved context does not remove it.

## Commands

```bash
npm install
npm run build              # compile TypeScript to dist/
npm run build:watch        # recompile on change
npm run clean              # remove dist/
npm run lint               # eslint
npm run lint:fix           # eslint with autofix
npm run typecheck          # tsc on src/ and on the test project
npm test                   # jest with coverage
npm run test:watch         # jest in watch mode
npm run test:unit          # unit tests only
npm run test:integration   # nock-backed integration tests
```

`npm test` does not build. Run `npm run build` when a change must reach `dist/`.

Supported Node versions are the `engines` field in `package.json`; CI runs every one of them. `.nvmrc` sets the version for development.

## Testing

- Unit tests (`tests/unit/`) inject fakes. Integration tests (`tests/integration/`) run the real transport against recorded payloads with `nock`. `tests/setup.js` blocks all network access, so no test can reach Alarm.com by accident.
- Tests compile under the production strict settings, with unused locals and parameters allowed (`tsconfig.test.json`).
- Coverage thresholds are in `jest.config.js`, globally and for `src/platform.ts`. They are a ratchet just under actual: raise them as coverage improves, never lower them to get a change through.
- `tests/unit/config-schema.test.ts` checks that `config.schema.json` agrees with the code's bounds and defaults.
- `tests/unit/docs-log-lines.test.ts` checks that each log line quoted in the Troubleshooting section of `docs/README-DETAILED.md` is still in `src/`. Change the doc in the same commit as the log message.
- A bug fix gets a test that fails without the fix.
- Jest runs serially, because several suites share module-level state and some integration suites wait out real time.

## Capturing fixtures

`npm run probe` signs in to a real account once and writes scrubbed payloads for use as test fixtures. See [scripts/README.md](scripts/README.md) for credential handling and safety limits.

- `probe-output/` is git-ignored and must never be committed. It is data from a live security system.
- Read every payload before moving it into `tests/fixtures/`. The scrubber replaces every value from a field it does not know, but it is best-effort, and the fields it keeps can still describe your system.

## Committed `dist/`

`dist/` is committed so the plugin can be installed straight from the repository. A source change is complete only when `npm run build` has been run and the `dist/` changes are committed with it. CI fails if `dist/` does not match `src/`.

## Adding device support

1. Model the resource in `src/types/alarm.ts`: an attributes interface matching the payload, plus any new state enum.
2. For a new sensor kind, add it to `SensorDeviceType` and give its states entries in `STATE_LABELS`, so log wording matches the Alarm.com app. Labels are per device type: state `1` is "Closed" on a contact sensor and "Not Reset" on a smoke detector.
3. For a new sensor kind, also add a `SensorServiceKind` and its entry in `DEVICE_TYPE_TO_SERVICE` (`src/utils/mappers.ts`), and add its HomeKit service to the list in `src/devices/awaiting-read.ts`. Without that last step, after a restart a cached tile of the new kind shows the value saved at shutdown as if it were current.
4. Add the accessory in `src/devices/`, keeping the state mapping pure so it can be tested without HAP.
5. Register it in platform discovery.
6. Capture a real payload with `npm run probe`, check it by hand, add it under `tests/fixtures/`, and add unit and integration tests.
