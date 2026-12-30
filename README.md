# homebridge-myalarmcom

[![Tests](https://github.com/tbaur/homebridge-myalarmcom/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-myalarmcom/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-myalarmcom?style=flat-square)](https://www.npmjs.com/package/homebridge-myalarmcom)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-myalarmcom?style=flat-square)](https://www.npmjs.com/package/homebridge-myalarmcom)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-myalarmcom.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Brings your [Alarm.com](https://www.alarm.com) security panel, and its contact, motion and smoke sensors, to Apple HomeKit through Homebridge.

## What it does

- Shows whether the panel is armed, including a real "triggered" state during an alarm, and lets you arm and disarm it from the Home app. If you only want to see the state, turn off `allowHomeKitArming`.
- Shows contact, motion and smoke sensors.
- Gets changes within seconds through Alarm.com's push event stream. It also polls, as a safety net.
- Never shows a guess as fact. If the plugin doesn't know the state of a tile, or the state is too old, the tile shows "No Response" and a fault instead of something that looks safe.
- Is careful with your Alarm.com account. Alarm.com locks accounts that sign in or poll too often, so the plugin keeps one session alive, spaces out its requests, and stops signing in if Alarm.com rejects your password or two-factor cookie.
- Can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when the panel is in alarm, a smoke detector trips, sign-in stops, or the plugin can't reach Alarm.com. This is off until you turn it on.

## Quick start

1. **Install.** In the Homebridge UI, open Plugins and search for `myalarmcom`. Or run:

   ```bash
   npm install -g homebridge-myalarmcom
   ```

2. **Get your credentials.** You need your Alarm.com username and password. If two-factor is on, and it should be, you also need the `twoFactorAuthenticationId` browser cookie. That's a long cookie value, not a six-digit code. [docs/AUTH.md](docs/AUTH.md) shows you how to copy it. It's best to create a separate Alarm.com login for this plugin, with only the permissions it needs.

3. **Configure.** Use the Homebridge UI, or add this to `config.json`:

   ```json
   {
     "platforms": [
       {
         "platform": "MyAlarmCom",
         "name": "MyAlarmCom",
         "username": "you@example.com",
         "password": "your-alarm-dot-com-password",
         "twoFactorAuthenticationId": "the-cookie-value-you-copied"
       }
     ]
   }
   ```

4. **Restart Homebridge.** Your panel and sensors appear in the Home app.

## Supported devices

| Alarm.com device | HomeKit accessory |
| --- | --- |
| Partition (panel) | Security System |
| Contact sensor (doors, windows, garage door position) | Contact Sensor |
| Motion sensor | Motion Sensor |
| Smoke detector | Smoke Sensor |

The plugin doesn't support lights, locks, thermostats, garage door openers, cameras or doorbells. They're left out on purpose, because nobody has tested them on real hardware.

## Configuration

| Option | Default | What it does |
| --- | --- | --- |
| `name` | `MyAlarmCom` | The name in front of the plugin's lines in the Homebridge log. The plugin itself doesn't read it. |
| `username` | | **Required.** Your Alarm.com username, usually an email address. |
| `password` | | **Required.** Your Alarm.com password. |
| `twoFactorAuthenticationId` | | The browser cookie from [docs/AUTH.md](docs/AUTH.md). Required when two-factor is on. |
| `pollIntervalSeconds` | `60` | How often to read every device, from `60` to `86400` seconds. |
| `authIntervalMinutes` | `10` | How long a session may go without a keep-alive that confirms it, before the plugin signs in again. From `10` to `1440` minutes. |
| `useEventStream` | `true` | Get changes from Alarm.com's push event stream. The plugin keeps polling either way. |
| `allowHomeKitArming` | `true` | Let the Home app arm and disarm the panel. HomeKit has no PIN prompt. |
| `allowSensorBypass` | `false` | Let an arm request bypass open sensors instead of being refused. |
| `includeUnmonitoredSensors` | `false` | Also show sensors that Alarm.com reports as unmonitored. |
| `ignoredDeviceIds` | `[]` | The Alarm.com device IDs to leave out of HomeKit. |
| `diagnosticsInterval` | `0` | How many seconds to wait between health lines in the log. `0` turns them off. |
| `pagerdutySignals` | `false` | Tell homebridge-pagerduty about an alarm, smoke, a sign-in problem or an outage. |
| `debug` | `false` | Detailed logging, marked `[debug]`. You don't need Homebridge Debug Mode for it. |

[Configuration details](docs/README-DETAILED.md#configuration-details) explains what each option does in practice, and what happens when a value is wrong.

## Not working?

See [troubleshooting](docs/README-DETAILED.md#troubleshooting). It lists the log lines worth searching for, and what each one means.

## Security

Homebridge keeps your Alarm.com password and the two-factor cookie in plain text in `config.json`. Anyone who can read that file can sign in as you. Secure the host, and never paste credentials into issues or logs. The plugin keeps secrets out of its log, talks only to Alarm.com, always over TLS, and sends no telemetry. [SECURITY.md](SECURITY.md) has the details.

Alarm.com doesn't publish a consumer API, and it can change things or lock accounts without notice. Don't try to get around the plugin's limits on how often it sends requests.

## Requirements

- Node.js 22, 24 or 26
- Homebridge 2
- An Alarm.com account

## More

- [Detailed documentation](docs/README-DETAILED.md): configuration details, how the tiles behave, PagerDuty, troubleshooting, diagnostics
- [Authentication](docs/AUTH.md): how to copy the two-factor cookie
- [Protocol notes](docs/PROTOCOL.md): what Alarm.com really does, as measured
- [Security policy](SECURITY.md)
- [Development](DEVELOPMENT.md), [Contributing](CONTRIBUTING.md), [Development scripts](scripts/README.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Report an issue](https://github.com/tbaur/homebridge-myalarmcom/issues)

## Trademarks

homebridge-myalarmcom is an independent project. It is not affiliated with or endorsed by Alarm.com. Alarm.com is a trademark of Alarm.com Incorporated.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for details.
