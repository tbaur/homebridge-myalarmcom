---
name: Bug Report
about: Something doesn't work the way it should
title: '[Bug] '
labels: bug
assignees: ''
---

## Description
What's going wrong?

## Environment

- **Plugin version**: 
- **Homebridge version**: 
- **Node.js version**: 
- **Operating system**: 

## Steps to Reproduce

1. 
2. 
3. 

## Expected Behavior
What did you expect to see?

## Actual Behavior
What did you see instead?

## Logs

To get the most useful log, set both of these in the plugin config, restart, and make the problem happen again:

```json
{ "debug": true, "diagnosticsInterval": 300 }
```

The debug lines are in the normal log, marked `[debug]`. You don't need Homebridge Debug Mode. Both changes only work after a restart.

Then include the `Health:` lines and the log around them. [docs/README-DETAILED.md](../../docs/README-DETAILED.md#reading-a-health-line) explains how to read a health line.

**Read the log before you paste it, and take out passwords, cookies and anything else that's private.** The plugin redacts credentials and cookies automatically, but not device names and Alarm.com identifiers, so a log describes your home's layout and activity. Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts.

<details>
<summary>Click to expand logs</summary>

```
Paste logs here, after redacting device names and system/device IDs if you would rather not share them
```

</details>

## Additional Context
Anything else that could help.
