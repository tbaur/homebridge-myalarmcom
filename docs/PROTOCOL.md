# Alarm.com protocol notes

User-facing options and troubleshooting: [README-DETAILED.md](README-DETAILED.md). Cookie capture: [AUTH.md](AUTH.md).

Alarm.com publishes no consumer API and no documentation. Everything below was established empirically against a live account using `scripts/probe.mjs`. This document exists so the next person to touch this code — likely a future version of the current maintainer — does not have to rediscover it.

Findings are marked **verified** when a live account actually produced the behaviour, and **inferred** when they are reasoned from partial evidence. Please preserve that distinction when you add to this document. In a security integration, a confidently wrong note is worse than an acknowledged gap.

## Shape of the thing

There is no REST API. There is a website, and the website talks to a private JSON:API backend. Authentication is an ASP.NET WebForms postback, and the resulting session cookies plus an anti-CSRF header are what authorise subsequent API calls. Anything this plugin does, a browser could do.

## Authentication

**Verified.** The flow is three steps.

First, `GET https://www.alarm.com/login` and scrape four hidden inputs from the HTML: `__VIEWSTATE`, `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION`, and `__PREVIOUSPAGE`. These are the first thing that will break if Alarm.com redesigns the page, which is why the plugin reports precisely which field went missing rather than a generic failure.

Second, `POST https://www.alarm.com/web/Default.aspx` as `application/x-www-form-urlencoded`, echoing those four fields back along with the credentials. The username field is named `ctl00$ContentPlaceHolder1$loginform$txtUserName` and the password field is plain `txtPassword`. Three further fields — `__EVENTTARGET`, `__EVENTARGUMENT`, and `__VIEWSTATEENCRYPTED` — are sent as the **literal four-character string `null`**, not as an empty value and not omitted. This looks like a bug and is not; it is what the endpoint accepts. One more field, `IsFromNewSite=1`, is also posted; the web app sends it and this client matches known-working bytes.

Scrape each hidden field with a pattern bounded to a single tag (`name="X"[^>]*?value="([^"]*)"`). An unbounded `[\s\S]*?` will skip past an input that has no adjacent `value=` and capture some *other* field's value, so a layout change looks like success with the wrong bytes — which defeats the missing-field reporting above.

