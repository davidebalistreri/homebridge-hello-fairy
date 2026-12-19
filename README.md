# Homebridge Hello Fairy

A local, Linux Bluetooth Low Energy plugin for compatible Hello Fairy string lights.
Each light is exposed as a standard Homebridge `Lightbulb`; no cloud account or additional home
automation service is required.

This is an early implementation, not a universal Hello Fairy driver.
The GATT profile and power have been checked on one string-light controller. Other
Hello Fairy products found by discovery may use a different protocol and fail their
status check. Preset brightness uses a device-specific status scale, is disabled by
default, and should be checked on each controller. Color, effects, curtains, and
other firmware variants have not been validated.

## Requirements

- Linux with an operational BlueZ adapter and an accessible system D-Bus socket.
- Homebridge 2.5.1 or newer in the 2.x series, using Node.js 24 or newer.
- One or more compatible lights within BLE range.
- D-Bus permission for the Homebridge process to discover and communicate with the
  selected controller. Raw HCI access, `bluetoothd` in the plugin, and a privileged
  Docker container are not required by the plugin.

Compatibility with a particular adapter, firmware, container image, and HomeKit
request timeout must be verified on that installation. A system D-Bus socket is not
proof that a powered adapter or the required permissions are available.

## Setup

Install the plugin into the Homebridge plugin directory with that installation's
package manager, for example from this repository:

```sh
npm install github:davidebalistreri/homebridge-hello-fairy
```

Restart Homebridge only when the installation is ready and a restart is appropriate.
Use Homebridge Config UI or configure the platform manually:

```json
{
  "platform": "HelloFairy",
  "enabled": true,
  "discovery": "all",
  "devices": [
    { "address": "00:00:00:00:00:00", "enabled": false }
  ]
}
```

### Discovery and device list

With `discovery` set to `all` (the default), the plugin runs one 10-second LE scan
at startup and adds every device whose advertised name starts with `Hello Fairy`.
It recognises lights by name because their GATT service UUID is a generic serial
profile also used by unrelated products. Scanning only observes advertisements; it
never connects to or writes to devices that are not lights. Lights found once are
kept in the Homebridge accessory cache and work after a restart without a new scan.
Set `discoveryIntervalMinutes` to scan again periodically; scanning shares the
Bluetooth radio with other services, so keep the interval long.

`devices` lists lights with explicit settings, by BLE address:

- `name` replaces the name advertised by the light (see below).
- `enabled: false` blocks a light: it is never added and is removed if cached.
- `brightnessEnabled: true` exposes preset brightness for that light.
- With `discovery: "allowlist"` only listed lights are used; other lights found are
  reported once in the log with their address, so they can be added to the list.
- With `discovery: "off"` there is no scanning and only listed lights are used.

`minRssi` optionally ignores newly found lights whose signal is weaker than the given
dBm value, for example a neighbour's lights. Listed lights are never filtered.

Each light becomes a HomeKit accessory identified by its address; the address is kept
only in the local configuration and accessory cache. The 0.1 single-light fields
(`id`, `address`, `brightnessEnabled`) are still accepted and keep their accessory.

### Child bridge (optional)

The plugin works on the main Homebridge bridge, which is the default. Running it
as a child bridge is optional: in Homebridge UI open Plugins -> Hello Fairy ->
Bridge Settings and enable it. A change to this plugin's config then restarts only
the plugin instead of all of Homebridge, but the accessories move to a separate
bridge that must be added in the Home app, so re-check any automations and scenes
that use them.

### Names

By default the accessory name is the name advertised by the controller (BlueZ
`Name`), such as `Hello Fairy-1A2B`. Names given in the Hello Fairy phone app are
stored by the app, not on the controller, so they cannot be read over Bluetooth. To
use such a name, add the light to `devices` with a `name`; it replaces the advertised
name and is used from the first publication, without connecting to the light.

A light added from a scan is published with its scanned name. A listed light without
`name` that was never scanned is read once, without control writes, before it is
published; if it cannot be reached it is published as `Hello Fairy` and renamed when
its name becomes known.

