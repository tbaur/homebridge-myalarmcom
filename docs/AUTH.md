# Authentication

The [README](../README.md) shows you how to install the plugin, and lists its options. [README-DETAILED.md](README-DETAILED.md) explains what the options mean, the log lines and troubleshooting.

Alarm.com doesn't publish a consumer API, so this plugin signs in the way the website does: with your username, your password and, if two-factor is on, a browser cookie named `twoFactorAuthenticationId`.

That cookie is **not** the six-digit code from your authenticator app. It's a long value that Alarm.com sets after you complete two-factor verification, and it tells Alarm.com that this sign-in has already passed 2FA.

## Getting the cookie

1. Sign in to [alarm.com](https://www.alarm.com) in a desktop browser, complete two-factor verification, and **tick the option to remember or trust this device** when you see it.
2. Open the developer tools (F12, or Cmd-Option-I on macOS).
3. Open the cookies panel: **Application → Cookies →** `https://www.alarm.com` in Chrome or Edge, or **Storage → Cookies** in Firefox and Safari.
4. Find the row named `twoFactorAuthenticationId` and copy its **value**.
5. Paste that value into the plugin's Two-Factor Cookie field, or into `ADC_MFA_TOKEN` for the development scripts.

You have to trust the browser in step 1, and that's the step people miss. Alarm.com sets a `twoFactorAuthenticationId` cookie whether or not you tick the box, so the value looks right either way. Only the trusted one lasts. An untrusted one works in the browser that created it and nowhere else. If you use that one in Homebridge, Alarm.com answers `409 TwoFactorAuthenticationRequired`, even though the sign-in itself seems to work.

You don't need to trust your Homebridge machine. Once the cookie exists, it carries the verification with it, and Alarm.com accepts it from a machine that it reports as untrusted. Trust the browser you copy *from*, not the machine you use the cookie *on*.

Copy only the value of that one cookie. Don't copy the whole `Cookie` header, or several cookies joined by semicolons.

The plugin doesn't start if this value is a six-digit authenticator code, has characters that aren't valid in a cookie value, or is far too long to be real. It logs an error that names the field, and the rest of your bridge isn't affected. If the value is shorter than 20 characters, the plugin logs a warning but still tries it. A real cookie is far longer, so a short one is usually a paste that got cut off. The development scripts refuse a six-digit code too.

## Treat it as a password

Anyone who has this cookie and your password can sign in as you, from anywhere, and never sees a two-factor prompt. Homebridge stores the cookie in plain text in `config.json`, right next to your username and password, so anyone who can read that file has everything they need. This plugin doesn't copy the cookie anywhere else and never writes it to disk.

Protect the cookie even if nobody else knows your password. This plugin always sends the password together with it, but that only shows how the plugin signs in. It doesn't show what Alarm.com accepts from somebody else.

The session cookies that Alarm.com sets when you sign in need the same care. After the plugin has signed in, it reads and commands the panel with those cookies, and doesn't send the password or a code again. So somebody who has them may not need either one.

- Don't paste this cookie, or any other Alarm.com cookie, into issues, logs, screenshots or chat.
- It's best to use a separate Alarm.com login for Homebridge, with only the permissions you need.
- If this cookie leaks, change the Alarm.com account password, because that makes the existing two-factor tokens invalid. Then copy a fresh cookie.

## When it expires

When the cookie stops working, the log says that Alarm.com requires two-factor verification and tells you to copy a fresh one. The plugin stops signing in until Homebridge restarts, because repeated attempts against a two-factor challenge get Alarm.com accounts locked.

Repeat the steps above, then **restart Homebridge**. The plugin reads its configuration once, at startup, so a new cookie in `config.json` does nothing until then.

The plugin can't see how long a cookie lasts, because Alarm.com doesn't show an expiry date. In practice, cookies last weeks to months. They stop working earlier if you change the account password or end your Alarm.com sessions.

[SECURITY.md](../SECURITY.md) explains the security risks of this cookie. [PROTOCOL.md](PROTOCOL.md) describes the requests it's used in.
