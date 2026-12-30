# Development

If you only want to use the plugin, read [README.md](README.md) and [docs/README-DETAILED.md](docs/README-DETAILED.md). [docs/PROTOCOL.md](docs/PROTOCOL.md) describes how Alarm.com really behaves, and [SECURITY.md](SECURITY.md) describes the security model.

## Layout

The code has two halves that meet in `src/platform.ts`. `src/devices/` talks to HomeKit and knows nothing about Alarm.com. `src/api/` talks to Alarm.com and knows nothing about HomeKit. Every API request goes through the same steps in the same order: sign-in if it's needed, then the rate limiter, then the circuit breaker, then the transport.

- `src/platform.ts`: finding devices, polling, push events, readings that are too old, and the accessory lifecycle.
- `src/devices/`: the HomeKit accessories, and the helpers they share.
- `src/api/`: signing in and keeping the session, pacing, the circuit breaker, the JSON:API client, and the event stream.
- `src/types/`: the shape of the payloads, and the pure functions that read them.
- `src/utils/`: helpers such as config validation, mapping, redaction and retry.
- `src/alarmcom-signals.ts`: decides when each PagerDuty signal turns on and off.
- `src/diagnostics/`: the optional `Health:` lines.
- `src/errors/`: the typed error classes.
- `src/settings.ts`: endpoints and every tuning constant, each with the reason for its value. Read it as the record of what Alarm.com does.

Each source file starts with a `@fileoverview` that says what it's for. The exception is `src/pagerduty-signals.ts`, which is an exact copy from homebridge-pagerduty. Change it there, then copy it again. Keep logic out of `src/index.ts` and `src/settings.ts`, because they don't count toward coverage.

The development scripts in `scripts/` aren't in the published package. [scripts/README.md](scripts/README.md) describes each one.

## Design principles

- **Alarm.com is an undocumented black box.** There's no official API, no contract and no changelog. Write each finding in the code, next to the value it explains, and mark it as verified or inferred.
- **There's one runtime dependency:** `ws`, for the event stream. All HTTP goes through Node's own `fetch`. `homebridge` is a dev dependency, and only for its types.
- **Overrides are a last resort.** To fix an advisory, update the package that pulls in the affected one. Use `overrides` only when no release of that package accepts a patched version, and remove the override as soon as one does. `npm view <package> dependencies` shows what a release accepts.
- **Use typed errors, and don't match on error text.** The text of Alarm.com's errors isn't consistent, so the code decides by an error's class, `code` and `isRetryable`. A new kind of failure gets a new class.
- **Everything is strict.** TypeScript runs with the strict settings in `tsconfig.json`, and the linter uses the types, so a promise that nothing waits for is an error. That matters in code that's built from timers and background work.
- **Remote data is untrusted.** Payloads are parsed without validation, so the code that reads them takes `unknown` and checks before use. Lookup tables with remote values as keys are `Map`s, because an object literal turns `"constructor"` into a function.
- **Never take the bridge down.** Homebridge doesn't catch errors from a platform constructor, so an error there stops every plugin in the house. Config validation reports problems and leaves this platform off instead of throwing.
- **Never show a guess as fact.** If a reading is missing, too old or can't be interpreted, the answer is "No Response" with a fault. Never fill in a default that looks safe ("disarmed", "closed", "no smoke"). On an alarm, that tells people they're safe when nobody knows. When a sensor's `state` and `openClosedStatus` disagree, show the tripped one.
- **Imports go one way.** `platform.ts` imports the accessories, and the accessories import the platform only as a type. `consistent-type-imports` is an error, so this can't become a circular import at runtime.
- **Secrets never reach the log.** All logging goes through `createScopedLogger`, which redacts. The rules are in [SECURITY.md](SECURITY.md).

## Reliability rules

Alarm.com locks accounts that sign in or poll too often, and while an account is locked, its owner can't use the Alarm.com app either. This is also a live security system. Those two facts are the reason for the rules below. The constants named here are in `src/settings.ts` or at the top of the module that uses them, with the reasons for them.

**Signing in**

