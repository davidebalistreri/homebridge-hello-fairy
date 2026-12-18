# BlueZ access from a Proxmox LXC

Homebridge can use the host's BlueZ service through a dedicated filtered D-Bus
proxy. This is not a USB passthrough: the Bluetooth adapter remains owned by the
host. Do not start another `bluetoothd` inside the LXC or replace a proxy used by
another service.

This document describes the required checks; it is not an unattended installer.
Test the exact proxy policy, UID mapping, and controller before making a persistent
mount or restarting Homebridge.

## Identity and socket

Find the numeric UID of the Homebridge service inside the LXC and its mapping on
the Proxmox host. Check whether that host UID belongs to another account. On a
privileged LXC, a numeric UID in the container is also that UID on the host;
granting an ACL to it can grant access to an unrelated host account.

The Node D-Bus client uses SASL EXTERNAL with its actual UID. A proxy that accepts
`busctl` is not necessarily compatible with that handshake. Verify the Node client
as the actual non-root Homebridge user. Do not change Homebridge to root to make
the handshake work.

For example, an `xdg-dbus-proxy` running as root can accept `busctl` while
rejecting the Node client's explicit UID. A proxy running as the mapped Homebridge
UID may authenticate successfully, but it shares that host identity with any
existing account using the same UID; a separate socket alone does not isolate
those processes. Evaluate the UID mapping and proxy policy before enabling it.

Create a separate proxy and socket rather than adding an ACL to a proxy shared
with another service. Use a dedicated group and restrictive parent-directory/socket
permissions. Verify that Homebridge can open the socket with that group and that
the same UID without the group cannot. If the required proxy process would share
an identity with another host service, assess that collision explicitly; stop if
its isolation is not acceptable.

Only after those checks, mount the proxy socket directory read-only into the LXC
and configure this plugin's `busAddress` as `unix:path=<mounted-socket>`. The
plugin does not change the system bus address for other Homebridge plugins.

## Minimal proxy policy

`xdg-dbus-proxy --filter --talk=org.bluez` permits calls to all BlueZ objects;
it is not a device-specific policy. A narrower proxy must allow only these calls:

- `org.freedesktop.DBus.ObjectManager.GetManagedObjects` and
  `org.freedesktop.DBus.Introspectable.Introspect` at `/`.
- Introspection, `Adapter1.SetDiscoveryFilter`, `StartDiscovery`, and
  `StopDiscovery` at the selected adapter path.
- Introspection, `Device1.Connect`, and `Device1.Disconnect` at the selected
  controller's Device1 path.
- Introspection and `GattCharacteristic1.StartNotify`, `StopNotify`, and
  `WriteValue` below that device path.
- `PropertiesChanged` broadcasts for that device and its descendants, plus the
  standard D-Bus name-owner and match operations needed by the client library.

Use `xdg-dbus-proxy` `--call` and `--broadcast` path rules, without a broad
`--talk=org.bluez`. `GetManagedObjects` can still reveal metadata for other BlueZ
devices, and discovery uses the shared radio. These filters reduce access; they do
not isolate the physical adapter. Confirm that a call outside the selected paths
is rejected and that existing Bluetooth services remain healthy.

For review, the following is an example of the BlueZ part of a proxy policy. Replace
the placeholder paths locally. The GATT rules cover only descendants of the chosen
device, but include all characteristics on that device; use exact characteristic
paths instead if they are stable. This example has not been validated against every
BlueZ version or proxy deployment and does not set up the socket permissions.

```sh
ADAPTER_PATH=/org/bluez/hci0
DEVICE_PATH="$ADAPTER_PATH/dev_00_00_00_00_00_00"
PROXY_SOCKET=/run/hello-fairy-proxy/bus

xdg-dbus-proxy unix:path=/run/dbus/system_bus_socket "$PROXY_SOCKET" --filter \
  --call='org.freedesktop.DBus=org.freedesktop.DBus.GetNameOwner@/org/freedesktop/DBus' \
  --call='org.freedesktop.DBus=org.freedesktop.DBus.AddMatch@/org/freedesktop/DBus' \
  --call='org.freedesktop.DBus=org.freedesktop.DBus.RemoveMatch@/org/freedesktop/DBus' \
  --broadcast='org.freedesktop.DBus=org.freedesktop.DBus.NameOwnerChanged@/org/freedesktop/DBus' \
  --call='org.bluez=org.freedesktop.DBus.Introspectable.Introspect@/' \
  --call='org.bluez=org.freedesktop.DBus.ObjectManager.GetManagedObjects@/' \
  --call="org.bluez=org.freedesktop.DBus.Introspectable.Introspect@$ADAPTER_PATH" \
  --call="org.bluez=org.bluez.Adapter1.SetDiscoveryFilter@$ADAPTER_PATH" \
  --call="org.bluez=org.bluez.Adapter1.StartDiscovery@$ADAPTER_PATH" \
  --call="org.bluez=org.bluez.Adapter1.StopDiscovery@$ADAPTER_PATH" \
  --call="org.bluez=org.freedesktop.DBus.Introspectable.Introspect@$DEVICE_PATH" \
  --call="org.bluez=org.freedesktop.DBus.Introspectable.Introspect@$DEVICE_PATH/*" \
  --call="org.bluez=org.bluez.Device1.Connect@$DEVICE_PATH" \
  --call="org.bluez=org.bluez.Device1.Disconnect@$DEVICE_PATH" \
  --call="org.bluez=org.bluez.GattCharacteristic1.WriteValue@$DEVICE_PATH/*" \
  --call="org.bluez=org.bluez.GattCharacteristic1.StartNotify@$DEVICE_PATH/*" \
  --call="org.bluez=org.bluez.GattCharacteristic1.StopNotify@$DEVICE_PATH/*" \
  --broadcast="org.bluez=org.freedesktop.DBus.Properties.PropertiesChanged@$DEVICE_PATH" \
  --broadcast="org.bluez=org.freedesktop.DBus.Properties.PropertiesChanged@$DEVICE_PATH/*"
```

## Troubleshooting

If the controller is already connected, the plugin reports it busy rather than
disconnecting another owner. A controller outside radio range may not be found
within the HomeKit request deadline. Check adapter availability and D-Bus access
first; do not disable another service, change its ACLs, or power-cycle the adapter
to make the plugin work.