Homebridge updates the accessory name when it changes, but the Home app usually keeps
the name it showed when the accessory was added. Set `name` before the light first
appears in Home, or rename the accessory in the Home app.

### Brightness and Bluetooth access

Set `brightnessEnabled` only after verifying the device's preset status scale.
For the controller tested so far, preset commands encode percentage × 10, while
status reports percentage directly. Brightness changes in color mode fail without
writing. A light exposes only `On` until brightness is explicitly enabled.

`adapter` is optional and defaults to `hci0`. `busAddress` is optional: omit it
for the system bus, or provide an explicit `unix:path=...` address for a filtered
BlueZ proxy. The setting applies to this plugin's D-Bus connections and does not
change the Homebridge process environment. Only one client should own a given
controller at a time; disconnect the phone app before testing.

### Docker

The Bluetooth adapter and BlueZ daemon stay on the Linux host (`bluetoothd` must
be running there). The plugin talks to BlueZ over the host's system D-Bus, so the
container only needs the host's D-Bus socket: no `--privileged`, no device
passthrough and no `network_mode` change.

With the official `homebridge/homebridge` image, mount the host directory
`/run/dbus` at a path outside `/run`, for example in `docker-compose.yml`:

```yaml
volumes:
  - ./volumes/homebridge:/homebridge
  - /run/dbus:/host-dbus
```

and set the socket in the platform config:

```json
"busAddress": "unix:path=/host-dbus/system_bus_socket"
```

Mounting the directory, not the socket file, keeps working if the host's D-Bus
restarts. After changing volumes, recreate the container with
`docker compose up -d --force-recreate`; a plain restart or a host reboot keeps the
old mounts. To check that the socket is visible:

```sh
docker exec homebridge ls -l /host-dbus/system_bus_socket
```

The container runs as root by default, which BlueZ's default D-Bus policy allows.
If it runs as a non-root user, the host's D-Bus policy must allow that UID to talk
to `org.bluez`.

Two mounts to avoid:

- Do not mount the host `/run/dbus` onto `/run/dbus` in the container. The image
  runs its own `dbus-daemon` (for Avahi), which then replaces the host's system bus
  socket: on the host `systemctl` and `bluetoothd` stop working until a reboot, and
  the plugin fails with `org.bluez was not provided`. If this already happened, fix
  the compose file, recreate the container and reboot the host to restore its D-Bus.
- Do not bind the single socket file somewhere under `/run` (for example
  `/run/host-dbus/system_bus_socket`). The image's init (s6-overlay) manages `/run`
  and the container fails to start with `error mounting ... not a directory`.

Do not start a second `bluetoothd` in the container, and verify
`bluetooth.service`, adapter presence and power on the host before changing mounts.

### Proxmox LXC

An LXC can use the host's BlueZ through a filtered D-Bus proxy mounted into the
container. A second container must not take ownership of an adapter that another
service uses. Configure the proxy and socket permissions for the Homebridge user;
do not broaden a socket used by another service or run Homebridge as root. A
separate proxy should restrict BlueZ methods to those the plugin uses and, without
discovery, GATT paths to the intended devices.
Validate authentication and co-existence before relying on the shared adapter.
See [the LXC access guide](docs/proxmox-lxc.md) for the required policy and identity checks.

## Behavior

The plugin never connects to a light at startup and never turns one on. It shows the
last state the light confirmed, which Homebridge keeps across restarts; before any
state is known a light shows off at full brightness, without a fault.
Status requests and commands are bounded, serialized per controller, and verified
using notifications. A cold Bluetooth connection can take several seconds, so
HomeKit shows a change at once and the plugin delivers it to the light in the
background. Quick successive changes are merged: only the latest one is sent next.
A delivery that failed before anything reached the light is retried up to twice;
a command that may already have been applied, or that the light did not confirm,
is never repeated. If a brightness read-back differs from the request, the plugin
retries the status read twice without repeating the command. If it still differs,
the log reports the requested and observed values. If the light cannot be reached,
the plugin logs a warning,
shows the last confirmed state again and marks the accessory as not responding.
If a write was already sent when a timeout occurred, its physical outcome may be
uncertain; check the light before trying again.

