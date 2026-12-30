# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Anything earlier | No. Upgrade to the latest release |

Only the latest release gets support. Fixes go into the next release, and older ones don't get them.

## Reporting a Vulnerability

If you find a security vulnerability, please report it like this:

1. **Do NOT open a public issue**
2. Use GitHub's [private vulnerability reporting](https://github.com/tbaur/homebridge-myalarmcom/security/advisories/new). It reaches the maintainer, and nothing becomes public
3. Include:
   - What the vulnerability is
   - How to reproduce it
   - What someone could do with it
   - How you'd fix it, if you have an idea

## The `twoFactorAuthenticationId` Cookie

[docs/AUTH.md](docs/AUTH.md) shows you how to get the cookie. This section explains what it is, and what someone could do with it.

Alarm.com doesn't publish a consumer API, and it has no supported way for other software to sign in. So this plugin signs in the way a browser does. If your account has two-factor authentication on, the plugin also sends a cookie named `twoFactorAuthenticationId`, which you copy out of a browser session. Make sure you understand what that cookie is before you set up the plugin:

- **It's a two-factor bypass token, not a session cookie.** It tells Alarm.com that the second factor is already done. So anyone who signs in with your username, your password and this cookie is never asked for a code.
- **Once it exists, it belongs to your user account, not to a device or browser.** Any program that has it can use it from anywhere. That's the only reason this plugin can sign in at all, and it's also what makes the cookie dangerous.
- **To get one that works here, you have to trust the browser.** Alarm.com sets the cookie every time someone completes two-factor verification. But if you didn't tick *remember/trust this device* at that sign-in, the value only works in the browser that created it. The version that lasts and works anywhere, which is the dangerous one, is the one you get by trusting the browser.
- **It lasts a long time.** It stays valid for an extended period, and the plugin can't see or control when it expires. Your Homebridge machine doesn't have to be a trusted device. A test confirmed that Alarm.com accepts the cookie from a machine that it reports as untrusted. What matters is the browser the cookie came from, not the machine that uses it.
- **It's stored in plain text.** Homebridge keeps it in `config.json` on disk, unencrypted, next to your Alarm.com username and password. Anyone who can read that file, or a backup of it, or a support bundle made from it, has lasting access to your security system.

Treat this cookie like a password, even on its own. Treat Alarm.com's session cookies the same way, because the plugin's requests after sign-in use them without the password. Don't paste any of these cookies into issues, logs, screenshots or chat.

**Revoking it.** Alarm.com has no way to revoke a single token, so you have to end the trust that it came from. Sign out of your Alarm.com sessions, remove trusted devices or browsers if your account settings have that option, and change the account password. Changing the password is the step you can rely on. Any of these also stops the copy in your Homebridge config from working, so expect to get a fresh cookie and update the configuration afterwards.

## Security Measures

This is what the plugin does:

- **It only uses encrypted connections.** All API calls go over TLS to `https://www.alarm.com`, and the event stream connects over `wss://`.
- **It sends your credentials to nobody but Alarm.com.** They only go to Alarm.com's own login endpoint. The plugin reports nothing to any third party.
- **It keeps a session instead of signing in again.** It holds the session open with small keep-alive requests, because signing in is what Alarm.com polices most aggressively.
- **It sends the anti-CSRF header.** The value of the `afg` cookie goes back in the `ajaxrequestuniquekey` header on every API request, as in Alarm.com's own web app.
- **It redacts secrets in the log.** It removes passwords, session cookies, the two-factor cookie, the anti-CSRF value, the event-stream token, and any `Authorization` header (with or without a scheme) from every line. That includes values passed as log parameters, and a secret that has an escaped quote in it.
  - If a line is redacted twice, the second time doesn't damage it.
  - Cookies are redacted by *exception*. If the plugin has never seen a cookie's name, it redacts the cookie. So when Alarm.com invents a new one, it's hidden by default, not leaked by default.
  - If the *name* of a JSON key looks like a credential, the plugin redacts its value. That covers fields that no release has seen yet.
