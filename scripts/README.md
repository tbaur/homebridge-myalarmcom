# Development scripts

[docs/README-DETAILED.md](../docs/README-DETAILED.md) explains what the plugin's options do and how to fix problems. [docs/AUTH.md](../docs/AUTH.md) explains how to copy the cookie.

| Script | Purpose |
| --- | --- |
| `probe.mjs` | Signs in to Alarm.com once, reports what the account offers, looks for a better way to sign in, and writes scrubbed JSON:API payloads to `probe-output/` for use as test fixtures. |
| `probe-command.mjs` | Finds out what the partition command endpoint accepts and how long it takes. It can send the same command once per candidate `Content-Type`, run one real arm and disarm, and add `--force-bypass` to arm over an open zone. It can command a live panel, so read the safety notes below. |
| `verify.mjs` | Runs the **compiled plugin's client** in `dist/` against a live account and prints how each device maps to HomeKit. |
| `probe-accessory.mjs` | Runs the **compiled `PartitionAccessory`** on real HAP services, to test the decisions that HomeKit users notice against a live panel: refusing an arm, sending a bypass flag, silencing a command that a newer one replaced, and choosing valid target values. It can command a live panel, so read the safety notes below. |
| `rehearse-probe.mjs` | Tests `probe-accessory.mjs` against a fake panel: how it waits, and whether the compiled plugin still refuses, bypasses and logs as the script expects. Run `npm run build` first. It needs no account and no hardware, and takes about twenty seconds. **After you change the probe or the plugin, run this before any live run.** |
| `watch-arming.mjs` | Listens to the event stream while it polls the state of partitions and sensors, and prints every change with a diff. It's made for watching a real arm or disarm from the mobile app. |
| `diagnose-stream.mjs` | Connects to the event stream in four ways (two clients × raw and encoded token) and reports which ones work. Run it when the stream stops connecting. |
| `probe-stream-refresh.mjs` | Runs the plugin's own event stream for hours and times each step of every connection and refresh: token request, DNS, TCP, TLS, and the answer to the upgrade. If it gives up on a connection, it says which step it was waiting for. |
| `lib/socket-timing.cjs` | The timed `ws` class and summary used by `probe-stream-refresh.mjs`. |
| `lib/session.mjs` | A small Alarm.com web-session client (WebForms login, cookie jar, anti-CSRF header), for the scripts that have their own version of the protocol. |
| `lib/prompt.mjs` | The prompts for credentials that the scripts share. They don't show a secret while you type it. |
| `lib/scrub.mjs` | Removes data that identifies the account from captured payloads. |
| `lib/cli.mjs` | `--help`, reading flags, and checking numeric flags, shared by the scripts. |
| `lib/plugin-logger.mjs` | Puts the plugin's own redaction around a terminal logger, for the scripts that run `dist/`. |

Every script takes `--help`, and `--help` works before you've built the project. If a credential is missing, if there's no terminal for the prompts, or if a numeric flag is malformed, the script exits with a non-zero status and a message that says what to do. It never silently skips the part that the flag is for. Numeric flags are checked before anything uses up a login.

`probe --ws` needs the global `WebSocket`, which arrived in Node 22. That's also the oldest version that the package supports. If your Node doesn't have it, the script says so and skips the event capture, instead of failing after the login.

Each script answers a different question:

- `probe.mjs` has its own version of the protocol, in order to *discover* it. Use it when Alarm.com changes something and you need to find out what.
- `verify.mjs` runs the code that users really get. Use it to confirm that a change works with real hardware.
- `watch-arming.mjs` only watches, and doesn't interpret. Use it when the question is "what does Alarm.com actually send when I do this?"
- `probe-command.mjs` answers the narrowest question of all: if several request shapes look reasonable, which one does the server accept?
- `probe-accessory.mjs` is the only one that runs the accessory itself. Use it when the question is what a HomeKit user would see.

## Timing WebSocket refreshes

```bash
npm run probe-stream                                  # build, then record for 4 hours
node scripts/probe-stream-refresh.mjs --minutes 60    # stop after an hour
```

