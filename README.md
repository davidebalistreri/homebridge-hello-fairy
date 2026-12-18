# Homebridge Hello Fairy

A local, Linux Bluetooth Low Energy plugin for compatible Hello Fairy string lights.
It exposes a standard Homebridge `Lightbulb`; no cloud account or additional home
automation service is required.

This is an unpublished first implementation, not a universal Hello Fairy driver.
The GATT profile and power commands have been checked on one controller. Preset
brightness uses a device-specific status scale and is disabled by default; changes
to brightness have not yet been visually validated. Color, effects, curtains, and
other firmware variants have not been validated.

## Requirements

- Linux with an operational BlueZ adapter and an accessible system D-Bus socket.
- Homebridge 2.5.1 or newer in the 2.x series, using Node.js 24 or newer.
- One compatible light within BLE range. The plugin currently supports one light
  per Homebridge instance.
- D-Bus permission for the Homebridge process to discover and communicate with the
  selected controller. Raw HCI access, `bluetoothd` in the plugin, and a privileged
  Docker container are not required by the plugin.

Compatibility with a particular adapter, firmware, container image, and HomeKit
request timeout must be verified on that installation. A system D-Bus socket is not
proof that a powered adapter or the required permissions are available.

## Setup

This package has not been published to npm. For a local evaluation, make the source
directory available on the Homebridge host and install it into that installation's
plugin directory using its normal package manager. Do not commit device addresses
or local configuration to a public repository. Restart Homebridge only when the
installation is ready and a restart is appropriate.

Use Homebridge Config UI or configure the platform manually:

```json
{
  "platform": "HelloFairy",
  "enabled": false,
  "id": "fairy-light",
  "address": "00:00:00:00:00:00",
  "brightnessEnabled": false,
  "adapter": "hci0"
}
```

Replace the example address with the address of the intended controller and set
`enabled` to `true` only after verifying the GATT service and write/notify
characteristics. `id` is a stable logical identifier: retain it or the light will
become a new HomeKit accessory. The address is kept only in local runtime
configuration.

The accessory name is not configured: it is the name advertised by the controller
(BlueZ `Name`). When the accessory is first created, the plugin reads the status
once, without control writes, so that it is published with that name; if the
controller cannot be reached, it is published as `Hello Fairy` and renamed when
the device name becomes known. HomeKit may keep the name it saw first: rename the
accessory in the Home app if needed.

Set `brightnessEnabled` only after verifying the device's preset status scale.
For the controller tested so far, preset commands encode percentage × 10, while
status reports percentage directly. Brightness changes in color mode fail without
writing. The platform exposes only `On` until brightness is explicitly enabled.

`adapter` is optional and defaults to `hci0`. `busAddress` is optional: omit it
for the system bus, or provide an explicit `unix:path=...` address for a filtered
BlueZ proxy. The setting applies to this plugin's D-Bus connection and does not
change the Homebridge process environment. Only one transport should own a given
controller at a time; disconnect the phone app before testing.

### Docker

The Bluetooth adapter and BlueZ daemon run on the Linux host. The Homebridge
container needs access to the host's D-Bus socket or to a filtered BlueZ proxy,
with permissions for the actual Homebridge user. Keep the container unprivileged
and grant only the access needed by the deployment. Do not start a second
`bluetoothd` in the container. Verify `bluetooth.service`, adapter presence and
power on the host before changing container mounts.

### Proxmox LXC

An LXC can use the host's BlueZ through a filtered D-Bus proxy mounted into the
container. A second container must not take ownership of an adapter that another
service uses. Configure the proxy and socket permissions for the Homebridge user;
do not broaden a socket used by another service or run Homebridge as root. A
separate proxy should restrict BlueZ methods and GATT paths to the intended device.
Validate authentication and co-existence before relying on the shared adapter.
See [the LXC access guide](docs/proxmox-lxc.md) for the required policy and identity checks.

## Behavior

The plugin starts with unknown state and never turns the light on at startup.
Status requests and commands are bounded, serialized per controller, and verified
using notifications. Failed or unverified commands are reported as errors and are
not blindly repeated. If a write was already sent when a timeout occurred, its
physical outcome may be uncertain; refresh the state before trying again.

Connections are released after a short idle period. Scanning is time-limited and
filtered for the configured address; BlueZ discovery still uses the shared radio.
A low or intermittent signal can prevent operation within HomeKit's response
deadline. Other Bluetooth services must be checked after sharing an adapter.
If a connection attempt times out, its outcome can remain unknown: the plugin
blocks further commands until it can safely check the controller again. A late
connection may need manual investigation if the D-Bus reply never arrives.

An invalid configuration is logged and the plugin stays idle without removing the
cached accessory, so HomeKit automations survive a configuration mistake.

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
