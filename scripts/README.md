# Development scripts

User-facing options and troubleshooting: [docs/README-DETAILED.md](../docs/README-DETAILED.md). Cookie capture: [docs/AUTH.md](../docs/AUTH.md).

| Script | Purpose |
| --- | --- |
| `probe.mjs` | Signs in to Alarm.com once, reports what the account exposes, probes for a better authentication path, and writes scrubbed JSON:API payloads to `probe-output/` for use as test fixtures. |
| `probe-command.mjs` | Settles what the partition command endpoint accepts and how long it takes: the same command once per candidate `Content-Type`, an optional real arm/disarm cycle, and `--force-bypass` for arming over an open zone. Writes to a live panel; read the safety notes below. |
| `verify.mjs` | Drives the **compiled plugin's client** in `dist/` against a live account and prints how each device maps to HomeKit. |
| `probe-accessory.mjs` | Drives the **compiled `PartitionAccessory`** on real HAP services, so the HomeKit-facing decisions — refusing an arm, sending a bypass flag, silencing a superseded command, choosing valid target values — run against a live panel. Writes to a live panel; read the safety notes below. |
| `rehearse-probe.mjs` | Exercises `probe-accessory.mjs`'s waiting helpers against a fake panel. No account, no hardware, about a minute. **Run it before any live run after changing the probe.** |
| `watch-arming.mjs` | Streams events while polling partition and sensor state, printing every change with a diff. Built for watching a real arm/disarm driven from the mobile app. |
| `diagnose-stream.mjs` | Connects to the event stream four ways (two clients × raw and encoded token) and reports which combinations work. Run it when the stream stops connecting. |
| `probe-stream-refresh.mjs` | Runs the plugin's own event stream for hours and times each step of every connection and refresh: token request, DNS, TCP, TLS, and the answer to the upgrade. When a connection is given up on, it says which step it was waiting for. |
| `lib/socket-timing.cjs` | The timed `ws` class and summary used by `probe-stream-refresh.mjs`. |
| `lib/session.mjs` | Minimal Alarm.com web-session client (WebForms login, cookie jar, anti-CSRF header) used by the scripts that reimplement the protocol. |
| `lib/prompt.mjs` | Credential prompts shared by every script. Secrets are read without echoing. |
| `lib/scrub.mjs` | Removes account-identifying data from captured payloads. |
| `lib/cli.mjs` | `--help`, flag reading, and numeric flag validation shared by every script. |
| `lib/plugin-logger.mjs` | Wraps a terminal logger in the plugin's own redaction, for the scripts that drive `dist/`. |

Every script takes `--help`, and `--help` works before the project is built. Each script exits non-zero with an actionable message when a credential is missing, when there is no terminal to prompt at, or when a numeric flag is malformed — rather than silently skipping the phase that flag configures. Numeric flags are validated before anything spends a login.

`probe --ws` needs the global `WebSocket`, which arrived in Node 22 — the same floor the package declares. On a build without it, the script says so and skips the event capture rather than failing after the login.

They answer different questions. `probe.mjs` reimplements the protocol in order to *discover* it, and is the right tool when Alarm.com changes something and you need to find out what. `verify.mjs` exercises the code that actually ships, and is the right tool for confirming a change behaves correctly against real hardware. `watch-arming.mjs` observes rather than interprets, which is what you want when the question is "what does Alarm.com actually send when I do this?" `probe-command.mjs` answers a narrower question than any of them: of several request shapes that all look reasonable, which one does the server take? `probe-accessory.mjs` is the only one that runs the accessory itself, and is the right tool when the question is what a HomeKit user would experience.

## Timing WebSocket refreshes

```bash
npm run probe-stream                                  # build, then record for 4 hours
node scripts/probe-stream-refresh.mjs --minutes 60    # stop after an hour
```

Use it when the log shows `WebSocket token expired` or `WebSocket connection timeout` and the reason is not clear. It runs the plugin's own event stream code from `dist/`, so it makes the same connections the plugin makes and no others: one sign-in, one live socket replaced on the plugin's schedule, the plugin's retries and backoff, and the plugin's keep-alive. It does not poll devices and sends no commands. Running it beside the plugin adds one session and one socket for the account.

Run it on the machine that runs Homebridge, because the network path is part of what it measures. The plugin's own connector is used, so its 3-second limit on an unanswered connection applies here too; such a connection shows as failed, waiting for the TCP connection. The scripts are not in the npm package, so run it from a clone of this repository after `npm ci`. If you changed the plugin's `authIntervalMinutes`, pass the same value with `--auth-interval`. Each connection prints one line with the time each step took. A connection that was given up on says which step it was waiting for: the DNS answer, the TCP connection, the TLS handshake, or Alarm.com's answer to the upgrade. A refused upgrade is counted separately, by its HTTP status. Ctrl-C or the end of `--minutes` prints a summary.

