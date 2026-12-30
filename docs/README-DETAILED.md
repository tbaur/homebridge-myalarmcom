# homebridge-myalarmcom: detailed documentation

The [README](../README.md) shows you how to install the plugin, and has the options table. This page explains what the options do in practice, how the tiles behave, which log lines are worth searching for, and how to read a `Health:` line.

- [Configuration details](#configuration-details)
- [How the tiles behave](#how-the-tiles-behave)
- [How the plugin talks to Alarm.com](#how-the-plugin-talks-to-alarmcom)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Collecting diagnostics](#collecting-diagnostics)
- [Reading a Health line](#reading-a-health-line)

## Configuration details

The plugin reads its configuration once, at startup, so every change needs a Homebridge restart.

**Bad values never take the bridge down.** With some mistakes, this platform stays off and the log has an error that says why, while the rest of the bridge runs. That happens with a missing username or password, a six-digit code where the two-factor cookie belongs, or a whole cookie header pasted in place of one value. These don't stop it:

- If a number is outside its range, the plugin uses the nearest allowed value and logs a warning.
- If you leave an optional setting out, or set it to `null`, the plugin uses its default.
- If a true/false setting is written in any other way, such as `"false"` in quotes, the plugin uses its default and logs a warning. The exception is `allowHomeKitArming`, which is then off.
- The plugin removes spaces at either end of the password before it signs in, and logs a warning. So you can't use a password that really starts or ends with a space.

**`allowHomeKitArming`.** HomeKit has no PIN prompt, so anyone who can control this accessory, including through Siri and automations, can arm and disarm the panel. Turn it off to use the tile only as a display. Whatever you choose here, the Alarm.com login also needs its own permission to change the arming state. If it doesn't have that, the tile is display-only too.

**`allowSensorBypass`.** The Alarm.com app asks you before it bypasses an open sensor. HomeKit doesn't give the plugin a way to ask. If this is on, and the panel offers bypass for the mode you ask for, an arm from Siri or the Home app can leave an open door unmonitored. HomeKit doesn't show the bypass, but the log has a warning that names each contact that HomeKit shows as open. If this is off, or the panel doesn't offer bypass for that mode, the plugin refuses at once to arm over an open contact, and the log names the contact.

The plugin only warns or refuses like this if the account has exactly one partition, counting any that you left out with `ignoredDeviceIds`. With more than one, it can't tell which partition a sensor belongs to, so it sends the arm request with no warning and no refusal. If a panel won't arm over an open contact, it doesn't answer, and the request gives up after a minute. A contact that Alarm.com reports as bypassed, or whose two readings disagree, doesn't stop the arm, but the warning still names it.

**`includeUnmonitoredSensors`.** The plugin hides sensors that Alarm.com reports as unmonitored, because nobody is watching their readings. If you show them, HomeKit marks them as inactive.

**`ignoredDeviceIds`.** You can find a device's ID in the log line that adds it. In the Home app, it's the Serial Number.

**`pollIntervalSeconds`.** Polling is the safety net behind the event stream. If the stream misses an event or is down, it can take this long until HomeKit is right again.

**`authIntervalMinutes`.** The plugin keeps one session alive with a keep-alive every few minutes, so it rarely signs in at all. This setting is how long a session may go without a keep-alive that confirms it, before the plugin signs in again. It's also the longest that the plugin waits between sign-ins when Alarm.com keeps dropping sessions.

**`diagnosticsInterval`.** `0` is off. Otherwise the lowest value is `30`. A line every 30 seconds fills the log quickly, so it's better to use `300` or more. See [Reading a Health line](#reading-a-health-line).

**`debug`.** Writes the plugin's own debug lines to the normal log, marked `[debug]`, so you don't need Homebridge Debug Mode. Like every setting, it only changes after a restart. Read [Collecting diagnostics](#collecting-diagnostics) before you share a debug log.

**`pagerdutySignals`.** See [PagerDuty](#pagerduty).

## How the tiles behave

**Unknown means "No Response", never a guess.** The plugin never shows "disarmed", "closed" or "no smoke" when it doesn't know.

- After a restart, every tile shows "No Response" and a fault until the plugin has read Alarm.com, and the panel refuses to arm or disarm until then. If startup stops, with `Initial discovery failed and will not be retried` in the log, the tiles stay that way until you fix the problem and restart Homebridge.
- If the plugin hasn't read a device for 5 minutes, or for twice the poll interval if that's longer, the device shows "No Response" and a fault until the plugin reads it again. The log says so once.
- If a sensor reports a state that the plugin doesn't recognize, the plugin uses Alarm.com's open/closed reading instead, and the log says so.
- If the state and the open/closed reading disagree, the tile shows the tripped one (open, motion or smoke), and the log says so.
- If the plugin can't interpret either of them, or the device changes type, the tile shows "No Response" and a fault. If a device comes back with a type that the plugin doesn't support, it keeps its tile in the same way until Homebridge restarts.
- When Alarm.com pushes a door or window change, the tile shows it at once. Alarm.com's own reading can be up to about a minute behind the push. So during that minute, a reading that still shows the old state doesn't undo the change, and the plugin keeps reading until the two agree. After the minute, Alarm.com's reading wins.
- If the panel reports a state that the plugin doesn't recognize, the tile shows "No Response" and a fault until Alarm.com reports a state that the plugin knows.

**Triggered alarm.** During an alarm, Alarm.com keeps reporting the arming mode, and sets a separate alarm flag. The plugin shows the alarm, with the panel's own arming mode as the target.

**Night arming.** You can choose it if the panel offers it, and also while the panel is night-armed from the keypad. When the panel reports that it's night-armed, the tile always shows it.

**Arming takes a while.** Alarm.com holds an arming request open until the panel responds, which takes about 20 seconds. HomeKit stops waiting after 9, so the plugin answers HomeKit at 8 seconds, keeps the tile on the state you asked for, and logs the real outcome when it arrives.

- If the request fails after that, and the panel didn't act, the tile goes back to the panel's last reading at once. If the panel may have acted, for example because the reply was lost, the tile shows No Response until the next reading, because the last one can be wrong by then.
- After Alarm.com accepts a request, a reading that still shows the old state doesn't count for the first minute and a half, because Alarm.com accepts a request a little before the panel acts.
- If the panel never reaches the state you asked for, the tile goes back to the panel's real state at the first read after about a minute and a half.
- If you make a request while another one is still running, it waits for that one. The plugin only sends the latest request, and its minute and a half counts from then.
- If you ask again for the state that's already being requested, the plugin sends nothing new.
- A request that waits, or that asks for the same state again, answers HomeKit like the first one: as failed if it fails within 8 seconds. If a newer request replaces a waiting one, the waiting one was never sent, so it's reported as failed too.

**Change lines.** The plugin logs each change to a tile once, and says where the change came from:

```text
Zone One: Open (Alarm.com | Delivery: 820ms)
Zone One: Closed (Plugin poll)
Alarm Panel: Armed Stay (HomeKit | 18.4s, accepted)
```

- `Alarm.com`: a push from Alarm.com over the WebSocket accounts for the change, and the change came no more than a minute after the push.
  - A push for a contact sensor can say that the door opened, closed, or opened and closed, so the plugin knows which state the door went to. Only a change to that state is labeled `Alarm.com`. If a door opens and shuts again within a second or two, Alarm.com sends one push for both, so the close is labeled `Alarm.com` too.
  - Any other push only says that the device changed, so the first change after it is labeled `Alarm.com`.
  - When a sensor is bypassed, or the bypass is cleared, it sends a push that changes nothing. So no change is labeled because of it.
  - `Delivery` is the time from Alarm.com's timestamp on the push to its arrival. It's only on the first change line for that push, and it's left out if the time is missing, negative or over a minute.
- `Plugin poll`: a read found the change, and no push accounts for it.
- `HomeKit`: someone armed or disarmed from HomeKit. The time runs from when the plugin sent the request to when Alarm.com accepted it. Accepted doesn't mean confirmed. The reads that follow show what the panel did.

**Devices you add or remove at the panel** are picked up by an hourly check, so you don't need to restart. If a device disappears, the plugin keeps its tile until a later check agrees, normally the next hourly one, because Alarm.com's reply can be incomplete. In the meantime, the tile shows "No Response" once its last reading is too old.

## How the plugin talks to Alarm.com

Alarm.com locks accounts that sign in or poll too often, and while an account is locked, you can't use the Alarm.com app either. That's the reason for everything in this section.

- **Push first, polling behind it.** Alarm.com's event stream says which device changed, and the plugin then reads that device. It also reads every device on the poll interval.
  - If the stream fails repeatedly, the plugin relies on polling and tries the stream again every 15 minutes. If the stream failed because Alarm.com wouldn't issue a stream token, the plugin tries again as soon as a read works.
  - Some of Alarm.com's WebSocket servers sometimes don't answer a new connection. So the plugin waits 3 seconds for an answer, and then tries again after 2 seconds, with the same token. At startup, it waits for these quick tries before it logs `Platform Ready`. If a server does answer, even to refuse, the plugin uses its usual, longer waits between tries.
- **One session, kept alive.** The plugin signs in once and keeps the session alive. It signs in again when Alarm.com drops the session, or when nothing has confirmed the session for `authIntervalMinutes`, but never sooner than 10 minutes after the last successful sign-in. After a failed sign-in, it waits before it tries again. The wait doubles each time, from 3 seconds up to 10 minutes. If Alarm.com rejects the password or the two-factor cookie, the plugin stops signing in until Homebridge restarts.
- **Paced requests.** The plugin sends at most one request a second and 60 a minute.
- **Circuit breaker.** After 5 failures within 5 minutes, the plugin stops sending requests for 30 seconds at a time, until Alarm.com answers again.
- **Request tags.** The log lines about API requests have a short tag and a duration, like `[3f9c1e, 412ms]`. Every retry and failure of one request has the same tag.

[PROTOCOL.md](PROTOCOL.md) describes the requests in detail. [DEVELOPMENT.md](../DEVELOPMENT.md) describes how the code is built.

## PagerDuty

The plugin can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty). It's off until you turn it on, and it needs Node 22.13 or later. On an older Node, the plugin logs one warning and runs without signals.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings, under **Advanced**.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-myalarmcom to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step.

Each of these opens an alert when it starts, and resolves the alert when it's over:

| Signal | Severity | On when |
| --- | --- | --- |
| `alarm-active` | critical | A partition that this plugin shows is in alarm. |
| `smoke-active` | critical | A smoke detector that this plugin shows is tripped. |
| `auth-failed` | error | Sign-in failed in a way that may need a person: Alarm.com rejected the password or the two-factor cookie, the plugin can't read the sign-in page, or Alarm.com answered the sign-in without the cookie that the plugin needs. In the last two cases, the plugin keeps trying, and the signal clears once a sign-in or a read works. |
| `cloud-offline` | error | No device read has worked within 5 minutes of launch, or of the first failed read. |

- **Alarm and smoke** only change after a completed read. An open door, motion, or an arm or disarm doesn't page you. A fire can open both alerts. If you only want one, mute the other in homebridge-pagerduty. A smoke detector that the plugin doesn't show, such as an unmonitored one, doesn't page you.
- **Nothing is cleared without a read.** The plugin doesn't clear alarm or smoke while sign-in has never worked, while Alarm.com hasn't returned a device that it lists, or while the plugin shows no partition or smoke detector. If you restart during an alarm, the page isn't resolved before the plugin has read the panel.
- **`cloud-offline`** stays off while `auth-failed` is on, so you get one page for one cause. A network failure, a session that will sign in again, a 403 or an open circuit breaker doesn't turn on `auth-failed`.
- **At startup**, the plugin logs `homebridge-pagerduty support is enabled (alarm-active, smoke-active, auth-failed, cloud-offline)` once, before it signs in.
- **At shutdown**, the plugin closes the store and clears nothing. The next time it starts, it writes the current state once Alarm.com answers.

The text of each alert is a fixed sentence. It never names a zone, an account or an address.

## Troubleshooting

Search the log for the text at the start of each entry. `N`, `…` and words in angle brackets stand for values that change.

- **`is not starting because its configuration is unusable`.** The errors just above it say what's wrong. Fix each one and restart Homebridge. The rest of the bridge keeps running.
- **`Initial discovery failed: … Retrying in Ns`.** The plugin couldn't read Alarm.com at startup, usually because of a network problem or an Alarm.com outage. It keeps trying on its own.
- **`Initial discovery failed and will not be retried`.** The line says why, and an earlier line usually says what to do. Fix the problem and restart Homebridge.
- **`requires two-factor verification`.** The `twoFactorAuthenticationId` cookie is missing, has expired, is for a different account, or was copied from a sign-in where "remember/trust this device" wasn't ticked. That last one is the usual reason, because Alarm.com sets the cookie either way. Copy a fresh one ([AUTH.md](AUTH.md)) and restart Homebridge.
- **`rejected the configured username or password`.** Correct them and restart Homebridge.
- **`neither accepted nor refused the sign-in`.** Alarm.com answered the sign-in with a page that isn't the sign-in form, which can happen during maintenance. Alarm.com didn't refuse the password. The plugin tries again after 10 minutes, and then waits twice as long each time, up to 6 hours.
- **`Could not find the login form fields`.** Alarm.com sent a sign-in page without the form that the plugin fills in. This can happen during maintenance, so the plugin keeps trying. If it continues, Alarm.com changed its sign-in page: please open an issue.
- **`issued a new two-factor trust token`.** Alarm.com didn't accept the cookie in your settings and sent back a different one. Requests still work for now. Copy a fresh cookie before they stop.
- **`Skipping "<name>"`.** The plugin doesn't support that type of sensor, or Alarm.com reports the sensor as unmonitored (see `includeUnmonitoredSensors`). A device in `ignoredDeviceIds` is left out without a line of its own.
- **`cannot change the arming state`** or **`HomeKit arming is turned off`.** The panel is display-only. Use a login that's allowed to arm and disarm, or turn `allowHomeKitArming` back on.
- **`Did not send the request for "<name>"`.** Someone asked to arm or disarm before the plugin had read Alarm.com for the first time since Homebridge started. Nothing was sent.
- **`cannot reach <state> because`.** The plugin refused to arm and sent nothing, because a contact is open and it won't be bypassed. The line names the contacts and says what to do:

    ```
    Alarm Panel: cannot reach Armed Stay because Zone One is open. Close it, or turn on "Allow arming with open sensors" to have the panel bypass it.
    ```

- **`so the panel is asked to bypass`.** Someone asked to arm with contacts open, and `allowSensorBypass` is on, so the plugin asks the panel to bypass them. The line names each one.

- **`requesting <state>`, then `<state> (HomeKit | Ns, accepted)`.** This is normal. See "Arming takes a while" under [How the tiles behave](#how-the-tiles-behave).
- **`holding <state> until the command already running finishes`** or **`is already being requested`.** You asked for a state while a request was still running. The plugin only sends your latest request, after the running one finishes. If you ask for the state that's already being requested, the plugin doesn't send it twice.
- **`did not reach <state>`.** The panel ended up in a different state from the one you asked for, usually because a zone was open or someone canceled at the keypad. The tile shows the panel's real state.
- **`no confirmation for <state>`.** The plugin can't tell whether the panel acted: the reply was lost or unreadable, a gateway gave up, Alarm.com redirected the request, or Homebridge stopped in the middle of it. Check the Alarm.com app before you try again.
- **`could not reach <state>`.** The request was refused, or never sent. The line says which.
- **`Alarm.com cloud connectivity lost`.** The plugin hasn't read any device for so long that it no longer trusts the last readings, so HomeKit shows the panel and sensors as not responding. The lines before it usually say why. With `debug` on, the full error of each failed read is on a `Poll failed` line. When a read works again, you see `Alarm.com cloud connectivity restored`, and a line that names any device Alarm.com still leaves out.
- **`Alarm.com has not returned <names> for N minutes`.** Alarm.com answered but left those devices out, so HomeKit shows them as not responding. You see `Alarm.com returns every device again` when it includes them.
- **`Alarm.com requests failing (Circuit Breaker CLOSED -> OPEN)`.** Requests failed repeatedly, so the plugin stops sending them for 30 seconds at a time, until Alarm.com answers again. When it does, you see `Alarm.com requests successful (Circuit Breaker HALF_OPEN -> CLOSED)`.
- **`WebSocket closed`**, **`WebSocket error`**, **`WebSocket connection timeout`**, **`WebSocket token expired`** or **`Failed to create WebSocket`.** Push updates stopped. The plugin reconnects on its own (`WebSocket reconnecting in Ns`) and logs `WebSocket authenticated and ready` when they work again. Until then, polling keeps HomeKit up to date. It's normal to see this once in a while.
  - `WebSocket error: no answer from <address> in Ns` as a warning means that one of Alarm.com's servers didn't answer the connection. The plugin tries again within seconds. The same line as an error means that no server answered any of the quick tries, and the plugin goes back to its usual, longer waits.
  - `WebSocket token expired` means that the plugin couldn't refresh the connection before the token ran out, usually because Alarm.com answered slowly or not at all. With `debug` on, the lines before it say why.
- **`WebSocket unavailable after N attempts`.** The WebSocket kept failing, usually during an Alarm.com outage. The plugin relies on polling and tries again every 15 minutes, or as soon as a read works if Alarm.com was refusing requests. In the same outage, later tries are only logged with `debug` on, until you see `WebSocket authenticated and ready`.
- **`keep-alive failed repeatedly`.** Several keep-alives failed, so the plugin dropped the session, and the next request signs in again. The usual reason is a short network problem.
- **`no longer lists N device(s) in HomeKit`.** Devices disappeared from Alarm.com's list. The plugin keeps them until a later check agrees. If you removed them at the panel, they go away on their own.
- **`returned no detail for N device(s)`.** Alarm.com listed devices but didn't describe them. The plugin keeps their tiles, and they show "No Response" if Alarm.com keeps leaving them out.
- **`reported an arming state this plugin does not recognise`.** The panel tile shows "No Response" and a fault until Alarm.com reports a state that the plugin knows. Please open an issue with the state number.
- **`Poll failed`**, **`Rediscovery failed`** or **`Targeted refresh of N device(s) failed`.** A read failed in a way that won't clear on its own. The rest of the line is the error, so search this list for that. If reads keep failing with the same kind of error, the plugin only logs the first one as an error, until a read works.
- **`which this plugin does not recognise as a matched pair`.** A sensor sent a reading that the plugin doesn't fully understand. The line says which value the tile shows. Please open an issue with the numbers in the line.
- **`neither of which this plugin recognises`.** The plugin can't interpret a sensor's reading, so the tile shows "No Response" and a fault until a usable reading arrives. Please open an issue with the numbers in the line.
- **`is now reporting as a <kind> sensor`.** An Alarm.com device ID now belongs to a different type of hardware. Its tile shows "No Response" until you restart Homebridge, which publishes it again as the new type.
- **`after its push event said`.** Alarm.com pushed a door or window change, but a minute later its own reading still said the opposite. The tile now shows Alarm.com's reading. If this keeps happening for one sensor, please open an issue.

## Collecting diagnostics

Set `diagnosticsInterval` to `300`, turn on [`debug`](#configuration-details), restart, and make the problem happen again. Attach the `Health:` lines and the log around them.

Read the log before you share it, and take out passwords, cookies and anything else that's private. The plugin redacts credentials, but not device names and Alarm.com IDs, so a log describes your home's layout and activity. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts.

## Reading a Health line

```
Health: healthy | devices 1p/19s | ws connected | api p50 120ms p95 410ms (req 42, err 0)
```

| Field | Meaning |
| --- | --- |
| `healthy` / `degraded` | The overall state. A degraded line has its reasons in brackets. |
| `devices 1p/19s` | How many partitions and sensors are in HomeKit. |
| `ws` | The WebSocket: `connected`, `connecting`, `disconnected`, `closed`, or `disabled` when `useEventStream` is off. |
| `api p50 / p95` | How long a typical and a slow request took, over recent requests. |
| `req` / `err` | Requests and errors since the previous `Health:` line, or since startup on `Diagnostics start` and `Diagnostics stop`. |

Reasons for `degraded`:

| Reason | Meaning |
| --- | --- |
| `stateStale` | The plugin hasn't read some devices for so long that HomeKit shows them as not responding. |
| `sensorUnreadable` | A sensor sent a reading that the plugin can't interpret, so HomeKit shows it as not responding. |
| `circuitBreakerOpen` | The plugin isn't sending requests right now, because too many of them failed. |
| `webSocketDown` | The WebSocket should be connected but has been down for over a minute. |
| `apiErrorRateHigh` | More than half of the recent requests failed. |

When the health changes between two lines, a `Health degraded:` warning or a `Health recovered:` line comes after the regular one.

The plugin logs `Diagnostics start` once the platform is ready, and `Diagnostics stop` at shutdown. With `debug` on, it also logs the full report on a debug line, with the plugin version, the uptime and the settings in use (never credentials).

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) for details.
