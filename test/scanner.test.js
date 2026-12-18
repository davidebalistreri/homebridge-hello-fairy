'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createScanner, helloFairyDevices } = require('../lib/ble/scanner');

const ADAPTER = '/org/bluez/hci0';
const v = (signature, value) => ({ signature, value });

function device(address, name, rssi) {
  const properties = { Address: v('s', address), Connected: v('b', false) };
  if (name !== undefined) properties.Name = v('s', name);
  if (rssi !== undefined) properties.RSSI = v('n', rssi);
  return { 'org.bluez.Device1': properties };
}

function treeWith(devices = {}) {
  return { [ADAPTER]: { 'org.bluez.Adapter1': {} }, ...devices };
}

function fakeDbus({ before = treeWith(), after = treeWith(), failStart = false } = {}) {
  const calls = [];
  let reads = 0;
  const bus = {
    getProxyObject: async (destination, path) => {
      calls.push(['getProxyObject', destination, path]);
      return {
        getInterface: (name) => {
          if (name === 'org.freedesktop.DBus.ObjectManager') {
            return {
              GetManagedObjects: async () => {
                calls.push(['GetManagedObjects']);
                reads += 1;
                return reads === 1 ? before : after;
              },
            };
          }
          return {
            SetDiscoveryFilter: async (filter) => { calls.push(['SetDiscoveryFilter', filter.Transport.value]); },
            StartDiscovery: async () => {
              calls.push(['StartDiscovery']);
              if (failStart) throw new Error('org.bluez.Error.NotReady');
            },
            StopDiscovery: async () => { calls.push(['StopDiscovery']); },
            Connect: async () => { calls.push(['Connect']); },
          };
        },
      };
    },
    disconnect: () => { calls.push(['disconnect']); },
    on() {},
    removeListener() {},
  };
  const dbus = {
    Variant: class Variant { constructor(signature, value) { this.signature = signature; this.value = value; } },
    systemBus: () => { calls.push(['systemBus']); return bus; },
    sessionBus: (options) => { calls.push(['sessionBus', options.busAddress]); return bus; },
  };
  return { calls, dbus };
}

test('only devices advertising a Hello Fairy name are reported', () => {
  const found = helloFairyDevices(treeWith({
    [`${ADAPTER}/dev_48_53_54_0A_BC_DE`]: device('48:53:54:0a:bc:de', 'Hello Fairy-BCDE    ', -61),
    [`${ADAPTER}/dev_11_22_33_44_55_66`]: device('11:22:33:44:55:66', 'Echo Dot-284', -40),
    [`${ADAPTER}/dev_77_88_99_AA_00_11`]: device('77:88:99:AA:00:11', undefined, -50),
    [`${ADAPTER}/dev_AA_BB_CC_DD_EE_FF`]: device('AA:BB:CC:DD:EE:FF', 'HelloFairy curtain'),
    [`${ADAPTER}/dev_48_53_54_0A_BC_DE/service000a`]: { 'org.bluez.GattService1': {} },
    '/org/bluez/hci1/dev_00_11_22_33_44_55': device('00:11:22:33:44:55', 'Hello Fairy-4455', -30),
  }), ADAPTER);

  assert.deepEqual(found, [
    { address: '48:53:54:0A:BC:DE', name: 'Hello Fairy-BCDE', rssi: -61 },
    { address: 'AA:BB:CC:DD:EE:FF', name: 'HelloFairy curtain', rssi: null },
  ]);
});

test('a scan is bounded, uses the configured bus and never connects', async () => {
  const { calls, dbus } = fakeDbus({
    after: treeWith({ [`${ADAPTER}/dev_48_53_54_0A_BC_DE`]: device('48:53:54:0A:BC:DE', 'Hello Fairy-BCDE', -61) }),
  });
  const scanner = createScanner({ busAddress: 'unix:path=/run/test/bus', adapter: 'hci0' }, { dbusNext: dbus });
  const found = await scanner.scan({ durationMs: 5 });

  assert.deepEqual(found, [{ address: '48:53:54:0A:BC:DE', name: 'Hello Fairy-BCDE', rssi: -61 }]);
  assert.deepEqual(calls.map((call) => call[0]), [
    'sessionBus', 'getProxyObject', 'GetManagedObjects', 'getProxyObject',
    'SetDiscoveryFilter', 'StartDiscovery', 'GetManagedObjects', 'StopDiscovery', 'disconnect',
  ]);
  assert.equal(calls.find((call) => call[0] === 'SetDiscoveryFilter')[1], 'le');
  assert.equal(calls.some((call) => call[0] === 'Connect'), false);
});

test('a failed scan closes the bus and does not stop a discovery it never started', async () => {
  const { calls, dbus } = fakeDbus({ failStart: true });
  const scanner = createScanner({}, { dbusNext: dbus });
  await assert.rejects(scanner.scan({ durationMs: 5 }), /NotReady/);
  assert.equal(calls[0][0], 'systemBus');
  assert.equal(calls.some((call) => call[0] === 'StopDiscovery'), false);
  assert.equal(calls.at(-1)[0], 'disconnect');
});

test('a missing adapter fails before discovery starts', async () => {
  const { calls, dbus } = fakeDbus({ before: {} });
  const scanner = createScanner({ adapter: 'hci1' }, { dbusNext: dbus });
  await assert.rejects(scanner.scan({ durationMs: 5 }), /adapter \/org\/bluez\/hci1 is unavailable/);
  assert.equal(calls.some((call) => call[0] === 'StartDiscovery'), false);
});

test('concurrent scan requests share one scan', async () => {
  const { calls, dbus } = fakeDbus();
  const scanner = createScanner({}, { dbusNext: dbus });
  const [first, second] = await Promise.all([scanner.scan({ durationMs: 5 }), scanner.scan({ durationMs: 5 })]);
  assert.deepEqual(first, second);
  assert.equal(calls.filter((call) => call[0] === 'StartDiscovery').length, 1);
});