The timeline and summary go to `probe-output/`. They hold timings, Alarm.com's server address and the plugin's own log lines, and no tokens, cookies, device names or event contents.

## Verifying the plugin against real hardware

```bash
npm run verify                        # build, discover, show mappings, listen 90s
node scripts/verify.mjs --listen 300  # longer window, e.g. while walking the house
node scripts/verify.mjs --verbose     # include every frame, not just decoded ones
node scripts/verify.mjs --arm stay    # send one arming command: stay, away, or disarm
node scripts/verify.mjs --arm-cycle   # arm stay, watch it settle, then disarm again
```

These need a build. `npm run verify` builds first; running the file directly does not, and will tell you so.

## Verifying the accessory, not just the client

`verify.mjs` stops at the client. Every HomeKit-facing decision lives in `PartitionAccessory`, and none of it is reachable from a script that only calls `client.commandPartition` — `verify.mjs` goes as far as hand-copying `buildCommandOptions`, so it can agree with a bug in the original. Use `probe-accessory.mjs` when the question is about behaviour the user would see.

### Rehearse before you spend a live run

```bash
node scripts/rehearse-probe.mjs
```

Deciding when a scenario has finished is the part of this script that is worth testing, because getting it wrong costs an arm/disarm cycle on a real house to discover. Three runs were spent that way. The worst of them waited for the panel to be "disarmed" and so returned instantly, the panel being disarmed already: the run wrote its report twelve seconds in and exited while the arm was still on its way, leaving the panel to arm itself with nobody left to disarm it.

The shape that catches this is a panel that starts and ends in the same state with a different one in between, which is exactly what `--supersede` does. Wait for the readings to go *quiet*, never for a value.

```bash
node scripts/probe-accessory.mjs --night-display  # read-only: sends nothing
node scripts/probe-accessory.mjs --refusal        # expects NO command to be sent
node scripts/probe-accessory.mjs --bypass         # really arms, then disarms
node scripts/probe-accessory.mjs --supersede      # really arms, then disarms
node scripts/probe-accessory.mjs --all            # all four, in that order
```

Services and characteristics are the genuine hap-nodejs classes, so a write goes through the same validation and the same `HapStatusError` path it would in a running Homebridge. Only the Homebridge shell is faked.

`--refusal` and `--bypass` need a contact sensor held open, and the script says so and stops if everything is shut. `--refusal` is the odd one: a correct run sends nothing at all, so it still asks for confirmation because an *incorrect* run arms your panel.

It prints each sensor's raw `state` and `openClosedStatus` alongside the HomeKit value the plugin derives, so a mapping error is visible by reading it against what you can see with your own eyes. Anything the plugin cannot resolve confidently is flagged `AMBIGUOUS`.

Listening is how the remaining protocol gaps get closed: walk past a motion sensor while it runs and the event, the device it resolves to, and the re-read state all appear together.

`--arm` and `--arm-cycle` are the only parts that write, and both really do command the panel. Each requires typing the action name to confirm. On a read-only account the resulting refusal is itself the useful output, since it pins down the error shape. Everything else is `GET` only.

`--arm-cycle` attempts a disarm on its way out, including after Ctrl-C, and a second Ctrl-C during that disarm is ignored with a message rather than killing the process mid-disarm — the handler stays installed *through* the disarm, not just up to it. Leaving someone's house armed because a development script exited badly is not an acceptable outcome.

`--arm` on its own deliberately does *not* disarm afterwards, and says so once the command is accepted. Ctrl-C from there stops the event listener and leaves the panel armed.

The output lists your device names and which doors are currently open. Treat it as sensitive.

## Watching a real arm or disarm

```bash
npm run watch-arming                       # run until interrupted
node scripts/watch-arming.mjs --minutes 5  # stop on its own after 5 minutes
```

This one never writes anything. Start it, then arm or disarm from the Alarm.com app, and it records what arrives: raw event frames with their fields decoded, and a poll-driven diff of every partition and sensor attribute that changed. Attribute changes that no event announced are flagged, which is how you find the state transitions the event stream does not tell you about.

On exit it prints a timeline and writes a scrubbed, timestamped JSON capture to `probe-output/`, so a second run does not overwrite the first. Ctrl-C exits `130` rather than `0`, so a wrapper can tell an interrupted watch from a completed one. The arming behaviour recorded in [docs/PROTOCOL.md](../docs/PROTOCOL.md) came from this script.

## Running the probe

```bash
node scripts/probe.mjs             # prompts for credentials
node scripts/probe.mjs --ws 60     # also listen 60s for WebSocket events
```

The password and MFA prompts do not echo. No secret is printed to the terminal or written to disk: the run reports cookie *names* and a non-reversible scrypt fingerprint of the anti-CSRF value, so you can confirm the session worked and tell one token from another without exposing either.

