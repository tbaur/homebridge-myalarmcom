# Security Policy

## Supported Versions

| Version          | Supported                         |
| ---------------- | --------------------------------- |
| Latest release   | ✅ Active support                 |
| Anything earlier | ❌ Upgrade to the latest release  |

Only the most recent release is supported. Fixes ship forward and are not backported.

## Reporting a Vulnerability

If you discover a security vulnerability, please report it responsibly:

1. **Do NOT open a public issue**
2. Use GitHub's [private vulnerability reporting](https://github.com/tbaur/homebridge-myalarmcom/security/advisories/new), which reaches the maintainer without disclosing anything publicly
3. Include:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Any suggested fixes

## The `twoFactorAuthenticationId` Cookie

How to capture the cookie for configuration is in [docs/AUTH.md](docs/AUTH.md). This section is the threat model.

Alarm.com publishes no consumer API and no supported way for a third-party client to authenticate. This plugin therefore signs in the way a browser does, and when the account has two-factor authentication enabled it replays a cookie named `twoFactorAuthenticationId` that you copy out of a browser session. Understand what that cookie is before you configure the plugin:

- **It is a two-factor bypass token, not a session cookie.** Presenting it tells Alarm.com the second factor has already been satisfied, so a login with your username, password, and this cookie completes without prompting for a code.
- **Once minted it is scoped to the user account, not to a device or browser.** Any client that has it can replay it from anywhere. That property is the only reason this plugin can authenticate at all, and it is also what makes the cookie dangerous.
- **Minting one requires trusting the browser.** Alarm.com issues the cookie whenever two-factor verification completes, but a value from a sign-in where you did not tick *remember/trust this device* works only in the browser that created it. The durable, portable version — the dangerous one — is the one you get by trusting the browser.
- **It is long-lived.** It remains valid for an extended period with no expiry that the plugin can see or control. Your Homebridge host does not need to be a trusted device: testing confirmed the cookie is honoured from a machine that Alarm.com reports as untrusted, so what matters is the browser it came from, not the machine replaying it.
- **It is stored in plaintext.** Homebridge keeps plugin configuration in `config.json` on disk, unencrypted, alongside your Alarm.com username and password. Anyone who can read that file — or a backup of it, or a support bundle generated from it — holds a durable credential to your security system.

Treat this cookie as a password-equivalent credential. Do not paste it into issues, logs, screenshots, or chat.

**Revoking it.** There is no per-token revocation control, so revocation means ending the trust that issued the token: sign out of your Alarm.com sessions, remove trusted devices or browsers if your account settings expose that option, and rotate the account password. Rotating the password is the step you can rely on. Any of this also invalidates the copy in your Homebridge config, so expect to capture a fresh cookie and update the configuration afterwards.

## Security Measures

This plugin implements:

- **HTTPS only** - All API communication uses TLS to `https://www.alarm.com`; the event stream connects over `wss://`
- **No credential transmission beyond Alarm.com** - Credentials are sent only to Alarm.com's own login endpoint; nothing is reported to any third party
- **Session reuse over re-authentication** - An established session is held open with lightweight keepalive requests instead of logging in repeatedly, because re-authentication is the operation Alarm.com polices most aggressively
- **Anti-CSRF header handling** - The `afg` cookie value is echoed in the `ajaxrequestuniquekey` header on every API request, matching what Alarm.com's own web app does
- **Secret redaction in logs** - Passwords, session cookies, the two-factor cookie, the anti-CSRF value, the event-stream token, and any `Authorization` header (with or without a scheme) are redacted from every line, including values passed as log parameters and including a secret that itself contains an escaped quote. Redaction is idempotent, so a line that passes through twice does not degrade. Cookies are redacted by *exception*: a cookie name the plugin has never seen is redacted, so a new one Alarm.com invents is covered by default rather than leaked by default. Any JSON key whose *name* looks like a credential is redacted by shape, covering fields no release has seen yet
- **Cookies pinned to one origin** - The transport refuses to send a `Cookie` header anywhere but `https://www.alarm.com`, whatever case the header name is written in, and refuses outright to follow redirects on a request carrying one — so no server response can steer a live session cookie to another host
- **The event-stream token goes only to Alarm.com** - The stream endpoint arrives inside a server response and the token is appended to it, so the endpoint is checked to be `wss:` on an `alarm.com` host before the token is sent; anything else falls back to the known-good default
- **Input validation** - All configuration is validated at startup, with numeric bounds enforced and string lengths capped. Invalid configuration is reported at error level and leaves this platform inert; it never throws out of the constructor, because Homebridge does not guard that call and a throw terminates the whole process along with every other plugin
- **Request timeouts** - Every request has a bounded deadline covering the response *body*, not only its headers, so a stalled body read cannot wedge the poll loop. In-flight work is cancelled on shutdown
- **Bounded backoff** - A server-supplied `Retry-After` is respected but capped, and floored against the computed backoff, so neither an implausible value nor clock skew can park a poll cycle or remove the delay entirely. The plugin's own computed backoff is clamped *after* jitter, so it cannot exceed the same ceiling
- **No retry on rejected credentials** - Once Alarm.com refuses the password or the two-factor cookie, the plugin does not sign in again until Homebridge restarts, since repeated login attempts are what get accounts locked. Every *other* sign-in failure waits before the next attempt, and the wait doubles with each further failure, so an outage cannot turn into a stream of logins
- **No replay of a command that may have been accepted** - A read may be retried after an unparseable response, because that usually means the session lapsed. An arming command may not: the plugin only raises that error after a `2xx`, so the panel may already have acted, and a replay could arm twice
- **No shell, no dynamic code, almost no disk** - The plugin never spawns a process and contains no `eval`. It reads its own `package.json`, for the version it reports in the `User-Agent` and in diagnostics. The only file it writes is the homebridge-pagerduty signal store in Homebridge's storage directory, and only when `pagerdutySignals` is on; the store holds fixed alert sentences, never credentials. It has one runtime dependency (`ws`) and no install lifecycle scripts
- **Dependency auditing** - `npm audit` runs on every push to `main` and every pull request, and fails on a moderate or worse runtime advisory or a high or worse advisory anywhere in the tree; the release workflow's build job repeats the runtime audit. OSV-Scanner runs on pull requests, merge queues, pushes to `main`, and weekly. Every GitHub Action is pinned to a full commit SHA

