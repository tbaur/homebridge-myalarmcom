# Changelog

## [2.2.16](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.15...v2.2.16) (2026-12-29)


### Documentation

* show the Certified by Homebridge badge ([#197](https://github.com/tbaur/homebridge-myalarmcom/issues/197)) ([1996562](https://github.com/tbaur/homebridge-myalarmcom/commit/1996562d33f278f6c5cef5a86112866fb43a27f5))

## [2.2.15](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.14...v2.2.15) (2026-12-29)


### Bug Fixes

* bump ws from 8.23.3 to 8.23.4 ([#189](https://github.com/tbaur/homebridge-myalarmcom/issues/189)) ([43e4861](https://github.com/tbaur/homebridge-myalarmcom/commit/43e4861e55f7e93e2a88da1f2068b3b4674bd523))
* do not call a command accepted when the reply lists errors ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* ignore an old answer that arrives after a newer one ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* keep accessories whose saved details or device type cannot be read ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* keep the newest arm or disarm in HomeKit, and report failed ones ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* keep trying after a maintenance page at sign-in, less and less often ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* leave the account's system ID out of logged URLs ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* never show Disarmed from before a command that may have worked ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* put the target back at once when an arm or disarm is refused late ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* show the panel's own arming mode during an alarm ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* stop reporting about one in fifty successful arms as timed out ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* stop signing in when Alarm.com refuses the password by redirect ([#193](https://github.com/tbaur/homebridge-myalarmcom/issues/193)) ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))
* wait for a second check before removing a device that Alarm.com stops listing ([d648c6b](https://github.com/tbaur/homebridge-myalarmcom/commit/d648c6b52d6c0197ad0499ae987b5fde38b70c2f))

## [2.2.14](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.13...v2.2.14) (2026-12-29)


### Bug Fixes

* declare HomeKit (HAP) support in the package keywords ([#190](https://github.com/tbaur/homebridge-myalarmcom/issues/190)) ([aeb59fa](https://github.com/tbaur/homebridge-myalarmcom/commit/aeb59fa2a197a54fecc5d37ba659623427bd948c))

## [2.2.13](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.12...v2.2.13) (2026-12-20)


### Bug Fixes

* wait out quick WebSocket retries before startup reports Ready ([356824d](https://github.com/tbaur/homebridge-myalarmcom/commit/356824dd27613b05d06ce9ea4dbe1a53308a1bad))

## [2.2.12](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.11...v2.2.12) (2026-12-20)


### Bug Fixes

* keep lint and test tools away from the published package ([2d167bf](https://github.com/tbaur/homebridge-myalarmcom/commit/2d167bf0a8f410822b25f88b4bb6e51a99713534))

## [2.2.11](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.10...v2.2.11) (2026-12-19)


### Bug Fixes

* bump ws from 8.23.1 to 8.23.3 ([#174](https://github.com/tbaur/homebridge-myalarmcom/issues/174)) ([6abcbc3](https://github.com/tbaur/homebridge-myalarmcom/commit/6abcbc3ff5edf8bd1840b9a01abf245b7a159a0a))

## [2.2.10](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.9...v2.2.10) (2026-12-10)


### Bug Fixes

* sign in again when Alarm.com refuses a session with a 403 ([79a96ec](https://github.com/tbaur/homebridge-myalarmcom/commit/79a96ec3d673ecd6865c7ca6fac525512b9c8908))

## [2.2.9](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.8...v2.2.9) (2026-12-06)


### Bug Fixes

* retry PagerDuty signal writes that fail ([#167](https://github.com/tbaur/homebridge-myalarmcom/issues/167)) ([6d639ba](https://github.com/tbaur/homebridge-myalarmcom/commit/6d639ba09e27fdbc605442c84a9803d02f3b6471))

## [2.2.8](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.7...v2.2.8) (2026-12-06)


### Bug Fixes

* keep a just-opened window open in HomeKit when an arm bypasses it ([c2f38be](https://github.com/tbaur/homebridge-myalarmcom/commit/c2f38beb671780492b04de2cae90ec8539689cd7))
* log a quick open-and-close as pushed, not polled ([ed32e6b](https://github.com/tbaur/homebridge-myalarmcom/commit/ed32e6b155569d71b94ea3c7f5d34394154fe4cf))
* log a WebSocket drop that happens as the token refreshes ([2c6e63f](https://github.com/tbaur/homebridge-myalarmcom/commit/2c6e63fa014f653fa68d1f6b10407d6bc5f76034))

## [2.2.7](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.6...v2.2.7) (2026-12-04)


### Bug Fixes

* count a WebSocket drop from when push came up ([1292ed1](https://github.com/tbaur/homebridge-myalarmcom/commit/1292ed10a23288408cd7a61e466bb928fb2eb85b))
* sign in again when Alarm.com redirects an API read ([897131d](https://github.com/tbaur/homebridge-myalarmcom/commit/897131d03664ee250b4c6ea0e478ea2d657ca937))

## [2.2.6](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.5...v2.2.6) (2026-12-03)


### Bug Fixes

* retry an unanswered WebSocket connection within seconds ([110b883](https://github.com/tbaur/homebridge-myalarmcom/commit/110b8833c407cefeeccef163c94c2094ff03d79f))

## [2.2.5](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.4...v2.2.5) (2026-12-03)


### Bug Fixes

* refresh the WebSocket in time when Alarm.com answers slowly ([bf20b88](https://github.com/tbaur/homebridge-myalarmcom/commit/bf20b88d34d80a834aaa9e3da390650b4e3ad705))

## [2.2.4](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.3...v2.2.4) (2026-12-02)


### Bug Fixes

* log WebSocket outages clearly and resume push updates sooner ([d023e19](https://github.com/tbaur/homebridge-myalarmcom/commit/d023e19e02caf19107181a00fa5da26884a183ac))

## [2.2.3](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.2...v2.2.3) (2026-12-02)


### Bug Fixes

* trust push events over stale reads and let debug log on its own ([#148](https://github.com/tbaur/homebridge-myalarmcom/issues/148)) ([4ad0257](https://github.com/tbaur/homebridge-myalarmcom/commit/4ad0257b73d995ffb1a5fffc51038b4166339c9c))

## [2.2.2](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.1...v2.2.2) (2026-12-02)


### Bug Fixes

* back off failed Alarm.com sign-ins instead of retrying every 3s ([#126](https://github.com/tbaur/homebridge-myalarmcom/issues/126)) ([b894495](https://github.com/tbaur/homebridge-myalarmcom/commit/b894495bd4d708b488fbf9a9068e5161bf558384))
* back off failed stream refreshes and drop an expired socket ([#146](https://github.com/tbaur/homebridge-myalarmcom/issues/146)) ([3cbc5cc](https://github.com/tbaur/homebridge-myalarmcom/commit/3cbc5ccd8f60a8d71cdab85ed86fab82021bcad8))
* clear PagerDuty outage pages only after a real Alarm.com read ([#128](https://github.com/tbaur/homebridge-myalarmcom/issues/128)) ([f7dbff7](https://github.com/tbaur/homebridge-myalarmcom/commit/f7dbff7c4163c50bf5d3c9b3fd399baea4f9e27f))
* keep a new session when an older request reports a 401 ([#127](https://github.com/tbaur/homebridge-myalarmcom/issues/127)) ([3fbdde1](https://github.com/tbaur/homebridge-myalarmcom/commit/3fbdde16d6898f6268f65bd60976448e691f2b32))
* keep accessories when Alarm.com's device list is partial ([#132](https://github.com/tbaur/homebridge-myalarmcom/issues/132)) ([5ac4f71](https://github.com/tbaur/homebridge-myalarmcom/commit/5ac4f7102f30184b6361a97b284e383f3a27441b))
* keep arming requests in order and never flash a Stay target ([#141](https://github.com/tbaur/homebridge-myalarmcom/issues/141)) ([584a1b2](https://github.com/tbaur/homebridge-myalarmcom/commit/584a1b2460eadf9b45d2836aeb57ec4de0d70cd2))
* keep retrying startup when a sign-in failure may be temporary ([#143](https://github.com/tbaur/homebridge-myalarmcom/issues/143)) ([d8e7d79](https://github.com/tbaur/homebridge-myalarmcom/commit/d8e7d7934a6460518760199ef54bd7d4735458fd))
* keep the session through keep-alive refusals and server errors ([#131](https://github.com/tbaur/homebridge-myalarmcom/issues/131)) ([de377fb](https://github.com/tbaur/homebridge-myalarmcom/commit/de377fbb0d4f77d7bbef44756ba5ca81ed1218a6))
* report a lasting failure once, not on every poll ([#139](https://github.com/tbaur/homebridge-myalarmcom/issues/139)) ([de6faa6](https://github.com/tbaur/homebridge-myalarmcom/commit/de6faa667d85d2a115bc87838f0a95f4b06afa87))
* report a lost or unreadable arming reply as unknown ([#133](https://github.com/tbaur/homebridge-myalarmcom/issues/133)) ([9d0c18e](https://github.com/tbaur/homebridge-myalarmcom/commit/9d0c18e9b1d0c41f096a33db8343967c5323de91))
* retry an Alarm.com answer that cannot be read instead of stopping ([#142](https://github.com/tbaur/homebridge-myalarmcom/issues/142)) ([176a6ca](https://github.com/tbaur/homebridge-myalarmcom/commit/176a6cafed2b7a6cc3916879705fff77b3bd8901))
* show a sensor as tripped when its two readings disagree ([#140](https://github.com/tbaur/homebridge-myalarmcom/issues/140)) ([b550f89](https://github.com/tbaur/homebridge-myalarmcom/commit/b550f8995dee30ec55b5269bc5033c456cd7d953))
* show No Response and warn once when Alarm.com goes unread ([#129](https://github.com/tbaur/homebridge-myalarmcom/issues/129)) ([ad92a61](https://github.com/tbaur/homebridge-myalarmcom/commit/ad92a614a98329dcba2ce766ea86510bd461f134))
* show No Response for a sensor reading the plugin cannot interpret ([#135](https://github.com/tbaur/homebridge-myalarmcom/issues/135)) ([5396165](https://github.com/tbaur/homebridge-myalarmcom/commit/53961652ee69924d91061f1f6ba13f62e3ac3a67))
* show No Response for cached tiles until Alarm.com is read ([#122](https://github.com/tbaur/homebridge-myalarmcom/issues/122)) ([af7f802](https://github.com/tbaur/homebridge-myalarmcom/commit/af7f802bf8499170b27a1315eb9090482a14db77))
* sign in again within 10 minutes after Alarm.com drops a session ([#130](https://github.com/tbaur/homebridge-myalarmcom/issues/130)) ([97fe53b](https://github.com/tbaur/homebridge-myalarmcom/commit/97fe53ba6dac4953a4c6cbd5a361045499e937a1))
* stop refusing arms over hidden partitions or bypassed zones ([#138](https://github.com/tbaur/homebridge-myalarmcom/issues/138)) ([6978f14](https://github.com/tbaur/homebridge-myalarmcom/commit/6978f148e92c314aba719a69c12d5530d3bafe6f))
* stop signing in after Alarm.com rejects the password or cookie ([#125](https://github.com/tbaur/homebridge-myalarmcom/issues/125)) ([3301a05](https://github.com/tbaur/homebridge-myalarmcom/commit/3301a050f79b49a32a95f171a300cda3140adba6))
* treat a malformed allowHomeKitArming as off, and warn ([#134](https://github.com/tbaur/homebridge-myalarmcom/issues/134)) ([b595b09](https://github.com/tbaur/homebridge-myalarmcom/commit/b595b09ca7095d057487deeb78f9aa159b582238))
* warn when the password starts or ends with a space ([#144](https://github.com/tbaur/homebridge-myalarmcom/issues/144)) ([9f2455f](https://github.com/tbaur/homebridge-myalarmcom/commit/9f2455ff9332e7103d84e43b304ba041042e1313))
* warn which open contacts an arm asks the panel to bypass ([#137](https://github.com/tbaur/homebridge-myalarmcom/issues/137)) ([3a9581e](https://github.com/tbaur/homebridge-myalarmcom/commit/3a9581ec27adaaa30a686616e5f568d2cbb18f37))


### Performance Improvements

* write the accessory cache once per discovery ([#145](https://github.com/tbaur/homebridge-myalarmcom/issues/145)) ([bbfe1ad](https://github.com/tbaur/homebridge-myalarmcom/commit/bbfe1ad6a83de291295b8b5260b20bbe3e85e864))

## [2.2.1](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.2.0...v2.2.1) (2026-10-25)


### Bug Fixes

* do not clear an alarm page before the panel is read ([320de57](https://github.com/tbaur/homebridge-myalarmcom/commit/320de573961cc90db4c9b2d1873a3d80cdb461b6))

## [2.2.0](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.1.0...v2.2.0) (2026-10-25)


### Features

* page alarm, smoke, sign-in, and outage through PagerDuty ([af14805](https://github.com/tbaur/homebridge-myalarmcom/commit/af14805ad4fdca1030ed47927ae8ad08af96ef7e))

## [2.1.0](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.6...v2.1.0) (2026-09-13)


### Features

* add opt-out for HomeKit panel arming ([#86](https://github.com/tbaur/homebridge-myalarmcom/issues/86)) ([a3def13](https://github.com/tbaur/homebridge-myalarmcom/commit/a3def13545721803f1a1c2c6bb4c89cef4ac87be))

## [2.0.6](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.5...v2.0.6) (2026-09-08)


### Bug Fixes

* send partition commands one at a time ([#82](https://github.com/tbaur/homebridge-myalarmcom/issues/82)) ([cfc49e6](https://github.com/tbaur/homebridge-myalarmcom/commit/cfc49e6ede4d7ddbd81e53cc3925e9d51b1b6c33))

## [2.0.5](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.4...v2.0.5) (2026-09-07)


### Bug Fixes

* correct five defects found auditing the command and discovery paths ([#81](https://github.com/tbaur/homebridge-myalarmcom/issues/81)) ([3c6be02](https://github.com/tbaur/homebridge-myalarmcom/commit/3c6be02b5ba8591ee79b526ed7eb9165be26ea98))
* show a panel night-armed at the keypad instead of a stuck tile ([#78](https://github.com/tbaur/homebridge-myalarmcom/issues/78)) ([622a52c](https://github.com/tbaur/homebridge-myalarmcom/commit/622a52ce8adfd2fd71b2111e44317d4ad5a7abe2))

## [2.0.4](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.3...v2.0.4) (2026-09-07)


### Bug Fixes

* refuse an arm over an open sensor at once instead of after a minute ([#74](https://github.com/tbaur/homebridge-myalarmcom/issues/74)) ([c2a7d22](https://github.com/tbaur/homebridge-myalarmcom/commit/c2a7d2298d900d9eb95ca26a4ca9eec7c464f576))

## [2.0.3](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.2...v2.0.3) (2026-09-07)


### Bug Fixes

* report one clear line per command instead of three confusing ones ([#72](https://github.com/tbaur/homebridge-myalarmcom/issues/72)) ([efe20ab](https://github.com/tbaur/homebridge-myalarmcom/commit/efe20abfe7c222b31d2e7d4c3962aed4808bf7d6))

## [2.0.2](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.1...v2.0.2) (2026-09-07)


### Bug Fixes

* allow 60s for arming commands and log errors raised before sending ([#70](https://github.com/tbaur/homebridge-myalarmcom/issues/70)) ([faf9e07](https://github.com/tbaur/homebridge-myalarmcom/commit/faf9e073269d0e696db0b72ef208419e37bfa612))

## [2.0.1](https://github.com/tbaur/homebridge-myalarmcom/compare/v2.0.0...v2.0.1) (2026-09-07)


### Bug Fixes

* **api:** send command bodies as application/json ([451a34a](https://github.com/tbaur/homebridge-myalarmcom/commit/451a34aeb8152f273d083dcb99e5382bbff2eb32)), closes [#65](https://github.com/tbaur/homebridge-myalarmcom/issues/65)
* **partition:** make arming work when it is slow or needs a bypass ([89374b5](https://github.com/tbaur/homebridge-myalarmcom/commit/89374b56d3cfae3c01fb1f53a73c584c046fe48f)), closes [#66](https://github.com/tbaur/homebridge-myalarmcom/issues/66) [#67](https://github.com/tbaur/homebridge-myalarmcom/issues/67)

## [2.0.0](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.6...v2.0.0) (2026-09-05)


### ⚠ BREAKING CHANGES

* requires Homebridge 2.0 or newer and Node 22, 24 or 26. Homebridge 1.x and Node 20 are no longer supported.

### Bug Fixes

* refuse security-state reads instead of reporting disarmed ([#62](https://github.com/tbaur/homebridge-myalarmcom/issues/62)) ([2f9eb75](https://github.com/tbaur/homebridge-myalarmcom/commit/2f9eb752111fb2338458ad5265b3f4645a17e979))

## [1.0.6](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.5...v1.0.6) (2026-08-13)


### Bug Fixes

* bump ws from 8.21.1 to 8.21.3 ([ab00bb8](https://github.com/tbaur/homebridge-myalarmcom/commit/ab00bb8dbae6cfca2bf4304d038ec888a7b16cb7))

## [1.0.5](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.4...v1.0.5) (2026-08-07)


### Bug Fixes

* quiet redundant Alarm.com outage log noise ([15ea0de](https://github.com/tbaur/homebridge-myalarmcom/commit/15ea0de06a5eac084babe553e8107af5fee7a232))

## [1.0.4](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.3...v1.0.4) (2026-08-05)


### Bug Fixes

* drop component scope prefixes from log lines ([#45](https://github.com/tbaur/homebridge-myalarmcom/issues/45)) ([f8e6d65](https://github.com/tbaur/homebridge-myalarmcom/commit/f8e6d65f2e36a600a569dc9d402392867e07fe9d))

## [1.0.3](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.2...v1.0.3) (2026-08-05)


### Bug Fixes

* validate cookie values with explicit RFC 6265 octet checks ([#43](https://github.com/tbaur/homebridge-myalarmcom/issues/43)) ([0c60aaf](https://github.com/tbaur/homebridge-myalarmcom/commit/0c60aaf673fad329d25875b650cb990f175d2c04))

## [1.0.2](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.1...v1.0.2) (2026-08-05)


### Bug Fixes

* restore diagnostics line format and emit start after Ready ([#40](https://github.com/tbaur/homebridge-myalarmcom/issues/40)) ([c3e8374](https://github.com/tbaur/homebridge-myalarmcom/commit/c3e83745230b29518d2ef203ae28856701adec62))

## [1.0.1](https://github.com/tbaur/homebridge-myalarmcom/compare/v1.0.0...v1.0.1) (2026-08-05)


### Bug Fixes

* make-before-break event stream refresh cutover ([#38](https://github.com/tbaur/homebridge-myalarmcom/issues/38)) ([e677c84](https://github.com/tbaur/homebridge-myalarmcom/commit/e677c846f07180cc7b75f15354681e3fa8971f9a))

## [1.0.0](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.14...v1.0.0) (2026-08-05)


### Features

* graduate to 1.0.0 ([d27539d](https://github.com/tbaur/homebridge-myalarmcom/commit/d27539dcc27d74388299fc88dca9422a64faf54e))

## [0.1.14](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.13...v0.1.14) (2026-08-05)


### Bug Fixes

* correct HomeKit alarm state, cancel stalled polls, and close redaction gaps ([#34](https://github.com/tbaur/homebridge-myalarmcom/issues/34)) ([642d2dd](https://github.com/tbaur/homebridge-myalarmcom/commit/642d2ddced2a7dfada703064bc09204f8b28b71c))

## [0.1.13](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.12...v0.1.13) (2026-08-02)


### Bug Fixes

* idempotent shutdown and discovery test race ([#31](https://github.com/tbaur/homebridge-myalarmcom/issues/31)) ([8be6dc7](https://github.com/tbaur/homebridge-myalarmcom/commit/8be6dc7b649111e4b0c7672d5f6f74c0db2e21ad))

## [0.1.12](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.11...v0.1.12) (2026-08-02)


### Bug Fixes

* demote Alarm.com 403 poll failures to debug ([#29](https://github.com/tbaur/homebridge-myalarmcom/issues/29)) ([f3464df](https://github.com/tbaur/homebridge-myalarmcom/commit/f3464df3dc839c4c30d5258f21249ab4d8379ba9))

## [0.1.11](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.10...v0.1.11) (2026-08-01)


### Bug Fixes

* clarify read-only account arming log message ([#27](https://github.com/tbaur/homebridge-myalarmcom/issues/27)) ([bd35ed5](https://github.com/tbaur/homebridge-myalarmcom/commit/bd35ed52c718918d43b6f8efa2293cf8b41ce38a))

## [0.1.10](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.9...v0.1.10) (2026-08-01)


### Bug Fixes

* allow diagnostics intervals up to 24 hours ([#25](https://github.com/tbaur/homebridge-myalarmcom/issues/25)) ([666f250](https://github.com/tbaur/homebridge-myalarmcom/commit/666f2507d46e97b6dc87a103e46b2e268516df9b))

## [0.1.9](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.8...v0.1.9) (2026-08-01)


### Bug Fixes

* prevent event stream crash and improve config UX ([#23](https://github.com/tbaur/homebridge-myalarmcom/issues/23)) ([20a307e](https://github.com/tbaur/homebridge-myalarmcom/commit/20a307e2935966d8f6f78105d0461ecc8d79e459))

## [0.1.8](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.7...v0.1.8) (2026-07-30)


### Bug Fixes

* demote routine rediscovery inventory log to debug ([#21](https://github.com/tbaur/homebridge-myalarmcom/issues/21)) ([b4954c8](https://github.com/tbaur/homebridge-myalarmcom/commit/b4954c8d79c12e7e90732d9e8f9353e568a85cdf))

## [0.1.7](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.6...v0.1.7) (2026-07-29)


### Bug Fixes

* harden connection, session, and discovery edge cases ([#18](https://github.com/tbaur/homebridge-myalarmcom/issues/18)) ([1ea0a8e](https://github.com/tbaur/homebridge-myalarmcom/commit/1ea0a8edc82282a381d9b544fbce700388cd0f34))

## [0.1.6](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.5...v0.1.6) (2026-07-29)


### Bug Fixes

* refresh event stream before Alarm.com token expiry ([#16](https://github.com/tbaur/homebridge-myalarmcom/issues/16)) ([25544ff](https://github.com/tbaur/homebridge-myalarmcom/commit/25544ff911e876d57278951f2c6d83b921906668))

## [0.1.5](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.4...v0.1.5) (2026-07-29)


### Bug Fixes

* quiet stream refreshes and harden Alarm.com connection races ([#14](https://github.com/tbaur/homebridge-myalarmcom/issues/14)) ([5087798](https://github.com/tbaur/homebridge-myalarmcom/commit/50877980f7e1750294faa172e6a454e3b9b87a47))

## [0.1.4](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.3...v0.1.4) (2026-07-29)


### Bug Fixes

* ignored-device UI and Ready-last startup logs ([#12](https://github.com/tbaur/homebridge-myalarmcom/issues/12)) ([d5016ed](https://github.com/tbaur/homebridge-myalarmcom/commit/d5016ed0ee45d2d99aeb89f90bbcdaf38b29a896))

## [0.1.3](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.2...v0.1.3) (2026-07-29)


### Bug Fixes

* fingerprint secrets with scrypt for log previews ([#10](https://github.com/tbaur/homebridge-myalarmcom/issues/10)) ([ccec1ae](https://github.com/tbaur/homebridge-myalarmcom/commit/ccec1aeea22289a23f5257776c73c791b725ba0b))

## [0.1.2](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.1...v0.1.2) (2026-07-29)


### Bug Fixes

* human-readable logging and state change updates ([#8](https://github.com/tbaur/homebridge-myalarmcom/issues/8)) ([4a9cb9a](https://github.com/tbaur/homebridge-myalarmcom/commit/4a9cb9a09eb98a055ad4eb0603e316754264f680))

## [0.1.1](https://github.com/tbaur/homebridge-myalarmcom/compare/v0.1.0...v0.1.1) (2026-07-29)


### Features

* add opt-in diagnostics health logging ([#3](https://github.com/tbaur/homebridge-myalarmcom/issues/3)) ([d26da30](https://github.com/tbaur/homebridge-myalarmcom/commit/d26da305f39def5591a10524c6124925bdf95996))

## 0.1.0 (2026-07-29)

Initial release.

* Alarm.com security panels as HomeKit security systems, with a true triggered-alarm state and read-only presentation for accounts that cannot arm.
* Contact, motion, and smoke sensors.
* Push event stream over WebSocket, with polling as the safety net.
* Client-side pacing, a circuit breaker, and hard floors on the poll and re-authentication intervals, because Alarm.com locks accounts that misbehave.
