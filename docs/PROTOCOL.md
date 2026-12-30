# Alarm.com protocol notes

[README-DETAILED.md](README-DETAILED.md) explains what the options do and how to fix problems. [AUTH.md](AUTH.md) explains how to copy the cookie.

Alarm.com doesn't publish a consumer API or any documentation. Everything below was found out by testing against a live account with `scripts/probe.mjs`. This page is here so that the next person to touch this code, probably the current maintainer some time from now, doesn't have to find it all out again.

A finding is marked **verified** when a live account really did it, and **inferred** when somebody worked it out from partial evidence. Please keep the two apart when you add to this page. In a security integration, a note that's confidently wrong is worse than a gap that says it's a gap.

## Shape of the thing

There's no REST API. There's a website, and the website talks to a private JSON:API backend. You sign in with an ASP.NET WebForms postback, and the session cookies you get back, together with an anti-CSRF header, are what authorize the API calls after that. Everything this plugin does, a browser could do too.

## Authentication

**Verified.** Signing in takes three steps.

First, `GET https://www.alarm.com/login` and read four hidden inputs from the HTML: `__VIEWSTATE`, `__VIEWSTATEGENERATOR`, `__EVENTVALIDATION`, and `__PREVIOUSPAGE`. If Alarm.com redesigns the page, these are the first thing that will break. That's why the plugin says exactly which field is missing instead of reporting a general failure.

Second, `POST https://www.alarm.com/web/Default.aspx` as `application/x-www-form-urlencoded`, and send those four fields back along with the credentials. The username field is named `ctl00$ContentPlaceHolder1$loginform$txtUserName`, and the password field is just `txtPassword`. Three more fields, `__EVENTTARGET`, `__EVENTARGUMENT`, and `__VIEWSTATEENCRYPTED`, are sent as the **literal four-character string `null`**. Don't send them empty, and don't leave them out. This looks like a bug, but it isn't one: it's what the endpoint accepts. The plugin also posts one more field, `IsFromNewSite=1`, because the web app sends it, and this client copies the bytes that are known to work.

Read each hidden field with a pattern that can't leave a single tag (`name="X"[^>]*?value="([^"]*)"`). An open-ended `[\s\S]*?` skips past an input that has no `value=` next to it and picks up the value of some *other* field. Then a changed page looks like success with the wrong bytes, and the plugin can't report the missing field any more.