## Credential Handling

- The Alarm.com username, password, and `twoFactorAuthenticationId` cookie are read from the Homebridge platform config. Homebridge stores that config in plain text on the host, so **host hardening is the primary mitigation** for all three.
- HomeKit can arm and disarm without an extra PIN. That is the product: the Home app tile is the keypad. `allowHomeKitArming` (default on) turns the tile display-only when you do not want that. The Alarm.com login's own arm/disarm permission still applies either way.
- The plugin holds session cookies in memory only. It never writes credentials or cookies to disk.
- No credentials or cookies are written to logs, at any level — not values, not truncations, not fingerprints. Debug may list cookie *names* after login; nothing that could identify a secret's contents.
- **Device names and Alarm.com identifiers are logged.** They are what makes a log diagnosable, so this is deliberate — but it means a log describes your home: `Master Bedroom Window: Open` is a labelled floor plan with live occupancy. Review any log before sharing it, and note that `debug: true` adds considerably more of it. The account's system ID is left out of the request URLs in the log, because no setting needs it.

## What Leaves Your Network

Two destinations, both Alarm.com, both TLS:

| Destination | Purpose |
| --- | --- |
| `https://www.alarm.com` | Sign-in, session keep-alive, device discovery, state reads, arming commands, event-stream token |
| `wss://webskt.alarm.com:8443` | Push event stream |

Every request identifies itself as `homebridge-myalarmcom/<version>` in its `User-Agent`, deliberately and honestly, rather than impersonating a browser.

Nothing else: no telemetry, no analytics, no crash reporting, no third party.

How outbound requests are paced, and when the circuit breaker refuses them, is in [How the plugin talks to Alarm.com](docs/README-DETAILED.md#how-the-plugin-talks-to-alarmcom).

## Account Lockout

This is an availability risk rather than a confidentiality one, but it is the failure mode most likely to bite you: Alarm.com disables accounts that authenticate or poll too aggressively, and a locked account means a security system you cannot reach from either HomeKit or the Alarm.com app. The plugin enforces floors on both the polling interval and the re-authentication interval rather than trusting configuration to be sensible. Do not run several instances of this plugin, or this plugin alongside another Alarm.com integration, against the same account.

## Development Scripts and Captured Data

- `npm run probe` talks to a live account. Capability discovery issues `GET` requests only, so nothing in it can arm, disarm, or unlock a device. See [scripts/README.md](scripts/README.md).
- Probe output is written to `probe-output/`, which is git-ignored. Payloads are scrubbed before they are written. A value from a field the scrubber does not know is replaced, so a field that Alarm.com adds is redacted by default. The scrubber is still best-effort: read any file before sharing it or promoting it into `tests/fixtures/`.
- Every script routes plugin log output through the same redaction the plugin itself uses, so a script cannot print something the plugin would have hidden. Terminal output still names your devices; the files written on exit are scrubbed.
- `npm run verify -- --arm` and `--arm-cycle` are the only script paths that command the panel. Both require a typed confirmation. `--arm-cycle` always attempts a disarm on its way out, including after an interrupt, and keeps its interrupt handler installed *through* that disarm so a second Ctrl-C cannot kill the process mid-disarm. `--arm` deliberately leaves the panel where it put it, and says so.
- Secret fingerprints in script output use a per-run random salt, matching the plugin. A fixed salt committed to a public repository would turn a fingerprint in a shared `probe-output/` file into an offline oracle for confirming a guessed secret.
- Prefer the interactive prompts over inline `ADC_PASSWORD=…` assignments: inline assignments land in your shell history and are visible to other local users in `ps` output.

## Best Practices for Users

1. Treat the `twoFactorAuthenticationId` cookie and your Alarm.com password as equivalent secrets
2. Restrict filesystem permissions on the Homebridge `config.json` and on any backups of it
3. If you only want HomeKit to observe system state, turn off `allowHomeKitArming`. That is the simpler path. A login that lacks permission to change arming state is still defense in depth: the plugin warns and exposes the panel as read-only rather than attempting the command
4. Keep Homebridge and this plugin updated
5. Run Homebridge with minimal system privileges
6. Use Homebridge's secure remote access features rather than exposing it directly to the internet

## Response Timeline

This is a single-maintainer project, so these are best-effort targets rather than commitments:

- **Acknowledgment**: within a few days
- **Initial assessment**: within about a week
- **Fix**: prioritised by severity, with anything critical taken first and shipped as soon as it is ready

If a report has had no response after a week, please follow up on the advisory thread.