Use this when the log shows `WebSocket token expired` or `WebSocket connection timeout` and you can't tell why. It runs the plugin's own event stream code from `dist/`, so it makes the same connections as the plugin and no others: one sign-in, one live socket that's replaced on the plugin's schedule, the plugin's retries and backoff, and the plugin's keep-alive. It doesn't poll devices and sends no commands. If you run it next to the plugin, that adds one session and one socket for the account.

Run it on the machine that runs Homebridge, because the network path is part of what it measures. The scripts aren't in the npm package, so run it from a clone of this repository after `npm ci`. If you changed the plugin's `authIntervalMinutes`, pass the same value with `--auth-interval`.

Each connection prints one line with the time that each step took. If the script gave up on a connection, the line says which step it was waiting for: the DNS answer, the TCP connection, the TLS handshake, or Alarm.com's answer to the upgrade. The script uses the plugin's own connector, so the plugin's 3-second limit on an unanswered connection applies here too. Such a connection shows as failed, waiting for the TCP connection. A refused upgrade is counted separately, by its HTTP status. The script prints a summary when you press Ctrl-C or when the time in `--minutes` is over.

The timeline and the summary go to `probe-output/`. They have timings, Alarm.com's server address and the plugin's own log lines in them, and no tokens, cookies, device names or event contents.

## Verifying the plugin against real hardware

```bash
npm run verify                        # build, discover, show mappings, listen 90s
node scripts/verify.mjs --listen 300  # longer window, e.g. while walking the house
node scripts/verify.mjs --verbose     # include every frame, not just decoded ones
node scripts/verify.mjs --arm stay    # send one arming command: stay, away, or disarm
node scripts/verify.mjs --arm-cycle   # arm stay, watch it settle, then disarm again
```

These need a build. `npm run verify` builds first. If you run the file directly, it doesn't, and it tells you when a build is missing or too old.

## Verifying the accessory, not just the client

`verify.mjs` stops at the client. Every decision that HomeKit users notice is made in `PartitionAccessory`, and a script that only calls `client.commandPartition` never gets there. `verify.mjs` even has its own copy of `buildCommandOptions`, so it can agree with a bug in the original. Use `probe-accessory.mjs` when the question is about something that the user would see.

### Rehearse before you spend a live run

```bash
node scripts/rehearse-probe.mjs
```

The part of `probe-accessory.mjs` that most needs a test is how it decides that a scenario has finished. If that's wrong, you only find out after an arm and a disarm on a real house. Three runs were lost that way. The worst of them waited for the panel to be "disarmed". The panel was disarmed already, so the wait ended at once. The run wrote its report after twelve seconds and exited while the arm was still on its way. Then the panel armed itself, with nobody left to disarm it.

To catch this, you need a panel that starts and ends in the same state, with a different one in between. That's exactly what `--supersede` does. Wait for the readings to go *quiet*, which means that they've stopped changing. Never wait for a certain value.

```bash
node scripts/probe-accessory.mjs --night-display  # read-only: sends nothing
node scripts/probe-accessory.mjs --refusal        # expects NO command to be sent
node scripts/probe-accessory.mjs --bypass         # really arms, then disarms
node scripts/probe-accessory.mjs --supersede      # really arms, then disarms
node scripts/probe-accessory.mjs --all            # all four, in that order
```

The services and characteristics are the real hap-nodejs classes, so a write goes through the same validation and the same `HapStatusError` path as in a running Homebridge. Only the Homebridge around them is fake.

`--refusal` and `--bypass` need a contact sensor that's held open. If everything is shut, the script says so and doesn't run them. `--refusal` is the unusual one. When the plugin works correctly, it sends nothing at all. The script still asks you to confirm, because when the plugin works *incorrectly*, it arms your panel.

Every scenario that can arm needs a panel that's *disarmed* when it starts. After each arm, the script disarms the panel the same way as [`probe-command.mjs --arm`](#settling-what-a-command-has-to-look-like), also after Ctrl-C. If it can't confirm the disarm, it gives the same warning and doesn't start the next scenario.