If the account has two-factor authentication on, this POST must have a `Cookie: twoFactorAuthenticationId=<value>` header. See [the cookie](#the-two-factor-cookie) below.

Third, read the session cookies from the login **response**, and work out from its status what happened:

- **A redirect is success.** The status seen in tests was `302`. A redirect without the `afg` cookie is a failed sign-in, though, because the API can't be called without it.
- **A `200` with the sign-in form in it is a rejected credential.** WebForms answers a wrong password with a `200` that shows the form again, so the check that seems obvious gives exactly the wrong answer here.
- **A redirect to the public login page can also be a refusal.** It has `m=login_fail` in its query, or `LockedOut` when the account is locked. Several other Alarm.com clients rely on that, but it hasn't been observed here. The plugin stops signing in on either one, because sending a wrong password again and again locks the account.
- **A `409` is a two-factor challenge.**
- **A `200` without the form,** such as a maintenance page, says nothing about the password. So the plugin doesn't stop for good. It signs in again after ten minutes, and then after a wait that doubles, up to six hours, because each try sends the password.
- **Any other status that isn't a redirect** is reported as an HTTP error, not as a rejected password.

### Only replay the login response's cookies

**Verified, and this is the most important detail on this page.**

You collect cookies at two points: from the `GET` of the login page, and from the `POST` that signs you in. It's tempting to put them all in one jar, but that doesn't work.

Three ways were tested against each other on a live account:

| Strategy                                                   | Result                                |
| ---------------------------------------------------------- | ------------------------------------- |
| Cookies from the login POST response only                  | **Works**                             |
| All cookies, including those from the login page GET       | `409 TwoFactorAuthenticationRequired` |
| All cookies, after following the post-login redirect chain | `409 TwoFactorAuthenticationRequired` |

If you send *more* than the right cookies, Alarm.com asks for two-factor verification again. Something in the cookies from before the login contradicts the signed-in session. If you get a `409` that you can't explain, although your trust cookie looks perfectly good, this is almost certainly why.

### The two-factor cookie

**Verified.** Once `twoFactorAuthenticationId` exists, it works from anywhere. It isn't tied to a device, a browser, or an IP address. In a probe run, the machine that sent the cookie was reported as `isCurrentDeviceTrusted: false`, and the cookie worked anyway. **The machine that sends the cookie doesn't need to be trusted.** If your Homebridge machine isn't in your list of trusted devices, that isn't the cause of your problem.

**Verified, and this corrects an earlier reading of the paragraph above.** Creating the cookie is a different matter from using it. The cookie has to come from a browser session where the *remember/trust this device* option was ticked. Alarm.com sets the cookie either way, so both versions look alike, but only the trusted one carries the verification to another machine. If you use an untrusted one, you get `409 TwoFactorAuthenticationRequired` on every route past `identities`, and the two-factor document says `isCurrentDeviceTrusted: false`.

Both of these were measured on one account, one right after the other, and the only difference was whether the box was ticked. The earlier note here only looked at using the cookie, and concluded that "device trust is not required". That sent people to their list of trusted devices, which was the one place where the answer wasn't.

This also says something about how secure the design is: the cookie gets past two-factor authentication for the whole account, it lasts a long time, and it sits in a plain-text config. Changing the account password is what makes it invalid.

**Verified.** You can read the two-factor state of the account at `/web/api/engines/twoFactorAuthentication/twoFactorAuthentications/{userId}`. It also says which second factors are turned on.

### Keeping the session alive

**Verified.** `GET https://www.alarm.com/web/KeepAlive.aspx` returns `200` with `{"status": <number>}` and refreshes the session.

**Inferred.** The plugin takes a redirect or a `401` to mean that the session is gone. Any other answer that isn't a `200`, including a `403`, says nothing about the session. There's one exception, described below: a `403` right after an API read on the same session was refused with a `403`. Only a `200` has been observed. The plugin doesn't check what's in the body of a `200`.

**Observed.** An API read has also been answered with a `302`. The plugin takes a redirect on an API request as a sign that the session may have ended, and asks the keep-alive. If the keep-alive finds that the session is gone, the plugin signs in again once and repeats the read. Otherwise it keeps the session, because Alarm.com also redirects for reasons that have nothing to do with the session, and signing in is what it polices. The plugin doesn't repeat a command, because a redirect doesn't show that the command was refused before the panel acted on it. With debug on, the log says where the redirect pointed, without its query string.

**Observed.** Alarm.com has also refused a session with a `403` on every API read for several minutes, until the plugin signed in again. The first read on the new session worked. During that time, the keep-alive gave neither a `200` nor a redirect or `401`. That it answered `403` is inferred, because its answer wasn't logged.

So the plugin takes a `403` on an API read as a sign that the session may have ended, and asks the keep-alive. In this case, a `403` from the keep-alive counts as the session being gone:

- If the keep-alive is refused too, or finds that the session is gone, the plugin signs in again once and repeats the read.
- If the keep-alive is refused but it's still too soon to sign in again, the plugin keeps the session instead, so that reads work again at once if the refusal clears on its own.
- In all other cases, the plugin keeps the session and the read fails, because Alarm.com also hands out `403`s that clear on their own.

The plugin doesn't repeat a command that was answered with a `403`.

Use the keep-alive instead of signing in again whenever you can. Alarm.com polices sign-ins for abuse, but not a keep-alive on a session that already exists. No public client seems to use this endpoint. All of them sign in from scratch on a timer instead.

## Calling the API

**Verified.** Every authenticated request needs all four of these:

- `Cookie:` the cookies from the login response
- `ajaxrequestuniquekey:` the value of the `afg` cookie, sent back as a header
- `Accept: application/vnd.api+json`
- `Referer: https://www.alarm.com/web/system/home`

Leaving out the `Referer` is enough to be refused. The API is the web app's own backend, and it expects requests that look like they came from the web app.

### Discovery

**Verified.** `GET /web/api/identities` returns the user who's signed in. The system ID is at `data[0].relationships.selectedSystem.data.id`.

`GET /web/api/systems/systems/{systemId}` returns the system. Its `relationships` list the device IDs by category. There are roughly thirty categories, and this plugin reads `partitions` and `sensors`.

A device's resource ID is `{unitId}-{deviceNumber}`, for example `1234567-17`. This matters for the event stream, which sends the two halves separately.

### Batch reads

**Verified.** A collection accepts several `ids[]` query parameters: `/web/api/devices/sensors?ids[]=A&ids[]=B`.

**Verified.** A batch must not have more than **50** IDs. If it does, Alarm.com answers `404` instead of a useful error, so a batch that's too big looks like an endpoint that doesn't exist.

### Commands

**Verified.** To arm or disarm, send `POST /web/api/devices/partitions/{id}/{action}`, where the action is `armStay`, `armAway`, or `disarm`. The body has `statePollOnly: false`, plus optional modifiers.

**Verified, and this one caused a real bug.** The body of a command must be labeled `Content-Type: application/json`, *not* the `application/vnd.api+json` that the response comes back in. Alarm.com answers in that media type but can't read it. You'd expect a `415`, but it returns `500` with an error document that says nothing:

```json
{ "errors": [{ "status": "500", "code": 500 }] }
```

This was measured on a panel that accepts commands, with the same command four times and only the label changed:

| Request `Content-Type`                        | Result |
| --------------------------------------------- | ------ |
| `application/json; charset=UTF-8`              | `200`  |
| `application/json`                             | `200`  |
| `application/vnd.api+json`                     | `500`  |
| `application/vnd.api+json`, JSON:API body      | `500`  |

The fourth row rules out the explanation that seems obvious. If you wrap the body as a proper JSON:API document under that label, it fails in the same way, so the server rejects the label and not the shape of the body. The charset makes no difference. The plugin only sends it because every client that's known to drive a real panel sends exactly that string. `Accept` stays `application/vnd.api+json`, because that half was always right.

This is issue #65. Reads have no body, so they never set the header. That's why they kept working while every arm and disarm failed. To see it for yourself, run `node scripts/probe-command.mjs --compare`.

A refused command comes back in roughly half the time of an accepted one (~0.5s against ~1.4s). That fits a request that fails in the web framework, before it reaches anything that knows what a panel is.

The plugin **leaves out `nightArming` and `forceBypass`** when they aren't wanted, instead of sending them as `false`. On an arm, it always sends `noEntryDelay` and `silentArming` as `false`, because the endpoint expects both. A disarm has no modifiers at all. A modifier that the panel doesn't advertise doesn't always make the command fail, though: a panel that advertises `BYPASS_SENSORS` but not `FORCE_ARM` accepted `forceBypass: true` with a `200`, and it did bypass an open contact.

Check `extendedArmingOptions` for the mode you're actually asking for. A panel advertises its modifiers for each mode, so it can offer bypass for `ArmedAway` and not for `ArmedStay`. Night arming is sent as an `armStay` command but advertised under `ArmedNight`, so the mode you check isn't always the command you send.

For a bypass, the capability to look for is `BYPASS_SENSORS` (`0`). `FORCE_ARM` (`5`) sounds like the right one, but no panel seen here advertises it, so a client that waits for it never sends the flag at all.

**Don't trust `hasOpenBypassableSensors`.** A live panel reported it as `false` while an open contact was there that could be bypassed, and the same panel then bypassed that contact when asked. You can't use this field to decide whether a bypass is needed.

### Command timing

**Verified, and it isn't what people usually say.** Alarm.com holds the request open until the panel responds. You often read that "arming takes 20–30 seconds to settle", but that time is spent *inside* the POST, not after it.

| Command                               | Duration  |
| ------------------------------------- | --------- |
| `armStay`, real state change          | 17,569 ms |
| `armStay`, real state change          | 17,595 ms |
| `disarm`, real state change           | 19,364 ms |
| `disarm`, real state change           | 25,441 ms |
| `disarm` on an already-disarmed panel | 1,389 ms  |

A command that changes nothing returns in about a second. One that changes the panel's state takes between seventeen and twenty-six. When the response finally arrives, it *does* have the new state in it. So a client doesn't have to poll to find out what happened. It only has to last through the wait.

The spread matters as much as the numbers themselves. Two disarms of the same panel, minutes apart and under the same conditions, took 19.4s and 25.4s. If you pick a limit that's just above the fastest command you've seen, it will cut off a slower one at some point. Leave plenty of room above the worst measurement. This plugin allows 60 seconds for a command and keeps 30 for reads.

Two more things follow for a client. A time limit shorter than about 30 seconds will run out on a command that's going to work, so a timeout must not be reported as a failure. And a panel that refuses to arm, over an open zone for example, simply never answers, so the request runs until the client's own limit ends it.

## Device state

### Sensors

**Verified.** `state` uses one list of values for all types of sensor:

| Value | Meaning        |
| ----- | -------------- |
| 0     | Unknown (inferred) |
| 1     | Closed         |
| 2     | Open           |
| 3     | Idle           |
| 4     | Active         |
| 5     | Dry (inferred) |
| 6     | Wet (inferred) |

The meaning is the same for every sensor, but the *label* that Alarm.com shows depends on the device. State `1` is "Closed" on a contact sensor and **"Not Reset"** on a smoke detector. Both are the resting state. A smoke detector at state 1 doesn't have a fault.

**Verified, and no public client uses it.** Sensors also report `openClosedStatus`, which means the same thing on every type of device: `2` is at rest, and `3` is tripped. All nineteen sensors on the test account followed this without exception: contact, motion, and smoke. With this second reading, the plugin can make sense of a `state` value that it has never seen, instead of assuming "safe". When the two disagree, the plugin shows the tripped one.

**Verified.** Battery information is in `batteryLevelNull` and `batteryLevelClassification`. This payload has no `lowBattery` or `criticalBattery` flag. Both fields were `null` on every sensor tested, so some hardware may have no battery data at all.

Device types confirmed on live hardware: `1` contact, `2` motion, `5` smoke.

### Partitions

**Verified.** `state` uses a different list here: `0` unknown, `1` disarmed, `2` armed stay, `3` armed away, `4` armed night. `1` and `2` were both observed live, by arming and disarming the panel and [watching the account](#arming-timing).

Armed away and armed night are still inferred, but both can be checked now. The test account can send arming commands, and has done so. Nobody has taken the reading for `3` yet, and one live away-arm settles it. That panel can't be told to go to `4`, because it leaves `ArmedNight` out of its `extendedArmingOptions`. But you can usually arm night at the keypad anyway, so if you do that by hand and then read the partition, that settles this one too.

**If `ArmedNight` is missing, don't read that as "this panel has no night mode."** It means that the API won't command one. The panel can still be night-armed at the keypad, and it reports `4` when it is. If a client treats what the panel advertises as a list of the states it can be in, for example by removing night from the HomeKit target's `validValues`, it has no way to show a panel that's night-armed right in front of it.

**Verified.** `hasActiveAlarm` is a **separate boolean** from `state`. While an alarm is sounding, `state` keeps reporting the arming mode. A client that only looks at `state` can never show a triggered alarm: during a break-in, it shows a calm armed tile. Read both.

**Verified.** `hasPermissionToChangeState` tells you before you try whether this account may arm at all, which is far better than finding out from a failed command. Treat anything other than a literal `true` as "no". These documents aren't validated when they're parsed, so a field that's been renamed or left out arrives as `undefined`, and the question is whether to let something disarm a physical alarm.

### Extended arming options

**Verified, and easy to get wrong.** `extendedArmingOptions` isn't a set of booleans. Each key is the name of an arming mode, and its value is an array of integer modifier codes:

```json
{
  "Disarmed": [],
  "ArmedStay": [1, 0, 4],
  "ArmedAway": [0, 4]
}
```

The codes are `0` bypass sensors, `1` no entry delay, `2` silent arming, `3` night arming, `4` selectively bypass sensors, `5` force arm.

`invalidExtendedArmingOptions` has the same keys, but its values are arrays of *combinations* that are rejected, so it goes one level deeper.

**Verified.** If there's **an `ArmedNight` key**, night arming is available. There's no boolean for it. The test panel leaves the key out completely. Don't confuse this with `supportsNightArmingSchedules`, which is right next to it. That one is about schedules, and it was `true` on the same panel that won't accept a night-arm command.

The key says what the API accepts, not what the panel can do. The [note on partition states](#partitions) explains why that difference matters to a client.

## Event stream

**Verified.** `GET /web/api/websockets/token` returns a flat object. It isn't a JSON:API document, unlike every other route here. The token is at `value`, and the endpoint is one level down, at **`metaData.endpoint`**, not next to the token. If you read `endpoint` from the top level, you get `undefined` and no error.

Connect to `{metaData.endpoint}?auth={value}`. If there's no endpoint, use `wss://webskt.alarm.com:8443`.

Check that endpoint before you add the token to it. The server chooses the endpoint, and the token is a live credential. Without a check, one field in one response decides where a credential for a security system is sent, and a `ws://` value would send it in clear text. Only accept `wss:` on an `alarm.com` host, and use the default for anything else.

### The token expires in about five minutes

**Inferred from what the stream did, not documented by Alarm.com.** A connection stops receiving frames roughly five minutes after its token was issued, and the socket isn't always closed when that happens. So a client that waits for a close event can stay on a dead connection without noticing, while HomeKit shows old states and nothing reports an error.

So the plugin doesn't wait to be disconnected. It gets a fresh token and connects again every ~3.5 minutes. The random part is *subtracted* from that time, so the refresh always comes before the token expires, and never after.

**The new connection opens before the old one closes.** The live socket stays up until the new handshake is complete. If the new connection hangs, the plugin only gives up on that one and quietly tries again. The plugin used to close the live socket before the handshake, and then a routine refresh became a real outage whenever Alarm.com was slow to accept the upgrade.

Failed refreshes are tried again with growing waits. Once the live socket's token is five minutes old, the plugin treats the socket as dropped, because by then it receives nothing. The refresh and this expiry are both timed from when the token arrived, which can be a few seconds before the socket opened.

A refresh can also find that the live socket is closing: Alarm.com has closed it, but its close event hasn't come yet. `ws` always sends that event, in most cases at once, and otherwise when its 30-second close timer runs out. The event reports the drop and starts the reconnect.

So if a refresh starts at that moment, or its new socket fails at that moment, it leaves the closing socket alone and reports nothing itself. In an earlier version, the refresh closed that socket, which also removed the listener for the event. Then the drop was never logged, and the next socket was logged as a routine refresh. If the refresh's new socket opens before the close event comes, it takes over as in any refresh, and no drop is reported: push was only off from the moment Alarm.com closed the old socket until the new one opened.

### Do not encode the token

**Verified, and the way it fails points at the wrong cause.**

Add the token to the query string **raw**. It looks like one opaque value of 600 characters, so percent-encoding it seems like the safe thing to do, but it's wrong. The value arrives already percent-escaped, and it has `&` and `=` characters in it that mean something. In other words, it's a piece of a query string that stands for several parameters, not a single value.

If you encode it, those separators become ordinary characters, and Alarm.com refuses the upgrade with `401`. All four combinations were tested against each other:

| Client                    | Token           | Result       |
| ------------------------- | --------------- | ------------ |
| `ws` package              | raw             | **Connects** |
| `ws` package              | percent-encoded | `401`        |
| Node built-in `WebSocket` | raw             | **Connects** |
| Node built-in `WebSocket` | percent-encoded | Refused      |

Which WebSocket client you use makes no difference. Only the encoding does. If the stream ever stops connecting, `scripts/diagnose-stream.mjs` runs these four tests again.

There's a related trap. With the `ws` package, a failed upgrade only shows up in the `unexpected-response` event. Node's built-in client throws the HTTP status away completely. So debug this with `ws` if you want to know *why* you were refused, and not only that you were.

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

Join `UnitId` and `DeviceId` with a hyphen to get the resource ID of the device.

`EventType` is a long, undocumented list of several hundred values. These are the ones that were observed on live hardware:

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

**Verified.** `100` means opened and closed, not "opened".

### `DeviceType` on a frame cannot be trusted

**Verified, and this one causes trouble.** While an arm and a disarm were being recorded, *every* frame arrived with `DeviceType: -1`, even frames from contact sensors that the API reports as type `1`. In an earlier verify run, door frames had `DeviceType: 1`, so the field is filled in sometimes and not at other times.

Code that has to know what a device is must take the type from discovery and ignore what the frame says. If you rely on the frame, you don't only get wrong answers, you get no warning either: the code still runs, finds no match, and quietly skips work that it should have done.

**A frame is mainly a hint that names a device.** The plugin reads that device again and doesn't trust the event to describe its state. With several hundred undocumented codes, it would be easy to get one wrong, and that isn't acceptable in a security integration. The extra read costs one paced request.

### Arming timing

**Verified.** On an arm-stay from the mobile app, the partition's push event arrived roughly six seconds before polling first saw `state` change. `state` and `desiredState` both moved to `2` at the same time. No period where the two disagreed was ever observed, in the arm or in the disarm.

`deviceIcon` changes with the state too (`184` disarmed, `185` armed stay). It only changes the picture, and the plugin ignores it, but you'll see it when you compare attributes.

Two open windows were bypassed as part of the arm. Each one sent a `13` on arming and a `35` on the disarm, and neither changed its own `state` or `openClosedStatus` at any time. So you can't see a bypass in the sensor attributes that the plugin uses, and a bypassed open window is still shown as open in HomeKit, which is the truth.

Those two events are also the only reliable sign that a bypass happened, because `hasOpenBypassableSensors` can't be trusted (see [Commands](#commands)).

**Not verified.** Sensors also have an `isBypassed` flag, and nobody recorded whether it changed during that arm. The plugin only uses it to not refuse an arm over a contact that the flag marks as bypassed. It never leaves a contact out of the bypass warning because of it.

### The transient-state problem, and the narrow exception

**Verified.** Treating every frame as a hint and reading the device again has a real cost, which only showed up in testing.

When someone opens and closes a door quickly, Alarm.com sends one `100` frame. The plugin's read comes roughly one to two seconds later, because it groups events for a moment and spaces out its requests. By then, the door reports `Closed`. HomeKit would never see it open, so an automation that starts when that door opens would never run. This was observed live on two separate doors.

So the plugin decodes three contact events and publishes them at once, before the read that confirms them: `0`, `15`, and `100`. This is the narrowest exception that solves the problem, and that's on purpose:

- It only applies to devices that discovery identified as contact sensors, and never to a type that the frame claims. The plugin doesn't assume that the same codes mean the same thing on other devices, so a `100` from a motion sensor is still only a hint.
- The reads still happen. If Alarm.com still disagrees a minute after the event, its reading wins, so a wrong guess can't last. That's what makes the exception acceptable at all.
- If a frame's own `openClosedStatusWord` contradicts its type, the plugin doesn't decode it.
- Nothing changes for any other event type. The plugin only reads the device again.

Changes that last never needed this. If a door is left open, the read says `Open` anyway.

### The API lags the event stream

**Verified.** When a contact closed, the push frame arrived at once, but the API still read the contact as open one second later and seven seconds later. It read it as closed within about a minute. A second test showed the same thing. So the read right after a frame can still report the state from before the event.

That's why, for up to a minute, a read that disagrees doesn't undo a contact state that was pushed:

- The plugin reads the contact again about 2, 5, 10, 20, 40 and 60 seconds after the event, and stops as soon as a read agrees.
- The read that's sent as the minute ends decides. If it still disagrees, it wins, and the plugin logs a warning.
- If that read never arrives or is slow, the plugin shows the latest read 15 seconds later instead.
- If a later frame for that contact can't be decoded, the wait ends at once, and the next read decides.

An earlier version let the first read win, and then a door that had just shut was shown as open until the next poll.

A bypass frame (`13` or `35`) changes no state, so it doesn't end the wait and doesn't start the reads again. They're still timed from the push, so the read that's sent as the minute ends still decides. In an earlier version, a bypass frame did end the wait. Then, if an arm-stay bypassed a window that had just been opened, the window was shown as closed until the next poll.

`QstringForExtraData` can have account details in it, so the plugin never logs it raw.
