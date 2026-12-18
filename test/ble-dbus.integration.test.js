'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const dbus = require('@particle/dbus-next');
const { encodeFrame } = require('../lib/ble/protocol');
const { createTransport } = require('../lib/ble');

const CHILD_FLAG = '--run-bluez-dbus-child';

if (process.argv.includes(CHILD_FLAG)) {
  setImmediate(() => {
    runIntegration()
      .then(() => process.stdout.write('real D-Bus BlueZ integration: OK\n'))
      .catch((error) => {
        process.stderr.write(`${error.stack || error}\n`);
        process.exitCode = 1;
      });
  });
} else {
  test('real dbus-run-session BlueZ service supports refresh and power readback', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-fairy-dbus-'));
    const configPath = path.join(tempDir, 'session.conf');
    const escapedTempDir = tempDir.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.writeFileSync(configPath, [
      '<busconfig>',
      '  <type>session</type>',
      `  <listen>unix:tmpdir=${escapedTempDir}</listen>`,
      '  <auth>EXTERNAL</auth>',
      '  <policy context="default">',
      '    <allow send_destination="*" eavesdrop="true"/>',
      '    <allow eavesdrop="true"/>',
      '    <allow own="*"/>',
      '  </policy>',
      '</busconfig>',
      '',
    ].join('\n'));
    const sessionArgs = [`--config-file=${configPath}`, '--'];

    try {
      const probe = spawnSync('dbus-run-session', [...sessionArgs, 'true'], {
        encoding: 'utf8',
        timeout: 5000,
      });
      if (probe.error && probe.error.code === 'ENOENT') {
        t.skip('dbus-run-session is unavailable; real D-Bus integration test skipped');
        return;
      }
      if (probe.error) throw probe.error;
      assert.equal(
        probe.status,
        0,
        `${probe.stdout || ''}\n${probe.stderr || 'dbus-run-session probe failed without stderr'}`,
      );

      const result = spawnSync('dbus-run-session', [
        ...sessionArgs,
        process.execPath,
        __filename,
        CHILD_FLAG,
      ], {
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 1024 * 1024,
      });
      if (result.error && result.error.code === 'ENOENT') {
        t.skip('dbus-run-session disappeared before integration test could start');
        return;
      }
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);
      assert.match(result.stdout, /real D-Bus BlueZ integration: OK/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

async function runIntegration() {
  const busAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
  assert.ok(busAddress, 'dbus-run-session must provide a session bus address');

  const fake = new BluezService(busAddress);
  let transport;
  try {
    await fake.start();
    transport = createTransport({
      id: 'integration-light',
      address: fake.address,
      brightnessEnabled: false,
      busAddress,
      adapter: 'hci0',
      scanTimeoutMs: 1000,
      connectTimeoutMs: 1000,
      writeTimeoutMs: 1000,
      notifyTimeoutMs: 1000,
      operationTimeoutMs: 7000,
      idleDisconnectMs: 5000,
    });

    assert.deepEqual(transport.getLight(), {
      id: 'integration-light',
      available: false,
      on: null,
      brightness: null,
      mode: null,
      observed_at: null,
    });

    const initial = await transport.refresh({ timeoutMs: 7000 });
    assert.equal(initial.available, true);
    assert.equal(initial.on, false);
    assert.equal(initial.mode, 'preset');
    assert.equal(initial.brightness, 15);

    const powered = await transport.command({ on: true }, { timeoutMs: 7000 });
    assert.equal(powered.available, true);
    assert.equal(powered.on, true);
    assert.equal(powered.mode, 'preset');
    assert.equal(powered.brightness, 15);

    assert.ok(fake.calls.getManagedObjects >= 4, 'ObjectManager.GetManagedObjects should be called');
    for (const path of ['/', ADAPTER_PATH, DEVICE_PATH, WRITE_PATH, NOTIFY_PATH]) {
      assert.ok(fake.calls.introspections.includes(path), `expected D-Bus introspection at ${path}`);
    }
    assert.equal(fake.calls.discoveryFilters.length, 1);
    assert.equal(fake.calls.discoveryFilters[0].Transport.value, 'le');
    assert.equal(fake.calls.discoveryFilters[0].Pattern.value, fake.address);
    assert.equal(fake.calls.starts, 1, 'Adapter1.StartDiscovery should be called');
    assert.equal(fake.calls.stops, 1, 'Adapter1.StopDiscovery should be called');
    assert.equal(fake.calls.connects, 1, 'Device1.Connect should be called');
    assert.equal(fake.calls.startNotify, 1, 'GattCharacteristic1.StartNotify should be called');
    assert.equal(fake.calls.statusSignals, 2, 'status notifications should verify refresh and power');
    assert.deepEqual(fake.calls.writes.map((frame) => frame[1]), [0x01, 0x02, 0x01]);
    assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  } finally {
    if (transport) await transport.close();
    await fake.close();
  }

  assert.equal(fake.calls.stopNotify, 1, 'GattCharacteristic1.StopNotify should be called on close');
  assert.equal(fake.calls.disconnects, 1, 'Device1.Disconnect should be called on close');
}

const ADAPTER_PATH = '/org/bluez/hci0';
const ADDRESS = 'A4:C1:38:12:34:56';
const DEVICE_PATH = `${ADAPTER_PATH}/dev_A4_C1_38_12_34_56`;
const SERVICE_PATH = `${DEVICE_PATH}/service0001`;
const WRITE_PATH = `${SERVICE_PATH}/char0002`;
const NOTIFY_PATH = `${SERVICE_PATH}/char0003`;
const BLUEZ = 'org.bluez';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const GATT_SERVICE = 'org.bluez.GattService1';
const GATT_CHARACTERISTIC = 'org.bluez.GattCharacteristic1';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const SERVICE_UUID = '49535343-fe7d-4ae5-8fa9-9fafd205e455';
const WRITE_UUID = '49535343-8841-43f4-a8d4-ecbe34729bb3';
const NOTIFY_UUID = '49535343-1e4d-4bd9-ba61-23c647249616';
const Interface = dbus.interface.Interface;

class BluezService {
  constructor(busAddress) {
    this.address = ADDRESS;
    this.discovered = false;
    this.connected = false;
    this.servicesResolved = false;
    this.notifyStarted = false;
    this.state = { on: false, scene: 1, brightness: 15 };
    this.calls = {
      introspections: [],
      getManagedObjects: 0,
      discoveryFilters: [],
      starts: 0,
      stops: 0,
      connects: 0,
      disconnects: 0,
      startNotify: 0,
      stopNotify: 0,
      statusSignals: 0,
      writes: [],
    };
    this.bus = dbus.sessionBus({ busAddress });
    this.bus.on('message', (message) => {
      if (message.type === dbus.MessageType.METHOD_CALL
          && message.interface === 'org.freedesktop.DBus.Introspectable'
          && message.member === 'Introspect') {
        this.calls.introspections.push(message.path);
      }
    });
    this.objectManager = new ObjectManagerInterface(this);
    this.adapter = new AdapterInterface(this);
    this.device = new DeviceInterface(this);
    this.service = new GattServiceInterface();
    this.writeCharacteristic = new GattCharacteristicInterface(this, 'write');
    this.notifyCharacteristic = new GattCharacteristicInterface(this, 'notify');
  }

  async start() {
    await this.bus.requestName(BLUEZ);
    this.bus.export('/', this.objectManager);
    this.bus.export(ADAPTER_PATH, this.adapter);
    this.bus.export(DEVICE_PATH, this.device);
    this.bus.export(SERVICE_PATH, this.service);
    this.bus.export(WRITE_PATH, this.writeCharacteristic);
    this.bus.export(NOTIFY_PATH, this.notifyCharacteristic);
  }

  managedObjects() {
    const v = (signature, value) => new dbus.Variant(signature, value);
    const objects = {
      [ADAPTER_PATH]: {
        [ADAPTER]: { Powered: v('b', true) },
      },
      ...(this.discovered ? {
        [DEVICE_PATH]: {
          [DEVICE]: {
            Address: v('s', this.address),
            Connected: v('b', this.connected),
            ServicesResolved: v('b', this.servicesResolved),
            RSSI: v('n', -48),
          },
        },
      } : {}),
    };
    if (this.servicesResolved) {
      objects[SERVICE_PATH] = {
        [GATT_SERVICE]: {
          UUID: v('s', SERVICE_UUID),
          Device: v('o', DEVICE_PATH),
        },
      };
      objects[WRITE_PATH] = {
        [GATT_CHARACTERISTIC]: {
          UUID: v('s', WRITE_UUID),
          Service: v('o', SERVICE_PATH),
          Flags: v('as', ['write']),
        },
      };
      objects[NOTIFY_PATH] = {
        [GATT_CHARACTERISTIC]: {
          UUID: v('s', NOTIFY_UUID),
          Service: v('o', SERVICE_PATH),
          Flags: v('as', ['notify']),
        },
      };
    }
    return objects;
  }

  emitStatus() {
    if (!this.notifyStarted) throw new Error('status notification sent before StartNotify');
    const frame = encodeFrame(0x01, [
      0x00, 0x00, 0x00,
      this.state.on ? 0x01 : 0x00,
      0x02,
      this.state.scene,
      (this.state.brightness >> 8) & 0xff,
      this.state.brightness & 0xff,
    ]);
    this.calls.statusSignals += 1;
    this.bus.send(dbus.Message.newSignal(
      NOTIFY_PATH,
      PROPERTIES,
      'PropertiesChanged',
      'sa{sv}as',
      [
        GATT_CHARACTERISTIC,
        { Value: new dbus.Variant('ay', Array.from(frame)) },
        [],
      ],
    ));
  }

  async writeValue(bytes) {
    const frame = Buffer.from(bytes);
    this.calls.writes.push(frame);
    if (frame[1] === 0x01) {
      assert.equal(frame.length, 4);
      this.emitStatus();
      return;
    }
    if (frame[1] === 0x02) {
      this.state.on = frame[3] === 1;
      return;
    }
    throw new Error(`unexpected BLE frame command ${frame[1]}`);
  }

  async close() {
    try {
      await this.bus.releaseName(BLUEZ);
    } finally {
      this.bus.disconnect();
    }
  }
}

class ObjectManagerInterface extends Interface {
  constructor(fake) {
    super(OBJECT_MANAGER);
    this.fake = fake;
  }

  GetManagedObjects() {
    this.fake.calls.getManagedObjects += 1;
    return this.fake.managedObjects();
  }
}
ObjectManagerInterface.configureMembers({
  methods: { GetManagedObjects: { outSignature: 'a{oa{sa{sv}}}' } },
});

class AdapterInterface extends Interface {
  constructor(fake) {
    super(ADAPTER);
    this.fake = fake;
  }

  get Powered() { return true; }
  SetDiscoveryFilter(filter) { this.fake.calls.discoveryFilters.push(filter); }
  StartDiscovery() {
    this.fake.calls.starts += 1;
    this.fake.discovered = true;
  }
  StopDiscovery() { this.fake.calls.stops += 1; }
}
AdapterInterface.configureMembers({
  properties: { Powered: { signature: 'b', access: 'read' } },
  methods: {
    SetDiscoveryFilter: { inSignature: 'a{sv}' },
    StartDiscovery: {},
    StopDiscovery: {},
  },
});

class DeviceInterface extends Interface {
  constructor(fake) {
    super(DEVICE);
    this.fake = fake;
  }

  get Address() { return this.fake.address; }
  get Connected() { return this.fake.connected; }
  get ServicesResolved() { return this.fake.servicesResolved; }
  get RSSI() { return this.fake.discovered ? -48 : -100; }
  Connect() {
    this.fake.calls.connects += 1;
    this.fake.connected = true;
    this.fake.servicesResolved = true;
  }
  Disconnect() {
    this.fake.calls.disconnects += 1;
    this.fake.connected = false;
    this.fake.servicesResolved = false;
  }
}
DeviceInterface.configureMembers({
  properties: {
    Address: { signature: 's', access: 'read' },
    Connected: { signature: 'b', access: 'read' },
    ServicesResolved: { signature: 'b', access: 'read' },
    RSSI: { signature: 'n', access: 'read' },
  },
  methods: { Connect: {}, Disconnect: {} },
});

class GattServiceInterface extends Interface {
  constructor() { super(GATT_SERVICE); }
  get UUID() { return SERVICE_UUID; }
  get Device() { return DEVICE_PATH; }
}
GattServiceInterface.configureMembers({
  properties: {
    UUID: { signature: 's', access: 'read' },
    Device: { signature: 'o', access: 'read' },
  },
});

class GattCharacteristicInterface extends Interface {
  constructor(fake, kind) {
    super(GATT_CHARACTERISTIC);
    this.fake = fake;
    this.kind = kind;
  }

  get UUID() { return this.kind === 'write' ? WRITE_UUID : NOTIFY_UUID; }
  get Service() { return SERVICE_PATH; }
  get Flags() { return this.kind === 'write' ? ['write'] : ['notify']; }
  get Value() { return Buffer.alloc(0); }
  StartNotify() {
    this.fake.calls.startNotify += 1;
    this.fake.notifyStarted = true;
  }
  StopNotify() {
    this.fake.calls.stopNotify += 1;
    this.fake.notifyStarted = false;
  }
  WriteValue(bytes, _options) { return this.fake.writeValue(bytes); }
}
GattCharacteristicInterface.configureMembers({
  properties: {
    UUID: { signature: 's', access: 'read' },
    Service: { signature: 'o', access: 'read' },
    Flags: { signature: 'as', access: 'read' },
    Value: { signature: 'ay', access: 'read' },
  },
  methods: {
    StartNotify: {},
    StopNotify: {},
    WriteValue: { inSignature: 'aya{sv}' },
  },
});