`verify.mjs` prints each sensor's raw `state` and `openClosedStatus` next to the HomeKit value that the plugin derives from them. To find a mapping error, compare that with what you can see with your own eyes. If the plugin can't be sure about a reading, the line is marked `AMBIGUOUS`.

Listening is how the last gaps in the protocol notes get filled. Walk past a motion sensor while the script runs, and you see the event, the device it belongs to, and the state from the next read, all together.

In `verify.mjs`, only `--arm` and `--arm-cycle` change anything, and both really do command the panel. Each one asks you to type an exact phrase to confirm. On a read-only account, the refusal you get is useful too, because it shows what that error looks like. Everything else only reads.

`--arm-cycle` tries to disarm before it exits, even after Ctrl-C. If you press Ctrl-C again during that disarm, the script ignores it and tells you so, instead of being killed in the middle of the disarm. The handler stays installed *through* the disarm, not just up to it. It isn't acceptable to leave someone's house armed because a development script ended badly.

`--arm` on its own does *not* disarm afterwards. That's on purpose, and the script says so once the command is accepted. If you press Ctrl-C after that, the event listener stops and the panel stays armed.

The output shows the names of your devices and which doors are open right now. Treat it as sensitive.

## Watching a real arm or disarm

```bash
npm run watch-arming                       # run until interrupted
node scripts/watch-arming.mjs --minutes 5  # stop on its own after 5 minutes
```

This one never sends a command. Start it, then arm or disarm from the Alarm.com app. It records the raw event frames with their fields decoded, and it polls and shows every partition and sensor attribute that changed. It marks each sensor change that no event announced. That's how you find the changes that the event stream doesn't tell you about.

When it ends, it prints a timeline and writes a scrubbed JSON capture to `probe-output/`. The file name has the time in it, so a second run doesn't overwrite the first. After Ctrl-C it exits with `130` instead of `0`, so a wrapper can tell an interrupted watch from a completed one. What [docs/PROTOCOL.md](../docs/PROTOCOL.md) says about arming came from this script.

## Running the probe

```bash
node scripts/probe.mjs             # prompts for credentials
node scripts/probe.mjs --ws 60     # also listen 60s for WebSocket events
```

The prompts for the password and the MFA cookie don't show what you type. The script never prints a secret or writes one to disk. It reports the *names* of the cookies, and a scrypt fingerprint of the anti-CSRF value that can't be turned back into the value. With those, you can confirm that the session worked and tell one token from another, without exposing either.

You can also set the credentials as environment variables. You need this for a run without a terminal, because these scripts can't run there in any other way:

```bash
ADC_USERNAME='you@example.com' ADC_PASSWORD='…' ADC_MFA_TOKEN='…' node scripts/probe.mjs
```

If you have a terminal, use the prompts. Inline assignments end up in your shell history, and other local users can see them in `ps` output for as long as the process runs. If you have to use them, read the value into a variable with `read -rs` first. At the very least, put a space in front of the command, if your shell respects `HISTCONTROL=ignorespace`.

## Settling what a command has to look like

```bash
node scripts/probe-command.mjs             # report what the panel advertises, send nothing
node scripts/probe-command.mjs --compare   # the same no-op disarm, once per Content-Type
node scripts/probe-command.mjs --arm stay  # one real arm, watch it settle, disarm again
```

This script exists because `Accept` and `Content-Type` are two separate things, and the plugin was sending one value for both. `--compare` keeps the body the same and only changes the label, so the result is a measurement and not an opinion. A fourth attempt changes the body instead, and sends a JSON:API document under `application/vnd.api+json`. That separates "the label is wrong" from "the label is right and needs a different body", which the status code alone can't do.

It also records what a fix needs besides a `200`: whether the response has the `data.attributes.state` that the client reads, whether Alarm.com sends a new `afg` cookie with a command response, and how long the panel takes to reach the state that the response said it wanted.

`--compare` sends real disarms. It's meant for a panel that's *already disarmed*, where a disarm changes nothing. On an armed panel, it refuses to run unless you add `--force`, and then it really does disarm your house. It also refuses to run on a read-only account, because there every command fails for a reason that has nothing to do with the question. Both `--compare` and `--arm` ask you to type a confirmation phrase in full. `--arm` disarms afterwards, even on Ctrl-C.