- **It only sends cookies to one origin.** The plugin refuses to send a `Cookie` header anywhere but `https://www.alarm.com`, no matter which letters of the header name are capitals. It also refuses to follow redirects on a request that has one, so no answer from a server can send a live session cookie to another host.
- **It only sends the event-stream token to Alarm.com.** The address of the stream comes from a server response, and the plugin adds the token to it. So it first checks that the address is `wss:` on an `alarm.com` host. If it isn't, the plugin uses the default address, which is known to be good.
- **It checks the configuration at startup.** It keeps numbers within their limits, and it limits how long a text value can be. If it can't use the configuration, it logs that as an error and this platform stays off. It never throws an error out of its constructor, because Homebridge doesn't catch those, and one would stop the whole process and every other plugin with it.
- **It never waits forever.** Every request has a time limit that covers the response *body*, not only its headers, so a body that stops halfway can't block polling. When Homebridge shuts down, the plugin cancels the requests that are still running.
- **It limits how long it waits before a retry.** It respects a `Retry-After` from the server, but only up to a maximum, and it never waits less than its own calculated time. So neither an absurd value nor a wrong clock can stall a poll or remove the wait completely. The limit on its own calculated time applies *after* the random part is added, so that can't go over the same maximum.
- **It doesn't try rejected credentials again.** Once Alarm.com refuses the password or the two-factor cookie, the plugin doesn't sign in again until Homebridge restarts, because repeated login attempts are what get accounts locked. After every *other* failed sign-in it waits before the next one, and the wait doubles with each failure, so an outage can't turn into a stream of logins.
- **It never repeats a command that Alarm.com may have accepted.** When the plugin can't read the answer to a read, it may send the read again, because that usually means the session ended. It doesn't do that with an arming command. This error only comes after a `2xx`, so the panel may already have acted, and a second command could arm it twice.
- **It uses no shell, no dynamic code, and almost no disk.** It never starts a process, and there's no `eval` in it. It reads its own `package.json`, for the version that it reports in the `User-Agent` and in diagnostics. The only file it writes is the homebridge-pagerduty signal store in Homebridge's storage directory, and only when `pagerdutySignals` is on. The store has fixed alert sentences in it, never credentials. The plugin has one runtime dependency (`ws`) and no install lifecycle scripts.
- **Its dependencies are audited.** `npm audit` runs on every push to `main` and on every pull request. It fails if there's an advisory that's moderate or worse in a runtime dependency, or high or worse anywhere in the tree. The build job of the release workflow runs the runtime audit again. OSV-Scanner runs on pull requests, merge queues and pushes to `main`, and once a week. Every GitHub Action is pinned to a full commit SHA.

## Credential Handling