Credentials may be supplied as environment variables instead — needed for a non-interactive run, and the only way to run these scripts without a terminal:

```bash
ADC_USERNAME='you@example.com' ADC_PASSWORD='…' ADC_MFA_TOKEN='…' node scripts/probe.mjs
```

Prefer the prompts when a terminal is available. Inline assignments land in your shell history and are visible to other local users in `ps` output for the lifetime of the process. If you must use them, `read -rs` into a variable first, or at minimum prefix the command with a space where your shell honours `HISTCONTROL=ignorespace`.

## Settling what a command has to look like

```bash
node scripts/probe-command.mjs             # report what the panel advertises, send nothing
node scripts/probe-command.mjs --compare   # the same no-op disarm, once per Content-Type
node scripts/probe-command.mjs --arm stay  # one real arm, watch it settle, disarm again
```

This exists because `Accept` and `Content-Type` are separate negotiations and the plugin was sending one value for both. `--compare` holds the body constant and varies only the label, so the result is a measurement rather than an argument. A fourth attempt varies the body instead, sending a JSON:API document under `application/vnd.api+json`, which separates "the label is wrong" from "the label is right and demands a different body" — a distinction the status code alone does not make.

It also records what a fix needs beyond a `200`: whether the response carries the `data.attributes.state` shape the client destructures, whether Alarm.com reissues the `afg` cookie on a command response, and how long the panel takes to reach the state the response claimed it wanted.

`--compare` sends real disarms. It runs them against a panel that is *already disarmed*, where a disarm is a no-op, and refuses to run against an armed one unless you add `--force`. It also refuses outright on a read-only account, because there every command fails for a reason that has nothing to do with the one being investigated. Both `--compare` and `--arm` need a confirmation phrase typed in full. `--arm` disarms afterwards, including on Ctrl-C, and ignores a second Ctrl-C during that disarm.

Every attempt is a real entry in your Alarm.com history.

## Getting `ADC_MFA_TOKEN`

If two-factor authentication is enabled, set `ADC_MFA_TOKEN` to the `twoFactorAuthenticationId` browser cookie — not a six-digit authenticator code. Capture steps and why to treat it like a password: [docs/AUTH.md](../docs/AUTH.md).

## Diagnosing a stream that will not connect

```bash
npm run diagnose-stream               # build, then try each client and encoding
node scripts/diagnose-stream.mjs --verbose
```

It opens and immediately closes one socket per client/encoding combination and reports which ones the server accepts. Read-only. Like the plugin, it refuses to send the live stream token to an endpoint that is not `wss:` on an `alarm.com` host, falling back to the known-good default and saying so.

## Safety

Two constraints are built in, and both matter:

- **Alarm.com locks accounts that authenticate or poll too aggressively.** The probe uses a single login for the whole run and spaces every request 1.5 seconds apart.
- **Capability discovery issues `GET` requests only.** This is a live security system. Probing an unknown endpoint with `POST` could arm, disarm, or unlock something, so nothing in `probe.mjs` is capable of changing state. `probe-command.mjs` is the one exception, and it is narrow by construction: it POSTs only to the partition command endpoint, only to the action you named, and only after you type a confirmation phrase.
- **Interrupting the probe keeps what it captured.** A run spends a login, which is the operation Alarm.com polices hardest, so Ctrl-C leaves the fixtures already written in place rather than discarding the whole run.
- **Scripts that drive `dist/` log through the plugin's own redaction.** The "every line is redacted" guarantee belongs to the plugin's logger, not to its components, so a script that supplied a plain stdout logger would opt out of it — and `ws` reports a malformed endpoint by throwing the whole URL, token included.

## Output

`probe-output/` is git-ignored. Payloads are scrubbed before they are written — identifiers are pseudonymized consistently (so cross-references between documents still resolve), device names are replaced, MAC and IP addresses are zeroed, contact details are removed regardless of the key they arrive under, and redirect targets are reduced to their path because a post-login redirect query string carries account identifiers. Any other value that Alarm.com sent becomes `<redacted>` unless its field is one the plugin reads, or it is a boolean, a null or a whole number up to 999. The key stays, so you can still see which fields exist. To keep a new field's value, read what Alarm.com puts in it in the terminal output, then add the field to `PROTOCOL_KEYS` in `lib/scrub.mjs`. The scrubber is best-effort: read the files before sharing them or promoting them into `tests/fixtures/`.

The accessory probe's report holds log lines and quoted errors rather than documents, so it is redacted string by string. Every partition and sensor name on the account is replaced wherever it appears, and identifiers and contact details are redacted the same way as in terminal output.

Terminal output is a different matter. It names your devices and shows which doors are open by design, because that is what makes it useful — so review it separately before pasting it anywhere.