- Keep one session open with a keep-alive instead of signing in again. A successful keep-alive counts as confirming the session.
- Never sign in sooner than `MIN_AUTH_INTERVAL_MIN` after a successful sign-in. The gap only grows toward `authIntervalMinutes` while sessions keep ending before a keep-alive confirms them.
- After a failed sign-in, wait before the next one. The wait doubles from a few seconds up to that same minimum gap, and it respects `Retry-After`. Sign-in doesn't go through the rate limiter or the breaker, so nothing else slows it down. Within one request, neither the client's retry nor its session recovery tries a failed sign-in again.
- Stop for good once Alarm.com refuses the password or the two-factor cookie, whether at sign-in or on an API request. Only a restart signs in again. A refused password is a `200` with the sign-in form in it, or a redirect that names the refusal. After a `200` with any other page, the plugin tries again after `MIN_AUTH_INTERVAL_MIN`.
- Inside a request, never wait more than `MAX_LOGIN_FLOOR_WAIT_MS` for the next allowed sign-in. Refuse a longer wait with `LoginThrottledError`, and let the caller try again on its own schedule.
- When a request fails on an old session, discard only that session. A newer one may already have replaced it.

**Reading**

- The event stream is the main source, and polling is the safety net.
  - The plugin refreshes the stream before its token expires. The token request of a refresh gets `WEBSOCKET_REFRESH_TOKEN_TIMEOUT_MS` and one attempt, so a slow answer leaves time for another try. A failed refresh is tried again with backoff, and a socket that outlives its token is treated as dropped.
  - A dropped stream reconnects with backoff. If it keeps failing, the plugin tries again on a long interval. It forgets the failures once a connection has lasted `WEBSOCKET_STABLE_AFTER_MS`, not when it opens. So if Alarm.com accepts a socket and closes it at once, the plugin still gives up in the end.
  - Each connection gets `WEBSOCKET_CONNECT_TIMEOUT_MS` to be answered (`src/api/websocket-connect.ts`). If no server answers, the plugin tries again after `WEBSOCKET_NO_ANSWER_RETRY_MS`. It uses the same token, which was never presented, while that's younger than `WEBSOCKET_TOKEN_REUSE_MS`. If a server did answer, the usual backoff applies.
  - In a run of unanswered tries, the first one logs a warning, and the last quick try before the backoff logs an error. `start()` waits through such a run, so the platform logs Ready after the stream's result, not between two tries. DNS chooses the server every time.
  - If the stream gave up because its token request failed, the first successful read tries it again at once, once per outage.
- Alarm.com's API lags behind its event stream. When a push event gives the state of a contact, a read that disagrees doesn't change it for up to `PUSH_CONFIRM_WINDOW_MS`, and the plugin reads the contact again until a read agrees. After that, the API's reading wins.
- Every request has a deadline that covers the body as well as the headers. A poll cycle has its own deadline, which cancels the work of that cycle. In an earlier version, a single read that never finished stopped polling for good.
- Reads can overlap, and the older one can be answered last. The plugin drops an answer if it has already shown one from a later read of that device.
- The time of each device's last read decides whether HomeKit may show its value. The check is per device and goes by time, so it covers failures that the breaker never sees.
- A session that has ended (a 401, a redirect, or an HTML page where JSON was expected) gets one recovery, not the retry loop. A redirect only counts once the keep-alive confirms that the session has ended. A 403 on a read counts too, but only if the keep-alive finds that the session has ended or is refused with a 403 as well. After two 403s, the plugin still keeps the session while it's too soon to sign in again.
- Retries use exponential backoff with a random part, up to a maximum, and only for failures that can clear on their own.

**Changing state**