- The plugin reads the Alarm.com username, password and `twoFactorAuthenticationId` cookie from the Homebridge platform config. Homebridge stores that config in plain text on the host, so **securing the host is the main protection** for all three.
- HomeKit can arm and disarm the panel without asking for a PIN. That's how the plugin is meant to work: the tile in the Home app is the keypad. If you don't want that, turn off `allowHomeKitArming` (it's on by default), and the tile only shows the state. Either way, the Alarm.com login also needs its own permission to arm and disarm.
- The plugin keeps session cookies in memory only. It never writes credentials or cookies to disk.
- It never writes credentials or cookies to the log, at any level: not the value, not a part of it, and not a fingerprint. With debug on, it may list the *names* of the cookies after a login, but nothing that gives away what's in a secret.
- **Device names and Alarm.com identifiers do go in the log.** That's on purpose, because without them you can't find a problem in a log. But it means that a log describes your home. A line such as `Zone One Window: Open` is part of a labeled floor plan, and it shows whether someone is moving around in there. Review any log before you share it, and take out passwords, cookies and anything else that's private. Remember that `debug: true` adds a lot more names and identifiers. The plugin leaves the account's system ID out of the request URLs in the log, because no setting needs it.

## What Leaves Your Network

The plugin talks to two addresses. Both belong to Alarm.com, and both use TLS:

| Destination | Purpose |
| --- | --- |
| `https://www.alarm.com` | Sign-in, session keep-alive, finding devices, reading their state, arming commands, event-stream token |
| `wss://webskt.alarm.com:8443` | Push event stream |

Every request to `https://www.alarm.com` says that it comes from `homebridge-myalarmcom/<version>` in its `User-Agent`. That's on purpose: the plugin is honest about what it is, and doesn't pretend to be a browser.

There's nothing else: no telemetry, no analytics, no crash reporting, no third party.

[How the plugin talks to Alarm.com](docs/README-DETAILED.md#how-the-plugin-talks-to-alarmcom) explains how the plugin spaces out its requests, and when the circuit breaker refuses them.

## Account Lockout

This risk is about losing access, not about leaking data, but it's the problem you're most likely to have. Alarm.com disables accounts that sign in or poll too aggressively. If your account is locked, you can't reach your security system from HomeKit or from the Alarm.com app. So the plugin enforces a minimum for both the polling interval and the sign-in interval, whatever the configuration says. Don't run several copies of this plugin on the same account, and don't run this plugin alongside another Alarm.com integration on the same account.

## Development Scripts and Captured Data

- `npm run probe` talks to a live account. To find out what the account can do, it only sends `GET` requests, so nothing in it can arm, disarm, or unlock a device. See [scripts/README.md](scripts/README.md).
- Probe output goes to `probe-output/`, which git ignores. The script scrubs payloads before it writes them. If the scrubber doesn't know a field, it replaces the value, unless that's a boolean, a null or a small whole number. So most of what Alarm.com adds later is redacted by default. The scrubber can still miss something: read any file before you share it or move it into `tests/fixtures/`.
- Every script sends the plugin's log output through the same redaction that the plugin uses, so a script can't print something that the plugin would have hidden. The terminal output still names your devices. The files that a script writes when it ends are scrubbed.
- `npm run verify -- --arm` and `--arm-cycle` command the panel. `probe-command.mjs` and `probe-accessory.mjs` can do that too, and [scripts/README.md](scripts/README.md) says with which options. All of them ask you to type a phrase to confirm first. `--arm-cycle` always tries to disarm before it exits, even after you interrupt it. It keeps its interrupt handler *through* that disarm, so a second Ctrl-C can't kill the process halfway. `npm run verify -- --arm` leaves the panel where it put it, on purpose, and says so.
- When a script prints a fingerprint of a secret, it uses a random salt that's different for each run, as the plugin does. With a fixed salt in a public repository, anyone with a shared `probe-output/` file could check a guessed secret against the fingerprint offline.
- Use the prompts instead of inline `ADC_PASSWORD=…` assignments. An inline assignment ends up in your shell history, and other local users can see it in `ps` output.

## Best Practices for Users

1. Treat the `twoFactorAuthenticationId` cookie as a secret that's just as important as your Alarm.com password
2. Restrict the file permissions on the Homebridge `config.json` and on any backups of it
3. If you only want to see the state of the system in HomeKit, turn off `allowHomeKitArming`. That's the simpler way. A login that has no permission to change the arming state is still a good second layer: the plugin logs a warning and shows the panel as read-only, and doesn't try the command
4. Keep Homebridge and this plugin up to date
5. Run Homebridge with as few system privileges as possible
6. Use Homebridge's secure remote access features, and don't expose Homebridge directly to the internet

## Response Timeline

One person maintains this project, so these are goals and not promises:

- **Acknowledgment**: within a few days
- **Initial assessment**: within about a week
- **Fix**: depends on the severity. Anything critical comes first, and ships as soon as it's ready

If you haven't had an answer after a week, please follow up on the advisory thread.
