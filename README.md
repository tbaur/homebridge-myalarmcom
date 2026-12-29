# homebridge-myalarmcom

[![Tests](https://github.com/tbaur/homebridge-myalarmcom/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-myalarmcom/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-myalarmcom?style=flat-square)](https://www.npmjs.com/package/homebridge-myalarmcom)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-myalarmcom?style=flat-square)](https://www.npmjs.com/package/homebridge-myalarmcom)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-myalarmcom.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Puts your [Alarm.com](https://www.alarm.com) security panel and its contact, motion and smoke sensors in Apple HomeKit through Homebridge.

## What it does

- Shows the panel's arming state, including a real "triggered" state during an alarm, and lets the Home app arm and disarm it. Turn off `allowHomeKitArming` for a display-only tile.
- Shows contact, motion and smoke sensors.
- Gets changes within seconds over Alarm.com's push event stream, and polls as a safety net.
- Never shows a guess as fact. A tile whose state is unknown or too old shows "No Response" and a fault instead of a safe-looking value.
- Treats your Alarm.com account carefully. Alarm.com locks accounts that sign in or poll too often, so the plugin keeps one session alive, paces its requests, and stops signing in if Alarm.com rejects your password or two-factor cookie.
- Can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when the panel is in alarm, a smoke detector trips, sign-in stops, or Alarm.com cannot be reached. Off by default.

## Quick start

1. **Install.** In the Homebridge UI, open Plugins and search for `myalarmcom`. Or run:

   ```bash
   npm install -g homebridge-myalarmcom
   ```

2. **Get your credentials.** You need your Alarm.com username and password and, if two-factor is on (it should be), the `twoFactorAuthenticationId` browser cookie. That is a long cookie value, not a six-digit code. [docs/AUTH.md](docs/AUTH.md) shows how to copy it. Prefer a separate Alarm.com login for this plugin, with only the permissions it needs.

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

Lights, locks, thermostats, garage door openers, cameras and doorbells are not supported. They are left out on purpose, because nobody has tested them on real hardware.

## Configuration

| Option | Default | What it does |
| --- | --- | --- |
| `name` | `MyAlarmCom` | Homebridge's log prefix. The plugin does not read it. |
| `username` | — | **Required.** Your Alarm.com username, usually an email address. |
| `password` | — | **Required.** Your Alarm.com password. |
| `twoFactorAuthenticationId` | — | The browser cookie from [docs/AUTH.md](docs/AUTH.md). Required when two-factor is on. |
| `pollIntervalSeconds` | `60` | How often to read every device. `60` to `86400`. |
| `authIntervalMinutes` | `10` | How long a session may go without a confirming keep-alive before the plugin signs in again. `10` to `1440`. |
| `useEventStream` | `true` | Get changes from Alarm.com's push event stream. Polling continues either way. |
| `allowHomeKitArming` | `true` | Let the Home app arm and disarm. HomeKit has no PIN prompt. |
| `allowSensorBypass` | `false` | Let an arm bypass open sensors instead of being refused. |
| `includeUnmonitoredSensors` | `false` | Also show sensors Alarm.com reports as unmonitored. |
| `ignoredDeviceIds` | `[]` | Alarm.com device IDs to leave out of HomeKit. |
| `diagnosticsInterval` | `0` | Seconds between health lines in the log. `0` is off. |
| `pagerdutySignals` | `false` | Send alarm, smoke, sign-in and outage conditions to homebridge-pagerduty. |
| `debug` | `false` | Verbose logging, marked `[debug]`. Does not need Homebridge Debug Mode. |

What each option means in practice, and how bad values are handled: [configuration details](docs/README-DETAILED.md#configuration-details).

## Not working?

See [troubleshooting](docs/README-DETAILED.md#troubleshooting), which lists the log lines worth searching for and what each one means.

## Security

Homebridge keeps your Alarm.com password and the two-factor cookie in plain text in `config.json`. Anyone who can read that file can sign in as you. Secure the host, and never paste credentials into issues or logs. The plugin keeps secrets out of its log, talks only to Alarm.com over TLS, and sends no telemetry. Details: [SECURITY.md](SECURITY.md).

Alarm.com publishes no consumer API and can change things or lock accounts without notice. Do not try to work around the plugin's pacing.

## Requirements

- Node.js 22, 24 or 26
- Homebridge 2
- An Alarm.com account

## More

- [Detailed documentation](docs/README-DETAILED.md): configuration details, device behavior, PagerDuty, troubleshooting, diagnostics
- [Authentication](docs/AUTH.md): copying the two-factor cookie
- [Protocol notes](docs/PROTOCOL.md): what Alarm.com actually does, as measured
- [Security policy](SECURITY.md)
- [Development](DEVELOPMENT.md), [Contributing](CONTRIBUTING.md), [Development scripts](scripts/README.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Report an issue](https://github.com/tbaur/homebridge-myalarmcom/issues)

## Trademarks

homebridge-myalarmcom is an independent project. It is not affiliated with or endorsed by Alarm.com. Alarm.com is a trademark of Alarm.com Incorporated.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for details.