`--arm` needs a panel that's *disarmed* when it starts, and refuses any other. After the test it disarms the panel, reads the state until it settles, and tries up to three times. You can press Ctrl-C as often as you like, end the script with `kill`, or close the terminal: it still finishes the disarm before it ends. Only something like `kill -9`, a crash or a power cut can stop it. If the arm request isn't accepted, the script keeps checking until at least a minute after it was sent, because the request can still reach the panel late.

If it can't confirm the disarm, it says `COULD NOT DISARM. THE PANEL MAY STILL BE ARMED.` and ends with exit code 1. Then disarm at the keypad or in the Alarm.com app right away. If you closed the terminal, you can't see that warning, so check the panel yourself.

Every attempt is a real entry in your Alarm.com history.

## Getting `ADC_MFA_TOKEN`

If two-factor authentication is on, set `ADC_MFA_TOKEN` to the `twoFactorAuthenticationId` browser cookie, not to a six-digit authenticator code. [docs/AUTH.md](../docs/AUTH.md) shows you how to copy the cookie, and why you should treat it like a password.

## Diagnosing a stream that will not connect

```bash
npm run diagnose-stream               # build, then try each client and encoding
node scripts/diagnose-stream.mjs --verbose
```

It opens one socket for each combination of client and encoding, closes it at once, and reports which ones the server accepts. It sends no commands. Like the plugin, it refuses to send the live stream token to an address that isn't `wss:` on an `alarm.com` host. It uses the default address instead, which is known to be good, and says so.

## Safety

These limits are built in, and they all matter:

- **Alarm.com locks accounts that sign in or poll too aggressively.** The probe signs in once for the whole run, and leaves 1.5 seconds between requests.
- **To find out what an account can do, the probe only sends `GET` requests.** This is a live security system. A `POST` to an unknown endpoint could arm, disarm, or unlock something, so nothing in `probe.mjs` can change any state.
- **Three scripts can command the panel, and all of them ask you to type a confirmation phrase first.** `probe-command.mjs` does it with `--compare` and `--arm`. Apart from its sign-in, it only sends a `POST` to the partition command endpoint: the action you named, and after `--arm` also the disarm. `probe-accessory.mjs` can do it with `--refusal`, `--bypass`, `--supersede` and `--all`, and `verify.mjs` with `--arm` and `--arm-cycle`.
- **If you interrupt the probe, it keeps what it captured.** A run uses up a login, which is what Alarm.com polices hardest. So Ctrl-C leaves the fixtures that are already written in place, and you don't lose the whole run.
- **Scripts that run `dist/` log through the plugin's own redaction.** The promise that every line is redacted comes from the plugin's logger, not from its other parts. A script with a plain stdout logger would lose that protection. That matters, because `ws` reports a malformed address by throwing the whole URL, with the token in it.

## Output

`probe-output/` is git-ignored. Payloads are scrubbed before they're written:

- Each identifier is replaced with a made-up one, always the same one, so references between documents still work.
- Device names are replaced, and MAC and IP addresses are set to zeros.
- Contact details are removed, whatever key they arrive under.
- Redirect targets are cut down to their path, because the query string of a redirect after the login has account identifiers in it.
- Any other value that Alarm.com sent becomes `<redacted>`, unless its field is one that the plugin reads, or it's a boolean, a null or a whole number up to 999. The key stays, so you can still see which fields exist.

To keep the value of a new field, first read in the terminal output what Alarm.com puts in it, then add the field to `PROTOCOL_KEYS` in `lib/scrub.mjs`. The scrubber can still miss something: read the files before you share them or move them into `tests/fixtures/`.

The report of the accessory probe has log lines and quoted errors in it, not documents, so it's redacted one string at a time. Every partition and sensor name on the account is replaced wherever it appears. Identifiers and contact details are redacted in the same way as in the terminal output.

The terminal output is different. It names your devices and shows which doors are open. That's on purpose, because it's what makes the output useful, so review it separately before you paste it anywhere.
