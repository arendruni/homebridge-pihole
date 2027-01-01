# Homebridge Pi-hole [![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

[![npm](https://img.shields.io/npm/v/homebridge-pihole.svg)](https://www.npmjs.com/package/homebridge-pihole)
[![npm](https://img.shields.io/npm/dt/homebridge-pihole.svg)](https://www.npmjs.com/package/homebridge-pihole)
[![Codacy Badge](https://api.codacy.com/project/badge/Grade/8bf5a87dc8a84df6a15deb699d43ee2b)](https://www.codacy.com/manual/arendruni/homebridge-pihole)
[![Build Status](https://github.com/arendruni/homebridge-pihole/workflows/Main/badge.svg?branch=master)](https://github.com/arendruni/homebridge-pihole/actions?query=workflow%3AMain)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Pi-hole](https://github.com/pi-hole/pi-hole) plugin for Homebridge.
This plugin publishes a virtual switch that disables Pi-hole, making it easier to temporarily turn off the ad-blocker. Supports SSL connections and can be configured with a timer to turn Pi-hole back on.

## Requirements

- [Node.js](https://nodejs.org) 22 (>= 22.20), 24 or 26
- [Homebridge](https://github.com/homebridge/homebridge) 1.8.5 or later, including 2.x - _HomeKit support for the impatient_
- [Pi-hole](https://github.com/pi-hole/pi-hole) 6 or later - _A black hole for Internet advertisements_. For Pi-hole 5, use version 0.x of this plugin (branch [`v0`](https://github.com/arendruni/homebridge-pihole/tree/v0)): `npm install -g homebridge-pihole@0`.

## Installation

1. Install this plugin from the Homebridge UI, or with `npm install -g homebridge-pihole`
2. Update your configuration file. See sample-config.json in this repository for a sample.

See the Pi-hole [installation section](https://github.com/pi-hole/pi-hole#one-step-automated-install) for more details.

### Beta versions

Beta versions are published on npm with the `beta` tag. To try one, install it with `npm install -g homebridge-pihole@beta`, or choose it in _Manage Version_ from the plugin menu in the Homebridge UI. Please report any problem in the [issues](https://github.com/arendruni/homebridge-pihole/issues).

## Configuration

There are the following options:

- `name` Required. Accessory name, default is _Pi-hole_.

### Pi-hole Configuration

- `auth` Pi-hole password or app password when using 2FA, see the section on [how to get an app password](#how-to-get-a-pi-hole-app-password). Leave it empty if Pi-hole has no password.
- `baseUrl` Pi-hole base URL, default is `http://localhost`.
- `path` The directory where the Pi-hole dashboard is located. Default is `/api`.
- `rejectUnauthorized` If the HTTPS agent should check the validity of SSL cert, set it to `false` to allow self-signed certs to work. Default is `true`.
- `time` How long Pi-hole will be disabled, in seconds, default is 0 that means permanently disabled.
- `reversed` When set to `true` reverse the status of Pi-hole. When Pi-hole is _off_ the plugin will be set to _on_ and when Pi-hole is _on_ the plugin will be set to _off_. Default is `false`.
- `persistSession` If the session should be persisted to disk. Default is `false`. See [Pi-hole sessions](#pi-hole-sessions).
- `logLevel` Logging level, three different levels: 0: logging disabled, 1: logs only errors, 2: also logs each request to Pi-hole and the blocking status. Default is set to 1. The password and the session are never logged.

### Device Information

- `manufacturer` Custom manufacturer, default is _Raspberry Pi_.
- `model` Custom model, default is _Pi-hole_.
- `serial-number` Should be a 9 digit number in the string format _123-456-789_.

See the [sample-config.json](sample-config.json) file to see an example of how to configure the accessory. In the example the configured accessory will disable Pi-hole for a time interval of two minutes (120 seconds).

## Pi-hole sessions

The plugin logs in to Pi-hole with the password and uses the session it gets for the next requests, logging in again only when Pi-hole rejects the session, for example when it expires. Each accessory has its own session, and each session uses one of the Pi-hole API seats (16 by default).

- By default, the session is deleted from Pi-hole when Homebridge stops, and a new one is created after the restart.
- With `persistSession`, the session is saved in the Homebridge storage folder, in a file readable only by its owner, and used again after a restart. It is kept on Pi-hole when Homebridge stops.

## How to get a Pi-hole app password

1. Login into your Pi-hole Admin Console.
2. Navigate to the _Settings_ page and then to the  _Web interface / API_ tab, and enable the _Expert_ settings.
3. In the _Advanced Settings_ panel, click on the _Configure app password_ button, a popup window will ask for confirmation, go ahead and copy the app password then click on _Enable new app password_.
4. Paste your App password in the homebridge-pihole configuration file.

## Common Errors

### api_seats_exceeded

This error occurs when the maximum number of Pi-hole API sessions is reached. Each accessory uses one session, and other apps using the Pi-hole API use their own. By default, the plugin does not persist sessions: it creates a new one each time Homebridge starts and deletes it when Homebridge stops. If Homebridge is not stopped cleanly, the session is left on Pi-hole until it expires. To fix this, you can:

1. Enable `persistSession` in the configuration.
2. Delete old sessions that are not expired (from Pi-hole `/admin/settings/api` page remove session with userAgent `homebridge-pihole`).
3. Increase the `webserver.api.max_sessions` Pi-hole setting.

### rate_limiting

Pi-hole accepts only a few logins per second. When several accessories log in at the same time, for example when Homebridge starts, the plugin retries the refused logins up to 3 times. If all the attempts are refused, the error is logged and the login is tried again at the next request. With many accessories, enable `persistSession` so they do not log in again after each restart.