- The plugin checks permission before it sends anything. Anything but a literal `hasPermissionToChangeState: true`, or `allowHomeKitArming` off, makes the tile display-only.
- An arm over an open contact is refused before it's sent, unless the arm will bypass it (`allowSensorBypass` is on and the panel offers bypass for that mode). A bypass is logged as a warning that names the contacts. The check only runs when the account has exactly one partition, counting ignored ones. A contact that Alarm.com flags as bypassed, or whose `state` and `openClosedStatus` disagree, doesn't cause a refusal, but the warning still names it.
- HAP stores a written value when its `onSet` handler returns, and tells the other phones. So the plugin answers earlier writes before it holds a newer one, and every write waits for its own outcome up to the deadline. If a held request is replaced before it was sent, it's answered as failed. After a command that was accepted, or whose outcome isn't known, the last reading isn't shown as the state on its own until a new one arrives.
- A target that someone asked for isn't a reading. The plugin puts it back to the last reading as soon as its command fails, and it never becomes the target that's shown during an alarm.
- The plugin sends commands one at a time. It never repeats a command except after a plain 401, because a repeat can arm twice. If a command is redirected, the plugin reports that its outcome is unknown.
- A slow command isn't a failed one. HomeKit gets its answer at `PARTITION_COMMAND_DEADLINE_MS`, the command keeps running for up to `PARTITION_COMMAND_TIMEOUT_MS`, and a read then shows what really happened.
- A lost or unreadable reply is reported as unknown, never as done or as failed.
- Once it has signed in, `scripts/probe.mjs` only sends `GET` requests. The scripts that arm ask you to type a confirmation.

**Changing HomeKit**

- An accessory that's unregistered loses its room, name and automations. So the plugin only removes a device that has left the list when a later check agrees (`REMOVAL_CONFIRM_MS`). It keeps a device that Alarm.com lists but doesn't describe, and a published one whose type it doesn't know. It matches a cached accessory to its device by UUID, so it doesn't remove one because the saved context is lost or unreadable.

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

`npm test` doesn't build. Run `npm run build` when a change has to reach `dist/`.

The supported Node versions are in the `engines` field of `package.json`, and CI runs every one of them. `.nvmrc` sets the version for development.

## Testing

- Unit tests (`tests/unit/`) use fakes. Integration tests (`tests/integration/`) run the real transport against recorded payloads with `nock`. `tests/setup.js` blocks all network access, so no test can reach Alarm.com by accident.
- Tests compile with the same strict settings as the plugin, except that unused locals and parameters are allowed (`tsconfig.test.json`).
- The coverage thresholds are in `jest.config.js`, for the whole project and for `src/platform.ts`. They're just under the real numbers. Raise them as coverage improves, and never lower them to get a change through.
- `tests/unit/config-schema.test.ts` checks that `config.schema.json` has the same limits and defaults as the code.
- `tests/unit/docs-log-lines.test.ts` checks that the log lines in bold at the start of each entry in the Troubleshooting section of `docs/README-DETAILED.md` are still in `src/`. When you change a log message, change the doc in the same commit.
- A bug fix gets a test that fails without the fix.
- Jest runs the suites one after another, because several of them share state at module level, and some integration suites wait in real time.

## Capturing fixtures

`npm run probe` signs in to a real account once and writes scrubbed payloads that you can use as test fixtures. [scripts/README.md](scripts/README.md) explains how it handles credentials, and what its safety limits are.

- `probe-output/` is git-ignored and must never be committed. It's data from a live security system.
- Read every payload before you move it into `tests/fixtures/`. If the scrubber doesn't know a field, it replaces the value, unless that's a boolean, a null or a small whole number. It can still miss something, and the fields it keeps can still describe your system.

## Committed `dist/`

`dist/` is committed so that you can install the plugin straight from the repository. A source change is only complete when you've run `npm run build` and committed the `dist/` changes with it. CI fails if `dist/` doesn't match `src/`.

## Adding device support

1. Describe the resource in `src/types/alarm.ts`: an interface for its attributes that matches the payload, and an enum if it has new states.
2. For a new kind of sensor, add it to `SensorDeviceType` and give its states entries in `STATE_LABELS`, so that the log uses the same words as the Alarm.com app. The labels depend on the device type: state `1` is "Closed" on a contact sensor and "Not Reset" on a smoke detector.
3. For a new kind of sensor, also add a `SensorServiceKind` and its entry in `DEVICE_TYPE_TO_SERVICE` (`src/utils/mappers.ts`), and add its HomeKit service to the list in `src/devices/awaiting-read.ts`. Without that last step, a cached tile of the new kind shows the value saved at shutdown after a restart, as if it were current.
4. Add the accessory in `src/devices/`. Keep the state mapping pure, so that you can test it without HAP.
5. Register it in the platform's discovery.
6. Capture a real payload with `npm run probe`, check it by hand, add it under `tests/fixtures/`, and add unit and integration tests.
