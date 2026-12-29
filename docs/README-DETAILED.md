# homebridge-myalarmcom: detailed documentation

Install and the options table are in the [README](../README.md). This page covers what the options mean in practice, how the tiles behave, the log lines worth searching for, and how to read a `Health:` line.

- [Configuration details](#configuration-details)
- [How the tiles behave](#how-the-tiles-behave)
- [How the plugin talks to Alarm.com](#how-the-plugin-talks-to-alarmcom)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Collecting diagnostics](#collecting-diagnostics)
- [Reading a Health line](#reading-a-health-line)

## Configuration details

The plugin reads its configuration once, at startup. Every change needs a Homebridge restart.

**Bad values never take the bridge down.** A missing username or password, a six-digit code where the two-factor cookie belongs, or a whole cookie header pasted in place of one value is logged as an error, and this platform stays off while the rest of the bridge runs. A number outside its range is moved to the nearest allowed value, with a warning. Leaving a setting out, or setting it to `null`, uses its default. A true/false setting written any other way, such as `"false"` in quotes, falls back to its default with a warning, except `allowHomeKitArming`, which falls back to off. Spaces at either end of the password are removed before signing in, with a warning, so a password that really starts or ends with a space cannot be used.

**`allowHomeKitArming`.** HomeKit has no PIN prompt, so anyone who can control this accessory, including through Siri and automations, can arm and disarm the panel. Turn it off to keep the tile as a display. The Alarm.com login's own permission to change the arming state applies either way: a login without it gets a display-only tile too.

**`allowSensorBypass`.** The Alarm.com app asks before bypassing an open sensor. HomeKit gives the plugin no way to ask. With this on, and a panel that offers bypass for the requested mode, an arm from Siri or the Home app can leave an open door unmonitored. HomeKit does not show the bypass, but the log warns and names each contact that HomeKit shows as open. With it off, or on a panel that does not offer bypass for that mode, an arm over an open contact is refused at once and the log names the contact.

The warning and the refusal need an account with exactly one partition, counting any left out by `ignoredDeviceIds`. With more than one, the plugin cannot tell which partition a sensor belongs to, so it sends the arm without either. A panel that will not arm over an open contact does not answer, and the request gives up after a minute. A contact that Alarm.com reports as bypassed, or whose two readings disagree, does not stop the arm, but the warning still names it.

**`includeUnmonitoredSensors`.** Sensors Alarm.com reports as unmonitored are hidden by default, because nobody is watching their readings. When you show them, HomeKit marks them inactive.

**`ignoredDeviceIds`.** Each device's ID is in the log line that adds it, and is its Serial Number in the Home app.

**`pollIntervalSeconds`.** Polling is the safety net behind the event stream. A long interval means a missed event, or a stream outage, takes that long to correct.

**`authIntervalMinutes`.** The plugin keeps one session alive with a keep-alive every few minutes, so it rarely signs in at all. This setting is how long a session may go without a keep-alive confirming it before the plugin signs in again. It is also the longest the plugin waits between sign-ins when Alarm.com keeps dropping sessions.

**`diagnosticsInterval`.** `0` is off. Otherwise at least `30`; at 30 seconds that is a lot of log lines, so prefer `300` or more. See [Reading a Health line](#reading-a-health-line).

**`debug`.** Writes the plugin's own debug lines into the normal log, marked `[debug]`, so Homebridge Debug Mode is not needed. Turning it on or off needs a restart, like every setting. Read [Collecting diagnostics](#collecting-diagnostics) before you share a debug log.

**`pagerdutySignals`.** See [PagerDuty](#pagerduty).

## How the tiles behave

**Unknown means "No Response", never a guess.** The plugin will not show "disarmed", "closed" or "no smoke" when it does not know.

- After a restart, every tile shows "No Response" and a fault until Alarm.com has been read, and the panel refuses arm and disarm until then. If startup stops, with `Initial discovery failed and will not be retried` in the log, the tiles stay that way until you fix the problem and restart Homebridge.
- A device not read for 5 minutes, or for twice the poll interval if that is longer, shows "No Response" and a fault until it is read again. The log says so once.
- A sensor state the plugin does not recognise falls back to Alarm.com's open/closed reading, and the log says so. If the state and the open/closed reading disagree, the tile shows the tripped one (open, motion or smoke), and the log says so. If the plugin cannot interpret either, or the device changes type, the tile shows "No Response" and a fault. A device that comes back with a type the plugin does not support keeps its tile the same way, until Homebridge restarts.
- A door or window change pushed by Alarm.com shows at once. Alarm.com's own reading can lag the push by up to about a minute, so a reading that still shows the old state does not undo the change for that minute; the plugin keeps reading until they agree, and after the minute Alarm.com's reading wins.
- A panel state the plugin does not recognise shows "No Response" and a fault until Alarm.com reports a state it knows.

**Triggered alarm.** During an alarm Alarm.com keeps reporting the arming mode, plus a separate alarm flag. The plugin shows the alarm, with the panel's own arming mode as the target.

**Night arming.** Offered as a control when the panel advertises it, and while the panel is night-armed from the keypad. Always shown when the panel reports it.

**Arming takes a while.** Alarm.com holds an arming request open until the panel acknowledges, which takes about 20 seconds. HomeKit gives up waiting after 9, so the plugin answers HomeKit at 8 seconds, keeps the tile on the requested state, and logs the real outcome when it arrives. If the request fails after that and the panel did not act, the tile goes back to the panel's last reading at once. If the panel may have acted, for example because the reply was lost, the tile shows No Response until the next reading, because the last one can be wrong by then. A reading that still shows the state from before an accepted request does not count for the first minute and a half, because Alarm.com accepts a request a little before the panel acts. If the panel never reaches the requested state, the tile falls back to the panel's real state at the first read after about a minute and a half. A request made while another is still running waits for it, and only the latest one is sent, counting its minute and a half from then. Asking again for the state already being requested sends nothing new. Both kinds answer HomeKit like the first: failed if they fail within 8 seconds. A waiting request that a newer one replaces was never sent, so it is reported as failed too.

**Change lines.** Each change to a tile is logged once, with where it came from:

```text
Zone One: Open (Alarm.com | Delivery: 820ms)
Zone One: Closed (Plugin poll)
Alarm Panel: Armed Stay (HomeKit | 18.4s, accepted)
```

- `Alarm.com`: a push from Alarm.com over the WebSocket accounts for the change, and the change came no more than a minute after the push.
  - An open, close, or open-and-close push for a contact sensor says which state the door went to. Only a change to that state is labelled `Alarm.com`. A door that opens and shuts again within a second or two sends one push for both, so its close is labelled `Alarm.com` too.
  - Any other push says only that the device changed, so the first change after it is labelled `Alarm.com`.
  - A push that a sensor sends when it is bypassed, or when the bypass is cleared, changes nothing, so it labels nothing.
  - `Delivery` is the time from Alarm.com's timestamp on the push to its arrival. It is shown on the push's first change line only, and left out when that time is missing, negative or over a minute.
- `Plugin poll`: a read found the change, and no push accounts for it.
- `HomeKit`: an arm or disarm sent from HomeKit. The time runs from sending the request to Alarm.com accepting it. Accepted is not confirmed: the reads that follow show what the panel did.

**Devices added or removed at the panel** are picked up by an hourly check, with no restart needed. If a device disappears, the plugin keeps its tile until a later check, normally the next hourly one, agrees, because the reply from Alarm.com can be incomplete. Meanwhile the tile shows "No Response" once its last reading is too old.

## How the plugin talks to Alarm.com

Alarm.com locks accounts that sign in or poll too often, and a locked account also loses the Alarm.com app. Everything here follows from that.

- **Push first, polling behind it.** Alarm.com's event stream says which device changed, and the plugin then reads that device. Every device is also read on the poll interval. If the stream fails repeatedly, the plugin relies on polling and tries the stream again every 15 minutes. If it failed because Alarm.com would not issue a stream token, it tries again as soon as a read works. Some of Alarm.com's WebSocket servers sometimes leave a new connection unanswered, so a connection gets 3 seconds to be answered and is then tried again after 2 seconds, with the same token. At startup the plugin waits for these quick tries before it logs `Platform Ready`. A server that answers, even to refuse, gets the usual backoff.
- **One session, kept alive.** The plugin signs in once and keeps the session alive. It signs in again when Alarm.com drops the session or it goes unconfirmed for `authIntervalMinutes`, and never sooner than 10 minutes after the last successful sign-in. A failed sign-in is retried after a wait that doubles each time, from 3 seconds up to 10 minutes. If Alarm.com rejects the password or the two-factor cookie, the plugin stops signing in until Homebridge restarts.
- **Paced requests.** At most one request a second and 60 a minute.
- **Circuit breaker.** After 5 failures within 5 minutes, requests are refused locally for 30 seconds at a time until Alarm.com answers again.
- **Request tags.** API lines in the log carry a short tag and a duration, like `[3f9c1e, 412ms]`. Every retry and failure of one request shares its tag.

Wire-level details: [PROTOCOL.md](PROTOCOL.md). How the code is built: [DEVELOPMENT.md](../DEVELOPMENT.md).

## PagerDuty

The plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty). It is off until you turn it on, and it needs Node 22.13 or later. On an older Node the plugin logs one warning and runs without signals.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings, under **Advanced**.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-myalarmcom to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step.

Each condition opens an alert while it holds and resolves it when it clears:

| Signal | Severity | On when |
| --- | --- | --- |
| `alarm-active` | critical | A partition this plugin shows is in alarm. |
| `smoke-active` | critical | A smoke detector this plugin shows is tripped. |
| `auth-failed` | error | Sign-in failed in a way that may need a person: a rejected password or two-factor cookie, a sign-in page the plugin cannot read, or a sign-in that Alarm.com answered without the cookie the plugin needs. The plugin keeps trying the last two, and the signal clears once a sign-in or read succeeds. |
| `cloud-offline` | error | No successful device read within 5 minutes of launch, or of the first failed read. |

- **Alarm and smoke** are written from completed reads only. An open door, motion, or an arm or disarm does not page. A fire can open both alerts; mute one in homebridge-pagerduty if you want only one. A smoke detector the plugin does not show, such as an unmonitored one, does not page.
- **Nothing is cleared without a read.** Alarm and smoke are not cleared while sign-in has never worked, while Alarm.com has not returned a device it lists, or while no partition or smoke detector is being shown. A restart during an alarm does not resolve the page before the panel has been read.
- **`cloud-offline`** stays off while `auth-failed` is on, so one cause sends one page. A network failure, a session that will sign in again, a 403 or an open circuit breaker does not turn on `auth-failed`.
- **Startup** logs `homebridge-pagerduty support is enabled (alarm-active, smoke-active, auth-failed, cloud-offline)` once, before signing in.
- **Shutdown** closes the store and clears nothing. The next startup writes the current state once Alarm.com answers.

Alert summaries are fixed sentences. They name no zone, account or address.

## Troubleshooting

Search the log for the quoted text. `N`, `…` and words in angle brackets stand for values that change.

- **`is not starting because its configuration is unusable`.** The errors just above it name each problem. Fix them and restart Homebridge. The rest of the bridge keeps running.
- **`Initial discovery failed: … Retrying in Ns`.** Startup could not read Alarm.com, usually because of a network problem or an Alarm.com outage. The plugin keeps trying on its own.
- **`Initial discovery failed and will not be retried`.** The line says why, and an earlier line usually says what to do. Fix the problem and restart Homebridge.
- **`requires two-factor verification`.** The `twoFactorAuthenticationId` cookie is missing, expired, for a different account, or was copied from a sign-in where "remember/trust this device" was not ticked. That last one is the common case, because Alarm.com sets the cookie either way. Copy a fresh one ([AUTH.md](AUTH.md)) and restart Homebridge.
- **`rejected the configured username or password`.** Fix them and restart Homebridge.
- **`neither accepted nor refused the sign-in`.** Alarm.com answered the sign-in with a page that is not the sign-in form, which a maintenance page can do. The password was not refused. The plugin tries again after 10 minutes, then after a wait that doubles each time, up to 6 hours.
- **`Could not find the login form fields`.** Alarm.com served a sign-in page without the form the plugin fills in. A maintenance page can do this, so the plugin keeps trying. If it continues, Alarm.com changed its sign-in page: please open an issue.
- **`issued a new two-factor trust token`.** Alarm.com did not accept the configured cookie and handed back a different one. Requests still work for now. Copy a fresh cookie before they stop.
- **`Skipping "<name>"`.** That sensor is an unsupported type, or Alarm.com reports it as unmonitored (see `includeUnmonitoredSensors`). A device in `ignoredDeviceIds` is left out without a line of its own.
- **`cannot change the arming state`** or **`HomeKit arming is turned off`.** The panel is display-only. Use a login that may arm and disarm, or turn `allowHomeKitArming` back on.
- **`Did not send the request for "<name>"`.** An arm or disarm arrived before Alarm.com had been read since Homebridge started. Nothing was sent.
- **`cannot reach <state> because`.** The arm was refused before sending, because a contact is open and no bypass will happen. The line names the contacts and what to do:

    ```
    Alarm Panel: cannot reach Armed Stay because Zone One is open. Close it, or turn on "Allow arming with open sensors" to have the panel bypass it.
    ```

- **`so the panel is asked to bypass`.** An arm was requested with contacts open, and `allowSensorBypass` is on, so the panel is asked to bypass them. The line names each one.

- **`requesting <state>`, then `<state> (HomeKit | Ns, accepted)`.** Normal. See "Arming takes a while" under [How the tiles behave](#how-the-tiles-behave).
- **`holding <state> until the command already running finishes`** or **`is already being requested`.** You asked for a state while a request was still running. Only your latest request is sent, after the running one finishes. A request for the state that is already being sent is not sent twice.
- **`did not reach <state>`.** The panel ended up somewhere other than the requested state, usually because of an open zone or a keypad abort. The tile shows the panel's real state.
- **`no confirmation for <state>`.** The plugin cannot tell whether the panel acted: the reply was lost or unreadable, a gateway gave up, Alarm.com redirected the request, or Homebridge stopped mid-request. Check the Alarm.com app before trying again.
- **`could not reach <state>`.** The request was refused, or never sent. The line says which.
- **`Alarm.com cloud connectivity lost`.** No device has been read for long enough to trust, so HomeKit shows the panel and sensors as not responding. The lines before it usually say why. With `debug` on, each failed read's full error is on a `Poll failed` line. `Alarm.com cloud connectivity restored` follows when a read works again, with a line naming any device Alarm.com still leaves out.
- **`Alarm.com has not returned <names> for N minutes`.** Alarm.com answered but left those devices out, so HomeKit shows them as not responding. `Alarm.com returns every device again` follows when it includes them.
- **`Alarm.com requests failing (Circuit Breaker CLOSED -> OPEN)`.** Requests failed repeatedly, so the plugin refuses them locally for 30 seconds at a time until Alarm.com answers again. `Alarm.com requests successful (Circuit Breaker HALF_OPEN -> CLOSED)` follows when it does.
- **`WebSocket closed`**, **`WebSocket error`**, **`WebSocket connection timeout`**, **`WebSocket token expired`** or **`Failed to create WebSocket`.** Push updates stopped. The plugin reconnects on its own (`WebSocket reconnecting in Ns`) and logs `WebSocket authenticated and ready` when they work again. Polling keeps HomeKit current in the meantime. An occasional drop is normal. `WebSocket error: no answer from <address> in Ns` as a warning means one of Alarm.com's servers did not answer the connection; the plugin tries again within seconds. The same line as an error means the quick tries all went unanswered, and the plugin backs off as usual. `WebSocket token expired` means the refresh did not finish before the token ran out, usually because Alarm.com answered slowly or not at all. With `debug` on, the lines before it say why.
- **`WebSocket unavailable after N attempts`.** The WebSocket kept failing, usually during an Alarm.com outage. The plugin relies on polling and tries again every 15 minutes, or as soon as a read works if Alarm.com was refusing requests. Later attempts in the same outage are logged only with `debug` on, until `WebSocket authenticated and ready`.
- **`keep-alive failed repeatedly`.** The session was dropped after repeated failed keep-alives, and the next request signs in again. Usually a network blip.
- **`no longer lists N device(s) in HomeKit`.** Devices disappeared from Alarm.com's list. They are kept until a later check agrees. If you removed them at the panel, they go away on their own.
- **`returned no detail for N device(s)`.** Alarm.com listed devices but did not describe them. Their tiles are kept, and show "No Response" if Alarm.com keeps leaving them out.
- **`reported an arming state this plugin does not recognise`.** The panel tile shows "No Response" and a fault until Alarm.com reports a state the plugin knows. Please open an issue with the state number.
- **`Poll failed`**, **`Rediscovery failed`** or **`Targeted refresh of N device(s) failed`.** A read failed in a way that will not clear on its own. The rest of the line is the error; search this list for it. If reads keep failing with the same kind of error, only the first is logged as an error until a read succeeds.
- **`which this plugin does not recognise as a matched pair`.** A sensor sent a reading the plugin does not fully understand. The line says which value the tile shows. Please open an issue with the numbers in the line.
- **`neither of which this plugin recognises`.** The plugin cannot interpret a sensor's reading, so the tile shows "No Response" and a fault until a usable reading arrives. Please open an issue with the numbers in the line.
- **`is now reporting as a <kind> sensor`.** An Alarm.com device ID changed hardware type. Its tile shows "No Response" until you restart Homebridge, which publishes it again as the new type.
- **`after its push event said`.** Alarm.com pushed a door or window change, but a minute later its own reading still said the opposite. The tile now shows Alarm.com's reading. If this keeps happening for one sensor, please open an issue.

## Collecting diagnostics

Set `diagnosticsInterval` to `300`, turn on [`debug`](#configuration-details), restart, and reproduce the problem. Attach the `Health:` lines and the log around them.

Review the log before sharing it. Credentials are redacted, but device names and Alarm.com IDs are not, so a log describes your home's layout and activity.

## Reading a Health line

```
Health: healthy | devices 1p/19s | ws connected | api p50 120ms p95 410ms (req 42, err 0)
```

| Field | Meaning |
| --- | --- |
| `healthy` / `degraded` | Overall state. A degraded line lists its reasons in brackets. |
| `devices 1p/19s` | Partitions and sensors shown in HomeKit. |
| `ws` | WebSocket: `connected`, `connecting`, `disconnected`, `closed`, or `disabled` when `useEventStream` is off. |
| `api p50 / p95` | Typical and slow request times over recent requests. |
| `req` / `err` | Requests and errors since the previous `Health:` line, or since startup on `Diagnostics start` and `Diagnostics stop`. |

Reasons for `degraded`:

| Reason | Meaning |
| --- | --- |
| `stateStale` | Some devices have not been read for long enough that HomeKit shows them as not responding. |
| `sensorUnreadable` | A sensor sent a reading the plugin cannot interpret, so HomeKit shows it as not responding. |
| `circuitBreakerOpen` | Requests are being refused locally after repeated failures. |
| `webSocketDown` | The WebSocket is expected but has been down for over a minute. |
| `apiErrorRateHigh` | More than half of recent requests failed. |

When health changes between two lines, a `Health degraded:` warning or a `Health recovered:` line follows the regular one.

`Diagnostics start` is logged once the platform is ready, and `Diagnostics stop` at shutdown. With `debug` on, the full report, including plugin version, uptime and the settings in use (never credentials), is logged at debug.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) for details.