If the account has two-factor authentication enabled, this POST must carry a `Cookie: twoFactorAuthenticationId=<value>` header. See [the cookie](#the-two-factor-cookie) below.

Third, read the session cookies off the login **response**. Success is a redirect, and `302` is what was observed. A `200` means the form re-rendered, which is how WebForms reports a rejected credential, so the intuitive success check is exactly backwards here. A refusal can also be a redirect to the public login page, with `m=login_fail` in its query, or `LockedOut` when the account is locked. Several other Alarm.com clients rely on that; it has not been observed here. The plugin stops signing in on either one, because a wrong password that is sent again and again locks the account. The plugin reads a `200` that carries the sign-in form as a rejected credential, and `409` as a two-factor challenge. A `200` without the form, such as a maintenance page, says nothing about the password, so the plugin signs in again instead of stopping for good: after ten minutes, then after a wait that doubles up to six hours, because each try sends the password. Any other status that is not a redirect is reported as an HTTP error, not as a rejected password. A redirect without the `afg` cookie is a failed sign-in too, because the API cannot be called without it.

### Only replay the login response's cookies

**Verified, and this is the single most important detail on this page.**

Cookies accumulate at two points: the `GET` of the login page, and the `POST` that authenticates. It is tempting to merge both into one jar. Doing so does not work.

Three strategies were tested head to head against a live account:

| Strategy                                                   | Result                                |
| ---------------------------------------------------------- | ------------------------------------- |
| Cookies from the login POST response only                  | **Works**                             |
| All cookies, including those from the login page GET       | `409 TwoFactorAuthenticationRequired` |
| All cookies, after following the post-login redirect chain | `409 TwoFactorAuthenticationRequired` |

Sending a *superset* of the correct cookies causes Alarm.com to demand two-factor verification again. Something in the pre-login cookie set contradicts the authenticated session. If you are debugging a mysterious `409` while holding what looks like a perfectly good trust cookie, this is almost certainly why.

### The two-factor cookie

**Verified.** Once minted, `twoFactorAuthenticationId` replays from anywhere. It is not bound to a device, a browser, or an IP address, and a probe run confirmed `isCurrentDeviceTrusted: false` for the machine doing the replaying while the replay worked anyway. **The replaying host does not need to be trusted.** A trusted-device list that does not include your Homebridge machine is not the cause of your problem.

**Verified, and the correction to an earlier reading of the above.** Minting is a different matter from replaying. The cookie has to come from a browser session where the *remember/trust this device* option was ticked. Alarm.com sets the cookie either way, so both versions look alike, but only the trusted one carries verification off the machine that made it. Replaying an untrusted one gives `409 TwoFactorAuthenticationRequired` on every route past `identities`, with the two-factor document reporting `isCurrentDeviceTrusted: false`.

Both halves were measured on one account, back to back, with only the trust tick differing. The earlier note here generalised the replay observation into "device trust is not required" without separating the two, which sent people looking at their trusted-device list — the one place the answer was not.

The corollary is a genuine security property of this design: the cookie is a durable, account-wide two-factor bypass sitting in plaintext config. Rotating the account password is what invalidates it.

**Verified.** The account's two-factor state is readable at `/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/{userId}`, which also reports which second factors are enabled.

### Keeping the session alive

**Verified.** `GET https://www.alarm.com/web/KeepAlive.aspx` returns `200` with `{"status": <number>}` and refreshes the session.

**Inferred.** The plugin reads a redirect or a `401` as "the session is gone", and any other non-`200` answer, a `403` included, as saying nothing about the session. The one exception is a `403` right after an API read on the same session was refused with a `403`, described below. Only a `200` has been observed. The body of a `200` is not checked.

**Observed.** An API read has also been answered with a `302`. The plugin reads a redirect on an API request as a possible end of the session, and asks the keep-alive. If the keep-alive finds the session gone, a read signs in again once and is repeated; otherwise the session is kept, because Alarm.com also redirects for reasons that have nothing to do with the session, and signing in is what it polices. A command is not repeated, because a redirect does not show that the command was refused before the panel acted on it. Where the redirect pointed is logged at debug, without its query string.

**Observed.** A session has also been refused with a `403` on every API read for several minutes, until the plugin signed in again, and the first read on the new session succeeded. In that time the keep-alive gave neither a `200` nor a redirect or `401`. That it answered `403` is inferred, because its answer was not logged. So the plugin reads a `403` on an API read as a possible end of the session, and asks the keep-alive, counting a `403` from the keep-alive as the session being gone. If the keep-alive is refused as well, a read signs in again once and is repeated. While the login floor still forbids a sign-in, the session is kept instead, so reads resume at once if the refusal clears on its own. Otherwise the session is kept and the read fails, because Alarm.com also hands out `403`s that clear on their own. A command answered with a `403` is not repeated.

Prefer this to re-authenticating. Signing in is the operation Alarm.com polices for abuse; touching an existing session is not. No public client appears to use this endpoint, and all of them log in from scratch on a timer instead.

## Calling the API

**Verified.** Every authenticated request needs all four of:

- `Cookie:` the login-response cookies
- `ajaxrequestuniquekey:` the value of the `afg` cookie, echoed back as a header
- `Accept: application/vnd.api+json`
- `Referer: https://www.alarm.com/web/system/home`

Omitting the `Referer` is enough to be refused. The API is the web app's own backend and expects requests that look like they came from it.

### Discovery

**Verified.** `GET /web/api/identities` returns the signed-in user. Read `data[0].relationships.selectedSystem.data.id` to get the system ID.

`GET /web/api/systems/systems/{systemId}` returns the system, whose `relationships` enumerate device IDs by category — roughly thirty categories, of which this plugin reads `partitions` and `sensors`.

Device resource IDs are formed as `{unitId}-{deviceNumber}`, for example `1234567-17`. This matters for the event stream, which reports the two halves separately.

### Batch reads

**Verified.** Collections accept repeated `ids[]` query parameters: `/web/api/devices/sensors?ids[]=A&ids[]=B`.

**Verified.** Batches must not exceed **50** IDs. Exceed it and Alarm.com answers `404`, not a useful error — so an oversized batch presents as "that endpoint does not exist".

### Commands

**Verified.** Arming is `POST /web/api/devices/partitions/{id}/{action}` where action is `armStay`, `armAway`, or `disarm`. The body carries `statePollOnly: false` plus optional modifiers.

**Verified, and the one that bit us.** A command body must be labelled `Content-Type: application/json`, *not* the `application/vnd.api+json` the response comes back in. Alarm.com answers in that media type but has no reader for it, and rather than the `415` you would expect, it returns `500` with a bodyless error document:

```json
{ "errors": [{ "status": "500", "code": 500 }] }
```

Measured on a writable panel, same command four times, varying only the label:

| Request `Content-Type`                        | Result |
| --------------------------------------------- | ------ |
| `application/json; charset=UTF-8`              | `200`  |
| `application/json`                             | `200`  |
| `application/vnd.api+json`                     | `500`  |
| `application/vnd.api+json`, JSON:API body      | `500`  |

The fourth row is what rules out the tempting explanation. Wrapping the body as a proper JSON:API document under that label fails identically, so the server is rejecting the label rather than objecting to the body's shape. The charset is decorative; it is sent only because it is the exact string every client known to drive a real panel uses. `Accept` stays `application/vnd.api+json` — that half was always right.

This is issue #65. Reads carry no body and so never set the header, which is why they kept working while every arm and disarm failed. Reproduce with `node scripts/probe-command.mjs --compare`.

A refused command comes back in roughly half the time an accepted one takes (~0.5s against ~1.4s), which is the shape of a request dying in the web framework before it reaches anything that knows what a panel is.

Modifiers are **omitted rather than sent as `false`** when not wanted, and none of them applies to a disarm. An unadvertised modifier is not necessarily fatal, though: `forceBypass: true` was accepted with a `200` by a panel advertising `BYPASS_SENSORS` and not `FORCE_ARM`, and it did bypass an open contact.

Ask `extendedArmingOptions` about the mode you are actually requesting. Support for a modifier is advertised per mode, so a panel can offer bypass for `ArmedAway` and not for `ArmedStay`. Note that night arming is sent as an `armStay` verb but advertised under `ArmedNight`, so the mode you ask about is not always the verb you send.

The capability to look for when bypassing is `BYPASS_SENSORS` (`0`). `FORCE_ARM` (`5`) reads like the obvious one and no panel observed here advertises it, so a client gated on it never sends the flag at all.

**Do not trust `hasOpenBypassableSensors`.** A live panel reported it `false` while holding an open, bypassable contact that the same panel then bypassed when asked. It cannot be used to decide whether a bypass is needed.

### Command timing

**Verified, and not what the folklore says.** The request is held open until the panel acknowledges. The often-quoted "arming takes 20–30 seconds to settle" describes time spent *inside* the POST, not after it.

| Command                               | Duration  |
| ------------------------------------- | --------- |
| `armStay`, real state change          | 17,569 ms |
| `armStay`, real state change          | 17,595 ms |
| `disarm`, real state change           | 19,364 ms |
| `disarm`, real state change           | 25,441 ms |
| `disarm` on an already-disarmed panel | 1,389 ms  |

A command that changes nothing returns in about a second; one that moves the panel takes between seventeen and twenty-six. The response *does* carry the new state when it finally arrives, so a client need not poll to learn the outcome — it only needs to survive the wait.

The spread matters as much as the figures. Two disarms of the same panel, minutes apart and under the same conditions, took 19.4s and 25.4s, so a ceiling picked to clear the fastest observed command will eventually cut off a slower one. Budget well above the worst measurement rather than just past it; this plugin allows 60 seconds for a command and keeps 30 for reads.

Two further consequences for a client. Any deadline shorter than about 30 seconds will fire on a command that is going to succeed, so a timeout must not be reported as a failure. And a panel that refuses to arm, over an open zone for instance, simply never answers, so the request runs to whatever ceiling the client imposes.

## Device state

### Sensors

**Verified.** `state` is a single shared enum across all sensor categories:

| Value | Meaning        |
| ----- | -------------- |
| 0     | Unknown (inferred) |
| 1     | Closed         |
| 2     | Open           |
| 3     | Idle           |
| 4     | Active         |
| 5     | Dry (inferred) |
| 6     | Wet (inferred) |

The semantics are uniform, but the *label* Alarm.com displays is device-specific. State `1` renders as "Closed" on a contact sensor and as **"Not Reset"** on a smoke detector. Both are the resting state. A smoke detector sitting at state 1 is not faulted.

**Verified, and not used by any public client.** Sensors also report `openClosedStatus`, which normalises across every device type: `2` at rest, `3` tripped. Across all nineteen sensors on the test account this held without exception, for contact, motion, and smoke alike. It is the cross-check that lets the plugin resolve a `state` value it has never seen before instead of defaulting to "safe". When the two disagree, the plugin shows the tripped one.

**Verified.** Battery reporting is `batteryLevelNull` and `batteryLevelClassification`. There is no `lowBattery` or `criticalBattery` flag on this payload. Both fields were `null` on every sensor tested, so there may be no battery data available at all on some hardware.

Device types confirmed on live hardware: `1` contact, `2` motion, `5` smoke.

### Partitions

**Verified.** `state` uses a separate enum: `0` unknown, `1` disarmed, `2` armed stay, `3` armed away, `4` armed night. `1` and `2` were both observed live, by arming and disarming the panel and [watching the account](#arming-timing).

Armed away and armed night are still inferred, and both are now observable. The test account can issue arming commands — it has done so — so `3` is a reading nobody has taken yet, and one live away-arm settles it. `4` cannot be commanded on that panel, which omits `ArmedNight` from its `extendedArmingOptions`, but night arming is typically available at the keypad regardless, so arming night by hand and then reading the partition would settle it too.

**Do not read the absence of `ArmedNight` as "this panel has no night mode."** It says the API will not command one. The panel can still be night-armed at the keypad and will report `4` when it is. A client that treats the advertisement as a statement about reachable states — by trimming it from the HomeKit target's `validValues`, for instance — ends up unable to represent a panel sitting right in front of it.

**Verified.** `hasActiveAlarm` is a **separate boolean** from `state`. While an alarm is sounding, `state` continues to report the arming mode. A client that maps only `state` can never display a triggered alarm — it will show a calm armed tile during a break-in. Read both.

**Verified.** `hasPermissionToChangeState` tells you up front whether this account may arm at all, which is far better than discovering it from a failed command. Treat any value other than a literal `true` as "no": these documents are parsed without runtime validation, so a renamed or absent field arrives as `undefined`, and the question being answered is whether to let something disarm a physical alarm.

### Extended arming options

**Verified, and easy to get wrong.** `extendedArmingOptions` is not a set of booleans. It maps an arming mode name to an array of integer modifier codes:

```json
{
  "Disarmed": [],
  "ArmedStay": [1, 0, 4],
  "ArmedAway": [0, 4]
}
```

The codes are `0` bypass sensors, `1` no entry delay, `2` silent arming, `3` night arming, `4` selectively bypass sensors, `5` force arm.

`invalidExtendedArmingOptions` has the same keys but its values are arrays of *combinations* that are rejected, so it is one dimension deeper.

**Verified.** Night arming availability is signalled by the **presence of an `ArmedNight` key**, not by a boolean. The test panel omits the key entirely. Do not confuse this with the neighbouring `supportsNightArmingSchedules`, which concerns scheduling and was `true` on the same panel that will not accept a night-arm command.

The key answers what the API accepts, not what the panel can do. See the [partition state note](#partitions) for why that distinction matters to a client.

## Event stream

**Verified.** `GET /web/api/websockets/token` returns a flat object — not a JSON:API document, unlike every other route here. The token is at `value`, and the endpoint is nested at **`metaData.endpoint`**, not alongside it. Reading `endpoint` from the top level silently yields `undefined`.

Connect to `{metaData.endpoint}?auth={value}`, defaulting to `wss://webskt.alarm.com:8443`.

Check that endpoint before appending the token to it. It is chosen by the server and the token is a live credential, so an unvalidated value lets one field in one response decide where a credential for a security system is sent, and a `ws://` value would send it in clear text. Require `wss:` on an `alarm.com` host and fall back to the default otherwise.

### The token expires in about five minutes

**Inferred from observed behaviour, not documented by Alarm.com.** A connection established with a token stops receiving frames roughly five minutes after the token was issued, and the socket is not always closed when that happens — so a client that waits for a close event can sit on a silently dead connection while HomeKit shows stale state and nothing anywhere reports an error.

The plugin therefore fetches a fresh token and re-establishes the connection every ~3.5 minutes rather than waiting to be disconnected, with *subtractive* jitter so the refresh always lands before the expiry rather than sometimes after it. The cutover is **make-before-break**: the live socket stays up until the new handshake completes, and a hung upgrade abandons only the candidate and retries quietly. Disposing the live socket before the handshake used to turn a routine refresh into a real outage whenever Alarm.com was slow to accept the upgrade. Failed refreshes are retried with growing waits, and once the live socket's token is five minutes old, the socket is treated as dropped, because by then it receives nothing. Both the refresh and this expiry are timed from when the token arrived, which can be a few seconds before the socket opened.

A refresh can also meet a live socket that is closing: Alarm.com has closed it, and its close event has not come yet. `ws` always sends that event: in most cases at once, and otherwise when its 30-second close timer runs out. That event reports the drop and starts the reconnect. So a refresh that starts then, or whose new socket fails then, leaves the closing socket alone and reports nothing itself. Closing it from the refresh removed the event's listener, so the drop was never logged and the next socket was logged as a routine refresh. If the refresh's new socket opens before the close event comes, it takes over as on any refresh, and no drop is reported: push was off only from Alarm.com's close until the new socket opened.

### Do not encode the token

**Verified, and it fails in a way that points at the wrong cause.**

The token must be appended to the query string **raw**. It looks like an opaque 600-character blob, so percent-encoding it is the obvious defensive move, and it is wrong: the value arrives already percent-escaped and contains structural `&` and `=` characters. In other words it is itself a query fragment that expands into several parameters, not a single value.

Encoding it turns those separators into literals and Alarm.com refuses the upgrade with `401`. Confirmed head to head:

| Client                    | Token           | Result       |
| ------------------------- | --------------- | ------------ |
| `ws` package              | raw             | **Connects** |
| `ws` package              | percent-encoded | `401`        |
| Node built-in `WebSocket` | raw             | **Connects** |
| Node built-in `WebSocket` | percent-encoded | Refused      |

The choice of WebSocket client makes no difference; only the encoding does. `scripts/diagnose-stream.mjs` reruns this matrix if the stream ever stops connecting.

A related trap: a failed upgrade surfaces only through the `unexpected-response` event on the `ws` package. Node's built-in client discards the HTTP status entirely, so debug this with `ws` if you want to know *why* you were refused rather than merely that you were.

**Verified.** Frames look like this:

```json
{
  "EventDateUtc": "2026-07-29T02:01:44.783Z",
  "UnitId": 1234567,
  "DeviceId": 2,
  "EventType": 0,
  "EventValue": 0,
  "CorrelatedId": null,
  "QstringForExtraData": "openClosedStatusWord=closed",
  "DeviceType": 1
}
```

Join `UnitId` and `DeviceId` with a hyphen to get the device resource ID.

`EventType` is a large, undocumented enumeration running to several hundred values. These are the ones observed on live hardware:

| `EventType` | Meaning                     | How it was established                                    |
| ----------- | --------------------------- | --------------------------------------------------------- |
| `0`         | Contact closed              | Observed with `openClosedStatusWord=closed`               |
| `8`         | Panel disarmed              | Sent by the partition on a disarm from the mobile app     |
| `9`         | Panel armed, stay           | Sent by the partition on an arm-stay from the mobile app  |
| `13`        | Sensor bypassed             | Fired by two open windows as an arm-stay bypassed them    |
| `15`        | Contact opened *(inferred)* | Inferred from the pairing with `0` and `100`              |
| `35`        | Sensor bypass cleared       | Fired by the same two windows on disarm                   |
| `55`        | A user signed in            | Fires on the plugin's own logins; carries no device state |
| `100`       | Contact opened *and* closed | Opening a door and shutting it produces one `100`         |

**Verified.** `100` is an opened-and-closed event, not an "opened" one.

### `DeviceType` on a frame cannot be trusted

**Verified, and this one bites.** During an arm/disarm capture, *every* frame arrived with `DeviceType: -1`, including frames from contact sensors whose type the API reports as `1`. An earlier verify run had shown `DeviceType: 1` on door frames, so the field is populated sometimes and not others.

Anything deciding what a device is must resolve the type from discovery and ignore the frame's claim. Gating on it is not merely unreliable, it fails silently: the code still runs, finds no match, and quietly skips work it should have done.

**A frame is primarily a hint naming a device.** The plugin re-reads that device's actual state rather than trusting the event to describe it, because getting one of several hundred undocumented codes wrong in a security integration is not an acceptable failure mode, and the cost of the extra read is one paced request.

### Arming timing

**Verified.** On an arm-stay driven from the mobile app, the partition's push event arrived roughly six seconds before polling first saw `state` change, and both `state` and `desiredState` moved together to `2` — no transitional period where the two disagreed was ever observed, across both the arm and the disarm.

`deviceIcon` also changes with the state (`184` disarmed, `185` armed stay). It is cosmetic and the plugin ignores it, but it shows up in attribute diffs.

Two open windows were bypassed as part of the arm. Each emitted a `13` on arming and a `35` on disarm, and neither changed its own `state` or `openClosedStatus` throughout. Bypass is therefore invisible in the sensor attributes the plugin maps, so a bypassed open window continues to report open in HomeKit, which is the truthful answer.

That pair of events is also the only reliable signal that a bypass happened, given `hasOpenBypassableSensors` cannot be trusted (see [Commands](#commands)).

**Not verified.** Sensors also carry an `isBypassed` flag, and whether it changed during that arm was not recorded. The plugin uses it only to skip refusing an arm over a contact the flag marks as bypassed. It never hides a contact from the bypass warning.

### The transient-state problem, and the narrow exception

**Verified.** Hint-and-re-read alone has a real cost, found by testing rather than reasoning.

When a door is opened and closed quickly, Alarm.com sends one `100` frame. The re-read lands roughly one to two seconds later — after the debounce window and request pacing — by which time the door reports `Closed`. The open state would never reach HomeKit, so an automation triggered by that door opening would never fire. This was observed live on two separate doors.

Three contact events are therefore decoded and published immediately, ahead of the confirming read: `0`, `15`, and `100`. This is deliberately the narrowest exception that solves the problem:

- It applies only to devices discovery identified as contact sensors, never to a type claimed by the frame. The same numeric codes are not assumed to mean the same thing elsewhere, so a `100` from a motion sensor is still treated as an opaque hint.
- The re-reads still run. If Alarm.com still disagrees a minute after the event, its reading wins, so a wrong guess cannot persist. That is what makes the exception acceptable at all.
- A frame whose own `openClosedStatusWord` contradicts its type is not decoded.
- Every other event type is unchanged and takes the re-read-only path.

Sustained changes never depended on this: a door left open reports `Open` on the re-read regardless.

### The API lags the event stream

**Verified.** A contact's close arrived as a push frame at once, but the API still read the contact as open one second later and seven seconds later, and read it as closed within about a minute. A second test showed the same pattern. The re-read straight after a frame can therefore report the state from before the event.

So a pushed contact state is not undone by a read that disagrees with it for up to a minute. The plugin reads the contact again about 2, 5, 10, 20, 40 and 60 seconds after the event, and stops as soon as a read agrees. The read sent as the minute ends decides: if it still disagrees, it wins and the plugin logs a warning. If that read never arrives or is slow, the latest read is shown 15 seconds later instead. A later frame for that contact that cannot be decoded ends the wait at once, so the next read decides. Letting the first read win showed a door that had just shut as open until the next poll.

A bypass frame (`13` or `35`) changes no state, so it neither ends the wait nor restarts the reads. They stay timed from the push, so the read sent as the minute ends still decides. Ending the wait let an arm-stay that bypassed a just-opened window show the window as closed until the next poll.

`QstringForExtraData` can contain account detail and is never logged raw.
