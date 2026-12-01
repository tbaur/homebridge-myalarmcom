# homebridge-myalarmcom detailed documentation

Install and a short options table live in the [README](../README.md). This page is the rest: every option, every log line worth searching for, and how to read a `Health:` report.

## Table of Contents

- [Full configuration reference](#full-configuration-reference)
- [How devices appear](#how-devices-appear)
- [How it works](#how-it-works)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Collecting diagnostics](#collecting-diagnostics)
- [Reading a Health line](#reading-a-health-line)
- [Related docs](#related-docs)

## Full configuration reference

```json
{
  "platforms": [
    {
      "platform": "MyAlarmCom",
      "name": "MyAlarmCom",
      "username": "you@example.com",
      "password": "your-alarm-dot-com-password",
      "twoFactorAuthenticationId": "the-cookie-value-you-copied",
      "pollIntervalSeconds": 60,
      "authIntervalMinutes": 10,
      "useEventStream": true,
      "allowHomeKitArming": true,
      "allowSensorBypass": false,
      "includeUnmonitoredSensors": false,
      "ignoredDeviceIds": [],
      "diagnosticsInterval": 0,
      "pagerdutySignals": false,
      "debug": false
    }
  ]
}
```

`name` belongs to Homebridge, which uses it as the log prefix. This plugin never reads it. Everything else is validated at startup.

Invalid configuration never takes the bridge down. A missing credential, a six-digit code pasted where the two-factor cookie belongs, or a whole cookie header pasted in place of one value is reported at error level and this platform stays inert. Every other plugin on the bridge keeps running. Out-of-range intervals are clamped with a warning instead. Leaving a setting out, or setting it to `null`, uses its default. A true/false setting written any other way, such as `"false"` in quotes, falls back to its default with a warning, except `allowHomeKitArming`, which falls back to off.

| Option | Default | Description |
| --- | --- | --- |
| `name` | `MyAlarmCom` | Optional. Read by Homebridge as the log prefix. |
| `username` | — | **Required.** Alarm.com username, usually an email address. |
| `password` | — | **Required.** Alarm.com password. |
| `twoFactorAuthenticationId` | — | Browser cookie from [AUTH.md](AUTH.md). Required when 2FA is enabled. That is a long cookie value, not a six-digit authenticator code. |
| `pollIntervalSeconds` | `60` | Full state refresh interval. Clamped to `60`–`86400` (24h). |
| `authIntervalMinutes` | `10` | How long a session may go without a confirming keep-alive before the plugin signs in again. Also the longest gap between sign-ins when Alarm.com keeps dropping sessions. Clamped to `10`–`1440` (24h). |
| `useEventStream` | `true` | Subscribe to push events. Polling continues regardless. |
| `allowHomeKitArming` | `true` | Let the Home app arm and disarm the panel. HomeKit has no PIN prompt, so anyone who can control this accessory can change the panel. Turn this off to keep the tile as a display of the panel's state. Existing installs keep the current behaviour: the field defaults to on. |
| `allowSensorBypass` | `false` | Let an arming command bypass sensors that are open, rather than failing. The Alarm.com app asks before bypassing and HomeKit gives the plugin no way to ask, so enabling this lets an arm from Siri or the Home app leave an open door unmonitored, reported only in the Homebridge log. Left off, the panel refuses and the tile returns to its previous state after about a minute. |
| `includeUnmonitoredSensors` | `false` | Expose sensors Alarm.com reports as unmonitored. They appear marked inactive in the Home app, because an unsupervised sensor's state cannot be trusted. |
| `ignoredDeviceIds` | `[]` | Device IDs to leave out of HomeKit. Each ID is logged when its accessory is added, and is also the accessory's Serial Number in the Home app. |
| `diagnosticsInterval` | `0` | Seconds between health heartbeats in the log. `0` is off. Otherwise `30`–`86400` (24h). At 30 that is about 2,880 lines/day; prefer `300` or higher. |
| `pagerdutySignals` | `false` | Write this plugin's alert conditions to homebridge-pagerduty. Off until turned on. See [PagerDuty](#pagerduty). Needs Node 22.13 or later. |
| `debug` | `false` | Verbose logging. **Also requires Homebridge Debug Mode** (the `-D` flag, or Settings → Homebridge Debug Mode in the UI). Homebridge discards DEBUG lines otherwise, so this option alone produces no extra output. Credentials are redacted; device names and Alarm.com IDs are not. |

## How devices appear

| Alarm.com device | HomeKit accessory | Notes |
| --- | --- | --- |
| Partition (panel) | Security System | Arm/disarm when `allowHomeKitArming` is on (the default), plus a true triggered-alarm state. Turn that option off for a display-only tile. Night arming is offered as a control only when the panel advertises `ArmedNight`, but is always displayed when the panel reports it, since it can be set at the keypad. |
| Contact sensor | Contact Sensor | Doors, windows, garage door position |
| Motion sensor | Motion Sensor | |
| Smoke detector | Smoke Sensor | |

Lights, locks, thermostats, garage door *openers*, cameras, and doorbells are not supported. They were left out on purpose, not written blind against untested hardware.

If the Alarm.com account cannot change arming state, or `allowHomeKitArming` is off, the plugin exposes the panel as read-only.

After a restart, every tile shows "No Response" and a fault until Alarm.com has been read, and the panel refuses arm and disarm until then. If sign-in fails at startup, the tiles stay that way until the problem is fixed and Homebridge is restarted.

An unrecognised panel state keeps the previous tile and raises a fault rather than showing a safe-looking "disarmed". An unrecognised sensor state is cross-checked against Alarm.com's normalised open/closed reading and the ambiguity is logged.

If a device has not been read for 5 minutes, or twice the poll interval if that is longer, its tile shows "No Response" and a fault until it is read again. The log says so once.

Sensors added or removed at the panel are picked up on the hourly rediscovery pass. You do not need to restart Homebridge for that. One device that leaves is removed at once. If several leave at once, the plugin keeps their tiles and removes them only when a check at least 15 minutes later agrees, because that is more often a partial answer than a panel stripped of devices. Meanwhile they show "No Response" once their last reading is too old.

## How it works

Push events go over WebSocket when `useEventStream` is on. Polling still runs as a safety net.

A session is kept alive instead of logging in on every cycle. Requests are paced at one per second and 60 per minute, with hard floors on the poll and re-auth intervals. Alarm.com locks accounts that misbehave.

A circuit breaker fails fast during a sustained outage rather than retrying into a wall.

Homebridge already tags each line with the plugin name (for example `[myalarmcom]`). API lines also carry a short request tag and a duration, like `[3f9c1e, 412ms]`. Every retry and every failure belonging to the same request shares one tag.

Architecture: [DEVELOPMENT.md](../DEVELOPMENT.md). Wire-level notes: [PROTOCOL.md](PROTOCOL.md). Capturing the two-factor cookie: [AUTH.md](AUTH.md).

## PagerDuty

This plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs attention. It needs Node 22.13 or later. The setting is off until you turn it on.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings, under **Advanced**.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-myalarmcom to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step and what else you can set for each signal.

Each condition below then opens a PagerDuty alert while it is present, and resolves it when it clears. A fire can open both `alarm-active` and `smoke-active`. Mute either one in homebridge-pagerduty if you only want one of them.

| Signal | Severity | Active when |
| --- | --- | --- |
| `alarm-active` | critical | Any partition this plugin publishes has an active alarm |
| `smoke-active` | critical | Any smoke sensor this plugin publishes is tripped |
| `auth-failed` | error | Sign-in has stopped and will not be retried |
| `cloud-offline` | error | No successful device read for 5 minutes |

How the signals behave:

- `alarm-active` follows `hasActiveAlarm` on a partition this plugin publishes. The page waits until that read finishes, so the panel's entry delay is already over. An open door, motion, or an arm or disarm does not page.
- `smoke-active` follows a smoke sensor this plugin publishes. A smoke detector Alarm.com reports as unmonitored is not published unless `includeUnmonitoredSensors` is on, and it does not page while it is unpublished. The page does not name the detector.
- `auth-failed` turns on when Alarm.com rejects the username or password, rejects the two-factor cookie, or serves a sign-in page this plugin cannot read. The first two use the sentence about correcting the username, password, or cookie. The unreadable page uses a sentence that says the plugin has to be updated. A network failure, an expired session that will sign in again, a 403, or an open circuit breaker does not turn this on.
- `cloud-offline` turns on only after 5 minutes with no successful device read, counted from launch and again from the start of a later outage. It stays off while `auth-failed` is on, so one cause sends one page. The event stream falling back to polling does not turn it on, because polling is still a device read. It clears on the next successful read.
- Alarm and smoke are written when the first device read succeeds, including when they are clear, and again when a later read changes them. They are left untouched when sign-in never succeeds, or while Alarm.com has not returned a partition or sensor it lists, so a restart during an alarm does not resolve the page before the panel has been read.
- At startup the plugin logs one line, `homebridge-pagerduty support is enabled (alarm-active, smoke-active, auth-failed, cloud-offline)`, before it signs in. The line is logged once, including when sign-in then fails, and it is not logged when the setting is off.
- Shutdown closes the store and does not clear a signal. The next startup writes the current state once Alarm.com has answered.
- The store needs `node:sqlite`, which Node provides from 22.13. On an older Node the plugin logs one warning and keeps running without signals. Nothing is written until the setting is on.

Summaries are fixed sentences. They do not include a zone name, an account, or an address.

## Troubleshooting

1. **`TwoFactorRequiredError`.** Cookie missing, expired, for a different account, or captured from a browser sign-in where "remember/trust this device" was not ticked. That last one is the common case and the hardest to spot, because Alarm.com sets the cookie either way and an untrusted one looks perfectly correct. Capture a fresh one ([AUTH.md](AUTH.md)), then restart Homebridge. Configuration is read once at startup.
2. **Rejected username or password.** Fix credentials before restarting repeatedly. Alarm.com locks accounts after failed sign-ins. The plugin will not retry a rejected credential on its own.
3. **Login form parse error.** Alarm.com changed its sign-in page. Please open an issue.
4. **Sensor missing.** Check discovery logs: unsupported type, monitoring disabled (unless `includeUnmonitoredSensors`), or listed in `ignoredDeviceIds`.
5. **Panel is read-only / cannot arm.** The Alarm.com account used lacks permission to change arming state, or `allowHomeKitArming` is off. Use a login that can arm/disarm, leave the tile display-only, or turn `allowHomeKitArming` back on.
6. **`Alarm.com has failed N times in a row`.** A sustained outage. Nothing to do but wait. Polling keeps retrying and a matching "reachable again" line follows. Alarm.com is being left alone on purpose in the meantime.
7. **`Circuit breaker CLOSED -> OPEN`.** Repeated failures, so requests are being refused locally for 30 seconds at a time. This protects your account from looking like a scraper, which Alarm.com locks accounts for.
8. **`Continuing with polling only`.** The push event stream gave up after repeated failures. State still updates, just on the poll interval instead of within a second or two. The stream is retried every 15 minutes.
9. **`did not reach <state>`.** An arming request was accepted but the panel never confirmed it, usually an open zone or a keypad abort. The tile falls back to the panel's real state after a minute. For an open zone, `allowSensorBypass` lets the panel arm past it instead, at the cost of arming with that sensor unmonitored.
10. **Arming is refused because a sensor is open.** With `allowSensorBypass` off, an arm is refused straight away and the open contacts are named, rather than being sent to a panel that would never answer:

    ```
    [myalarmcom] Alarm Panel: cannot reach Armed Stay because Zone One is open. Close it, or turn on "Allow arming with open sensors" to have the panel bypass them.
    ```

    Only contact sensors count. An active motion sensor does not stop a panel arming. On an account with more than one partition the check is skipped entirely, because Alarm.com reports sensors per system rather than per partition and there is no way to tell which partition an open door belongs to.

11. **Arming is slow, but not broken.** Alarm.com holds the request open until the panel acknowledges, measured at 17-25 seconds, so the Home app shows the requested state as pending for that long before the panel confirms. That is normal. Each command logs twice, once when it goes out and once when it finishes:

    ```
    [myalarmcom] Alarm Panel: requesting Armed Stay
    [myalarmcom] Alarm Panel: Armed Stay, confirmed by the panel in 17.3s
    ```
12. **`reported an arming state this plugin does not recognise`.** The tile keeps its last known value and shows a fault rather than guessing. Please open an issue with the state number.
13. **`is now reporting as a <kind> sensor`.** An Alarm.com device ID is reporting a different hardware type than the accessory published for it. Its state is left alone rather than written to the wrong characteristic. Restart Homebridge to republish it.
14. **`issued a new two-factor trust token`.** The configured `twoFactorAuthenticationId` was not accepted and Alarm.com handed back a different one. Requests still work for now. Capture a fresh cookie ([AUTH.md](AUTH.md)) before they start failing.
15. **`keep-alive failed repeatedly`.** Three consecutive session touches failed, so the session was discarded and the next request signs in again. Usually a network blip. Persistent occurrences point at an expired cookie.
16. **`Alarm.com has not been read for N minutes`** or **`has not returned "<name>"`.** HomeKit shows those devices as not responding, because their last values are too old to trust. The first form names the last error. A matching `being read again` line follows when they recover.
17. **`no confirmation for <state>`.** The plugin cannot tell whether the panel acted: the reply was lost or unreadable, a gateway gave up, or Homebridge stopped mid-request. Check the Alarm.com app before trying again. `could not reach <state>` means the command was refused or never sent.

## Collecting diagnostics

Set `diagnosticsInterval` to `300`, set `debug` to `true`, **enable Homebridge Debug Mode** (the `-D` flag, or Settings → Homebridge Debug Mode in the UI), restart, and reproduce the problem. Without Debug Mode, Homebridge discards DEBUG lines and `debug: true` produces nothing.

Attach the `Health:` lines and the surrounding log. Every configuration change, including these two, needs a Homebridge restart. The plugin reads its configuration once at startup.

Review the log first. Credentials and cookies are redacted, but device names and Alarm.com identifiers are not, so a log describes your home's layout and activity.

## Reading a Health line

```
Health: healthy | devices 1p/19s | ws connected | api p50 120ms p95 410ms (req 42, err 0)
```

| Field | Meaning |
|---|---|
| `healthy` / `degraded` | Overall rollup. A degraded line names its reasons in brackets. |
| `devices 1p/19s` | Published partitions and sensors. |
| `ws` | Event stream: `connected`, `connecting`, `disconnected`, `closed`, or `disabled` when `useEventStream` is off. |
| `api p50 / p95` | Request latency percentiles over the last 200 requests. |
| `req` / `err` | Request and error counts since the previous heartbeat (`Health:`), or cumulative for the process on `Diagnostics start` / `Diagnostics stop`. |

Degradation reasons:

| Reason | Meaning |
|---|---|
| `circuitBreakerOpen` | Requests are being refused locally after repeated failures. |
| `webSocketDown` | The stream was expected but has been down for over 60 seconds. |
| `apiErrorRateHigh` | More than half of the last 10 or more requests failed. |
| `stateStale` | Alarm.com has not been read for long enough that HomeKit is shown "No Response". |

`Diagnostics start` is emitted after Platform Ready (so device and stream fields are real). `Diagnostics stop` uses the same line shape. With Homebridge Debug Mode and `debug: true`, the structured snapshot (including plugin version, uptime, and a redacted config echo) is also logged at debug.

## Related docs

- [README](../README.md): install and short options table
- [AUTH.md](AUTH.md): capturing the two-factor cookie
- [PROTOCOL.md](PROTOCOL.md): reverse-engineered Alarm.com behaviour
- [DEVELOPMENT.md](../DEVELOPMENT.md)
- [scripts/README.md](../scripts/README.md): probing and verifying against a live account
- [SECURITY.md](../SECURITY.md)
- [CONTRIBUTING.md](../CONTRIBUTING.md)

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) file for details.