HomeKit reads are always answered from the remembered state and never wait for
Bluetooth: the plugin connects to a light to deliver a command, and otherwise only for
a rare check of its real state (see below), because a connection makes the light
flicker for a few seconds. The state is updated after every confirmed command and every
check. The accessory reports a
fault only after a failed delivery, and the next successful one clears it.

`refreshMinutes` (default 60, 0 turns it off, otherwise kept between 15 and 1440) sets
how often each light is read to pick up changes made outside HomeKit, for example with
the phone app or the remote. The first check runs one interval after Homebridge
starts, never at startup, and each one is spread by up to 10% so lights do not connect
together. A check is one short connection per light, closed right after the read, so
the light may pause briefly and the phone app is not blocked. It is skipped while a
command is pending or the link is already open. A failed check is only logged at debug
level (one warning after three in a row); it changes nothing and never marks the
accessory as faulty.

A connection stays open for `keepConnectedSeconds` after the last exchange (60 by
default), so consecutive commands answer in well under a second instead of
reconnecting each time. The light accepts one connection: while the plugin holds it,
the phone app cannot connect. Set 0 to disconnect at once. The scan before a connection is
time-limited and filtered for that light's address; BlueZ discovery still uses the
shared radio.
The connection is made as quickly as the radio allows: the object tree read by the
scan that sees the light is reused, a ServicesResolved signal ends the wait for GATT
services at once, and a Connect that fails within about two seconds with a connection
abort is retried once (never after a control write). Run Homebridge in debug mode (`-D`)
to log the duration of each phase (discovery, connect, services, notifications) to see
where time goes; no addresses or payloads are logged.
A low or intermittent signal can prevent operation within HomeKit's response
deadline. Other Bluetooth services must be checked after sharing an adapter.
BlueZ keeps a link open after the process that opened it exits, for example
across a Homebridge restart. When the link is still open after a short wait, the
plugin reuses it instead of reporting the light busy. Do not let another service
control the same light on the same adapter.

An invalid configuration is logged and the plugin stays idle without removing the
cached accessories, so HomeKit automations survive a configuration mistake. A failed
discovery scan is logged and keeps the lights already known.

### What the log shows

Without debug mode the log shows what happens to a light, one short line each:

```
Light: turn on requested
Light: now on, brightness 100% (delivered in 2.3 s)
Light: brightness 40% requested
Light: now on, brightness 40% (delivered in 1.1 s)
Light: turn off requested
Light: now off (delivered in 0.9 s)
Light: state changed outside HomeKit: off -> on, brightness 15%
```

Every change asked from HomeKit is logged when it arrives; if several are merged, each
is still logged but only the one delivered is confirmed. A retry logs
`command failed (reason), retrying (1 of 2)`, and failures and unreachable lights are
logged as warnings. The periodic check logs at info only when the light differs from
the remembered state (for example it was switched with the remote); an unchanged
state, skipped checks and the check duration (`state check done in N ms`) appear only
in debug mode (`-D`). Nothing is logged per poll.

## Development

```sh
npm ci --omit=peer --ignore-scripts
npm test
npm pack --dry-run
```

The unit tests use synthetic devices and do not prove real Bluetooth, HomeKit, or
Homebridge UI behavior. For a physical validation, verify the profile without
changing the lights, then test power and preset brightness with visual confirmation;
restore the original state afterward. Test each controller and firmware separately.

Protocol facts are documented in the public [Hello Fairy string protocol](https://github.com/nzrutman/hello_fairy_ble/blob/main/PROTOCOL_STRING.md).
This implementation is original and does not vendor the reference integration.

## License

MIT; see [LICENSE](LICENSE).
