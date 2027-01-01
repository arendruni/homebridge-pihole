---
name: Bug report
about: Create a report to help us improve
title: "[BUG]"
labels: bug
assignees: arendruni

---

**Describe the bug**
A clear and concise description of what the bug is.

**To Reproduce**
Steps to reproduce the behavior, for example what you did in the Home app.

**Expected behavior**
A clear and concise description of what you expected to happen.

**Versions**
 - homebridge-pihole: [e.g. 2.0.0-beta.0]
 - Homebridge: [e.g. 2.6.0]
 - Node.js: [e.g. 24.14.0]
 - Pi-hole: [e.g. Core v6.1, FTL v6.2]

**Configuration**
The accessory configuration from `config.json`, **with the `auth` value removed**:

```json

```

**Logs**
The Homebridge log around the error, with `"logLevel": 2` in the accessory configuration. The plugin never logs the password or the session.

```

```

**Additional context**
Add any other context about the problem here, for example how many accessories use the same Pi-hole, and whether `persistSession` is enabled.
