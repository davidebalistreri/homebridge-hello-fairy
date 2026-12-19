'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { DBusError } = require('@particle/dbus-next');

const {
  decodeStatus,
  encodePower,
  encodePreset,
  encodeStatusRequest,
  encodeFrame,
  ProtocolError,
  SERVICE_UUID,
  WRITE_UUID,
  NOTIFY_UUID,
} = require('../lib/ble/protocol');
const {
  createTransport,
  CommandNotVerifiedError,
  ControllerBusyError,
  UnsupportedCommandError,
} = require('../lib/ble');

const ADDRESS = 'A4:C1:38:12:34:56';
const ADAPTER_PATH = '/org/bluez/hci0';
const DEVICE_PATH = `${ADAPTER_PATH}/dev_A4_C1_38_12_34_56`;
const SERVICE_PATH = `${DEVICE_PATH}/service0001`;
const WRITE_PATH = `${SERVICE_PATH}/char0002`;
const NOTIFY_PATH = `${SERVICE_PATH}/char0003`;
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const GATT_SERVICE = 'org.bluez.GattService1';
const GATT_CHARACTERISTIC = 'org.bluez.GattCharacteristic1';

class Variant {
  constructor(signature, value) {
    this.signature = signature;
    this.value = value;
  }
}

class Message {
  constructor(fields) {
    Object.assign(this, fields);
    this.type = fields.type || 1;
  }
}

function v(signature, value) {
  return new Variant(signature, value);
}

function presetStatus({ on = false, scene = 1, brightness = 15 } = {}) {
  return encodeFrame(0x01, [
    0x00, 0x00, 0x00,
    on ? 0x01 : 0x00,
    0x02,
    scene,
    (brightness >> 8) & 0xff,
    brightness & 0xff,
  ]);
}

function colorStatus({ on = true } = {}) {
  return encodeFrame(0x01, [
    0x00, 0x00, 0x00,
    on ? 0x01 : 0x00,
    0x01,
    0x00, 0x78,
    0x01, 0xf4,
    0x00, 0x64,
  ]);
}

class FakeBluez {
  constructor({ address = ADDRESS, wrongService = false, colorMode = false, initialOn = false, pendingRootProxy = false, cachedDevice = false, initiallyConnected = false, failConnect = false, connectFailsAfterConnecting = false, connectExternalOnDeviceLookup = false, deviceName = null } = {}) {
    this.address = address;
    this.deviceName = deviceName;
    this.wrongService = wrongService;
    this.colorMode = colorMode;
    this.pendingRootProxy = pendingRootProxy;
    this.cachedDevice = cachedDevice;
    this.failConnect = failConnect;
    this.connectFailsAfterConnecting = connectFailsAfterConnecting;
    this.connectExternalOnDeviceLookup = connectExternalOnDeviceLookup;
    this.discoveryFilterError = null;
    this.throwGetInterfaceAt = null;
    this.resolveRootProxyRequested = null;
    this.rootProxyRequested = new Promise((resolve) => { this.resolveRootProxyRequested = resolve; });
    this.discovered = false;
    this.connected = initiallyConnected;
    this.servicesResolved = initiallyConnected;
    this.state = { on: initialOn, scene: 1, brightness: 15 };
    this.bus = new EventEmitter();
    this.calls = {
      busOptions: [],
      busFunctions: [],
      busDisconnects: 0,
      filters: [],
      starts: 0,
      stops: 0,
      connects: 0,
      disconnects: 0,
      startNotify: 0,
      stopNotify: 0,
      writes: [],
      pair: 0,
      trust: 0,
      activeWrites: 0,
      maxActiveWrites: 0,
      matches: [],
      removeMatches: [],
    };
    this.failPowerWrite = false;
    this.delayWritesMs = 0;
    this.connectDelayMs = 0;
    this.connectErrors = [];
    this.discoverAfterMs = 0;
    this.servicesDelayMs = 0;
    this.onConnectSuccess = null;
    this.disconnectGate = null;
    this.onDisconnectStart = null;
    this.writeGate = null;
    this.onWriteStart = null;

    this.adapter = {
      SetDiscoveryFilter: async (filter) => {
        if (this.discoveryFilterError) throw this.discoveryFilterError;
        this.calls.filters.push(filter);
      },
      StartDiscovery: async () => {
        this.calls.starts += 1;
        if (this.discoverAfterMs) {
          setTimeout(() => {
            this.discovered = true;
            this.emitProperties(DEVICE_PATH, DEVICE, { RSSI: v('n', -48) });
          }, this.discoverAfterMs).unref();
          return;
        }
        this.discovered = true;
        this.emitProperties(DEVICE_PATH, DEVICE, { RSSI: v('n', -48) });
      },
      StopDiscovery: async () => { this.calls.stops += 1; },
    };
    this.device = {
      Connect: async () => {
        this.calls.connects += 1;
        if (this.connectDelayMs) await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs));
        if (this.connectErrors.length > 0) throw this.connectErrors.shift();
        if (this.failConnect) {
          if (this.connectFailsAfterConnecting) {
            this.connected = true;
            this.servicesResolved = true;
          }
          throw new Error('cached Device1.Connect failed');
        }
        this.connected = true;
        if (this.servicesDelayMs) {
          setTimeout(() => {
            this.servicesResolved = true;
            this.emitProperties(DEVICE_PATH, DEVICE, { ServicesResolved: v('b', true) });
          }, this.servicesDelayMs).unref();
        } else {
          this.servicesResolved = true;
        }
        if (this.onConnectSuccess) this.onConnectSuccess();
      },
      Disconnect: async () => {
        this.calls.disconnects += 1;
        if (this.onDisconnectStart) {
          const onDisconnectStart = this.onDisconnectStart;
          this.onDisconnectStart = null;
          onDisconnectStart();
        }
        if (this.disconnectGate) await this.disconnectGate;
        this.connected = false;
        this.servicesResolved = false;
      },
      Pair: async () => { this.calls.pair += 1; },
      Trust: async () => { this.calls.trust += 1; },
    };
    this.notify = {
      StartNotify: async () => { this.calls.startNotify += 1; },
      StopNotify: async () => { this.calls.stopNotify += 1; },
    };
    this.write = {
      WriteValue: async (bytes, options) => {
        if (this.bus.failed) throw new Error('D-Bus bus is disconnected');
        return this.writeValue(bytes, options);
      },
    };
    this.managedObjectReads = 0;
    this.manager = { GetManagedObjects: async () => { this.managedObjectReads += 1; return this.managedObjects(); } };
  }

  dbusNext() {
    const createBus = (busFunction, options) => {
      this.calls.busFunctions.push(busFunction);
      this.calls.busOptions.push(options);
      const bus = new EventEmitter();
      this.bus = bus;
      bus.failed = false;
      bus.call = async (message) => {
        if (bus.failed) throw new Error('D-Bus bus is disconnected');
        assert.equal(message.destination, 'org.freedesktop.DBus');
        assert.equal(message.path, '/org/freedesktop/DBus');
        assert.equal(message.interface, 'org.freedesktop.DBus');
        if (message.member === 'AddMatch') this.calls.matches.push(message.body[0]);
        else if (message.member === 'RemoveMatch') this.calls.removeMatches.push(message.body[0]);
        else throw new Error(`unexpected D-Bus call: ${message.member}`);
        return { type: 2 };
      };
        bus.getProxyObject = async (serviceName, path) => {
          if (bus.failed) throw new Error('D-Bus bus is disconnected');
          assert.equal(serviceName, 'org.bluez');
          if (path === '/' && this.pendingRootProxy) {
            if (this.resolveRootProxyRequested) {
              this.resolveRootProxyRequested();
              this.resolveRootProxyRequested = null;
            }
            return new Promise(() => {});
          }
          let iface;
          if (path === '/') iface = this.manager;
          else if (path === ADAPTER_PATH) iface = this.adapter;
          else if (path === DEVICE_PATH) {
            if (this.connectExternalOnDeviceLookup) {
              this.connected = true;
              this.servicesResolved = true;
              this.connectExternalOnDeviceLookup = false;
            }
            iface = this.device;
          }
          else if (path === NOTIFY_PATH) iface = this.notify;
          else if (path === WRITE_PATH) iface = this.write;
          else throw new Error(`unexpected BlueZ object path: ${path}`);
          const interfaceName = path === '/' ? 'org.freedesktop.DBus.ObjectManager'
            : path === ADAPTER_PATH ? ADAPTER
              : path === DEVICE_PATH ? DEVICE
                : GATT_CHARACTERISTIC;
          return {
            getInterface: (name) => {
              if (path === this.throwGetInterfaceAt) {
                throw new Error(`missing interface at ${path} for ${ADDRESS}`);
              }
              return name === interfaceName ? iface : null;
            },
          };
        };
        bus.disconnect = () => { this.calls.busDisconnects += 1; };
        return bus;
    };
    return {
      Variant,
      Message,
      systemBus: (options) => createBus('systemBus', options),
      sessionBus: (options) => createBus('sessionBus', options),
    };
  }

  managedObjects() {
    const result = { [ADAPTER_PATH]: { [ADAPTER]: {} } };
    if (!this.discovered && !this.cachedDevice) return result;
    const deviceProperties = {
      Address: v('s', this.address),
      Connected: v('b', this.connected),
      ServicesResolved: v('b', this.servicesResolved),
    };
    if (this.deviceName !== null) deviceProperties.Name = v('s', this.deviceName);
    if (this.discovered) deviceProperties.RSSI = v('n', -48);
    result[DEVICE_PATH] = { [DEVICE]: deviceProperties };
    if (this.connected && this.servicesResolved) {
      result[SERVICE_PATH] = {
        [GATT_SERVICE]: {
          UUID: v('s', this.wrongService ? '00000000-0000-0000-0000-000000000000' : SERVICE_UUID),
          Device: v('o', DEVICE_PATH),
        },
      };
      result[WRITE_PATH] = {
        [GATT_CHARACTERISTIC]: {
          UUID: v('s', WRITE_UUID),
          Service: v('o', SERVICE_PATH),
          Flags: v('as', ['write']),
        },
      };
      result[NOTIFY_PATH] = {
        [GATT_CHARACTERISTIC]: {
          UUID: v('s', NOTIFY_UUID),
          Service: v('o', SERVICE_PATH),
          Flags: v('as', ['notify']),
        },
      };
    }
    return result;
  }

  emitProperties(path, interfaceName, properties) {
    this.bus.emit('message', {
      type: 4,
      path,
      interface: 'org.freedesktop.DBus.Properties',
      member: 'PropertiesChanged',
      body: [interfaceName, properties, []],
    });
  }

  emitNotification(frame) {
    this.emitProperties(NOTIFY_PATH, GATT_CHARACTERISTIC, { Value: v('ay', Array.from(frame)) });
  }

  statusFrame() {
    if (this.colorMode) return colorStatus({ on: this.state.on });
    return presetStatus(this.state);
  }

  async writeValue(bytes) {
    const frame = Buffer.from(bytes);
    this.calls.activeWrites += 1;
    this.calls.maxActiveWrites = Math.max(this.calls.maxActiveWrites, this.calls.activeWrites);
    try {
      if (this.delayWritesMs) await new Promise((resolve) => setTimeout(resolve, this.delayWritesMs));
      if (this.onWriteStart) this.onWriteStart();
      if (this.writeGate) await this.writeGate;
      this.calls.writes.push(frame);
      if (frame[1] === 0x02 && this.failPowerWrite) {
        this.failPowerWrite = false;
        this.state.on = frame[3] === 1;
        throw new Error('write result is uncertain');
      }
      if (frame[1] === 0x01) {
        if (frame[2] !== 0) throw new Error('status request must have empty payload');
        this.emitNotification(this.statusFrame());
        return;
      }
      if (frame[1] === 0x02) {
        this.state.on = frame[3] === 1;
        return;
      }
      if (frame[1] === 0x03 && frame[3] === 0x02) {
        this.state.scene = frame[4];
        this.state.brightness = Math.floor(frame.readUInt16BE(5) / 10);
      }
    } finally {
      this.calls.activeWrites -= 1;
    }
  }
}

function makeTransport(fake, overrides = {}, dependencies = {}) {
  return createTransport({
    id: 'hello-fairy-light',
    address: ADDRESS,
    brightnessEnabled: true,
    busAddress: 'unix:path=/run/hello-fairy-proxy/bus',
    adapter: 'hci0',
    scanTimeoutMs: 1000,
    connectTimeoutMs: 500,
    writeTimeoutMs: 250,
    notifyTimeoutMs: 250,
    operationTimeoutMs: 3000,
    idleDisconnectMs: 0,
    releaseWaitMs: 0,
    ...overrides,
  }, { dbusNext: fake.dbusNext(), ...dependencies });
}

test('protocol encodes the fixed power/status vectors and reads preset status only', () => {
  assert.equal(encodeStatusRequest().toString('hex'), 'aa0100ab');
  assert.equal(encodePower(true).toString('hex'), 'aa020101ae');
  assert.equal(encodePower(false).toString('hex'), 'aa020100ad');
  assert.equal(encodePreset(1, 30).toString('hex'), 'aa03040201012ce1');

  const decoded = decodeStatus(presetStatus({ on: true, scene: 1, brightness: 15 }));
  assert.deepEqual(decoded, { on: true, mode: 'preset', scene: 1, brightness: 15 });
  assert.equal(decodeStatus(colorStatus()).brightness, null);

  const invalid = Buffer.from(presetStatus());
  invalid[invalid.length - 1] ^= 0x01;
  assert.throws(() => decodeStatus(invalid), ProtocolError);
});

test('startup is read-only; refresh uses the explicit bus and address-filtered verified profile', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const transport = makeTransport(fake);
  assert.deepEqual(transport.getLight(), {
    id: 'hello-fairy-light', available: false, on: null, brightness: null, mode: null, observed_at: null,
  });
  assert.equal(fake.calls.starts, 0);
  assert.equal(fake.calls.connects, 0);
  assert.equal(fake.calls.writes.length, 0);

  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.on, true);
  assert.equal(snapshot.mode, 'preset');
  assert.equal(snapshot.brightness, 15);
  assert.equal(fake.calls.busOptions[0].busAddress, 'unix:path=/run/hello-fairy-proxy/bus');
  assert.deepEqual(fake.calls.busOptions[0].authMethods, ['EXTERNAL']);
  assert.equal(fake.calls.busFunctions[0], 'sessionBus');
  assert.equal(fake.calls.filters[0].Transport.value, 'le');
  assert.equal(fake.calls.filters[0].Pattern.value, ADDRESS);
  assert.deepEqual(fake.calls.matches, [
    `type='signal',sender='org.bluez',path='${DEVICE_PATH}',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'`,
    `type='signal',sender='org.bluez',path='${NOTIFY_PATH}',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'`,
  ]);
  assert.equal(fake.calls.starts, 1);
  assert.equal(fake.calls.stops, 1);
  assert.equal(fake.calls.connects, 1);
  assert.equal(fake.calls.startNotify, 1);
  assert.deepEqual(fake.calls.writes[0], encodeStatusRequest());
  assert.equal(fake.calls.pair, 0);
  assert.equal(fake.calls.trust, 0);
  await transport.close();
  assert.deepEqual(fake.calls.removeMatches, fake.calls.matches);
});

test('the advertised BlueZ Name is exposed after connecting', async () => {
  const fake = new FakeBluez({ deviceName: ' Hello Fairy-1A2B\u0007 ' });
  const transport = makeTransport(fake);
  assert.equal(transport.getDeviceName(), null);
  await transport.refresh();
  assert.equal(transport.getDeviceName(), 'Hello Fairy-1A2B');
  await transport.close();

  const unnamed = new FakeBluez();
  const unnamedTransport = makeTransport(unnamed);
  await unnamedTransport.refresh();
  assert.equal(unnamedTransport.getDeviceName(), null);
  await unnamedTransport.close();
});

test('cached disconnected Device1 connects directly without discovery or RSSI', async () => {
  const fake = new FakeBluez({ initialOn: true, cachedDevice: true });
  const transport = makeTransport(fake);

  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.on, true);
  assert.equal(fake.calls.filters.length, 0);
  assert.equal(fake.calls.starts, 0);
  assert.equal(fake.calls.stops, 0);
  assert.equal(fake.calls.connects, 1);
  assert.deepEqual(fake.calls.writes, [encodeStatusRequest()]);
  await transport.close();
});

test('a link left open by an earlier process is reused without a new Connect', async () => {
  const fake = new FakeBluez({ cachedDevice: true, initiallyConnected: true });
  const transport = makeTransport(fake);

  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(fake.calls.filters.length, 0);
  assert.equal(fake.calls.starts, 0);
  assert.equal(fake.calls.connects, 0);
  assert.equal(fake.calls.writes.length, 1);
  await transport.close();
});

test('a link that is still closing is awaited before connecting', async () => {
  const fake = new FakeBluez({ cachedDevice: true, initiallyConnected: true });
  const transport = makeTransport(fake, { releaseWaitMs: 2000 });
  setTimeout(() => {
    fake.connected = false;
    fake.servicesResolved = false;
  }, 300);

  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(fake.calls.connects, 1);
  await transport.close();
});

test('an external connection during proxy lookup is detected before Connect', async () => {
  const fake = new FakeBluez({ cachedDevice: true, connectExternalOnDeviceLookup: true });
  const transport = makeTransport(fake);

  await assert.rejects(transport.refresh(), ControllerBusyError);
  assert.equal(fake.calls.connects, 0);
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('failed direct Connect for a cached Device1 does not fall back to discovery', async () => {
  const fake = new FakeBluez({ cachedDevice: true, failConnect: true });
  const transport = makeTransport(fake);

  await assert.rejects(transport.refresh(), /cached Device1\.Connect failed/);
  assert.equal(fake.calls.filters.length, 0);
  assert.equal(fake.calls.starts, 0);
  assert.equal(fake.calls.connects, 1);
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('ambiguous Connect leaves a residual session that the owner later reuses', async () => {
  const fake = new FakeBluez({ cachedDevice: true, failConnect: true, connectFailsAfterConnecting: true });
  const transport = makeTransport(fake);
  const competingFake = new FakeBluez();
  const competingTransport = makeTransport(competingFake);

  await assert.rejects(transport.refresh(), (error) => (
    error.connectionUncertain === true
    && error.message.includes('a residual session may remain')
  ));
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.calls.writes.length, 0);
  assert.equal(fake.connected, true);
  await assert.rejects(competingTransport.refresh(), ControllerBusyError);
  assert.equal(competingFake.calls.busOptions.length, 0);

  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(fake.calls.connects, 1);
  assert.equal(fake.calls.writes.length, 1);
  await transport.close();
  await competingTransport.close();
});

test('a late successful Connect is disconnected before releasing controller ownership', async () => {
  const fake = new FakeBluez({ cachedDevice: true, initialOn: true });
  fake.connectDelayMs = 700;
  let releaseDisconnect;
  let resolveDisconnectStarted;
  fake.disconnectGate = new Promise((resolve) => { releaseDisconnect = resolve; });
  const disconnectStarted = new Promise((resolve) => { resolveDisconnectStarted = resolve; });
  fake.onDisconnectStart = () => resolveDisconnectStarted();
  const transport = makeTransport(fake, {
    connectTimeoutMs: 500,
    operationTimeoutMs: 3000,
    idleDisconnectMs: 30000,
  });
  const competingFake = new FakeBluez();
  const competingTransport = makeTransport(competingFake);
  const refresh = transport.refresh();
  const rejection = assert.rejects(refresh, (error) => (
    error.name === 'OperationTimeoutError'
    && error.connectionUncertain === true
    && error.message.includes('a residual session may remain')
  )).then(() => true);

  await disconnectStarted;
  assert.equal(fake.connected, true);
  assert.equal(await Promise.race([rejection, new Promise((resolve) => setTimeout(() => resolve(false), 50))]), true);
  await assert.rejects(competingTransport.refresh(), ControllerBusyError);
  assert.equal(competingFake.calls.busOptions.length, 0);
  releaseDisconnect();
  await transport._queue;

  assert.equal(fake.calls.disconnects, 1);
  assert.equal(fake.connected, false);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
  await competingTransport.close();
});

test('a late failed Connect is not disconnected and blocks other owners until state is checked', async () => {
  const fake = new FakeBluez({ cachedDevice: true, failConnect: true });
  fake.connectDelayMs = 700;
  const transport = makeTransport(fake, {
    connectTimeoutMs: 500,
    operationTimeoutMs: 3000,
    idleDisconnectMs: 30000,
  });
  const competingFake = new FakeBluez();
  const competingTransport = makeTransport(competingFake);

  await assert.rejects(transport.refresh(), (error) => (
    error.name === 'OperationTimeoutError'
    && error.connectionUncertain === true
  ));
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.connected, false);
  assert.equal(fake.calls.writes.length, 0);
  await assert.rejects(competingTransport.refresh(), ControllerBusyError);
  assert.equal(competingFake.calls.busOptions.length, 0);
  await transport._queue;

  fake.failConnect = false;
  fake.connectDelayMs = 0;
  const snapshot = await transport.refresh();
  assert.equal(snapshot.available, true);
  assert.equal(fake.calls.connects, 2);
  assert.equal(fake.calls.writes.length, 1);
  await transport.close();
  await competingTransport.close();
});

test('an unresolved Connect keeps the controller locked after bounded cleanup and close', async () => {
  const fake = new FakeBluez({ cachedDevice: true, initialOn: true });
  fake.connectDelayMs = 3000;
  const transport = makeTransport(fake, {
    connectTimeoutMs: 500,
    operationTimeoutMs: 5000,
    idleDisconnectMs: 30000,
  });
  const competingFake = new FakeBluez();
  const competingTransport = makeTransport(competingFake);

  await assert.rejects(transport.refresh(), (error) => error.connectionUncertain === true);
  await transport._queue;
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.calls.writes.length, 0);
  await assert.rejects(transport.refresh(), ControllerBusyError);
  await assert.rejects(competingTransport.refresh(), ControllerBusyError);
  assert.equal(competingFake.calls.busOptions.length, 0);
  assert.equal(fake.calls.busOptions.length, 1);
  await transport.close();
  await assert.rejects(competingTransport.refresh(), ControllerBusyError);
  assert.equal(competingFake.calls.busOptions.length, 0);

  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(fake.connected, true);
  assert.equal(fake.calls.connects, 1);
  assert.equal(fake.calls.disconnects, 0);
  assert.equal(fake.calls.writes.length, 0);

  // Once ownership is released, a link left open in BlueZ is reused, not reopened.
  competingFake.cachedDevice = true;
  competingFake.connected = true;
  competingFake.servicesResolved = true;
  await competingTransport.refresh();
  assert.equal(competingFake.calls.connects, 0);
  assert.equal(competingFake.calls.writes.length, 1);
  await competingTransport.close();
});

test('aborting after Connect succeeds but before its post-check still disconnects it', async () => {
  const fake = new FakeBluez({ cachedDevice: true });
  const transport = makeTransport(fake, { idleDisconnectMs: 30000 });
  const controller = new AbortController();
  fake.onConnectSuccess = () => controller.abort();

  await assert.rejects(transport.refresh({ signal: controller.signal }), (error) => (
    error.name === 'AbortError' && error.connectionUncertain === true
  ));
  await transport._queue;
  assert.equal(fake.calls.connects, 1);
  assert.equal(fake.calls.disconnects, 1);
  assert.equal(fake.connected, false);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('BLE timing defaults keep a slow link usable', async () => {
  const transport = createTransport({
    id: 'hello-fairy-light',
    address: ADDRESS,
    brightnessEnabled: false,
  });
  assert.equal(transport.config.connectTimeoutMs, 12000);
  assert.equal(transport.config.operationTimeoutMs, 25000);
  assert.equal(transport.config.idleDisconnectMs, 60000);
  assert.equal(transport.config.releaseWaitMs, 3000);
  await transport.close();
});

test('D-Bus errors fail a pending proxy lookup promptly with a sanitized error', async () => {
  const fake = new FakeBluez({ pendingRootProxy: true });
  const transport = makeTransport(fake, { writeTimeoutMs: 1000, operationTimeoutMs: 3000 });
  const startedAt = Date.now();
  const refresh = transport.refresh();
  await fake.rootProxyRequested;
  fake.bus.emit('error', new Error(`SASL EXTERNAL rejected for ${DEVICE_PATH} ${ADDRESS}`));

  await assert.rejects(refresh, (error) => {
    assert.equal(error.name, 'BleTransportError');
    assert.equal(error.message, 'D-Bus transport failed');
    assert.equal(error.code, 'DBUS_TRANSPORT_FAILED');
    assert.equal(error.uncertain, false);
    assert.equal(error.message.includes(ADDRESS), false);
    assert.equal(error.message.includes(DEVICE_PATH), false);
    assert.equal(error.message.includes('SASL EXTERNAL'), false);
    return true;
  });
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(fake.calls.writes.length, 0);
  assert.equal(fake.calls.busDisconnects, 1);
  await transport.close();
});

test('D-Bus method errors are sanitized without rewriting local validation errors', async () => {
  const fake = new FakeBluez();
  fake.discoveryFilterError = new DBusError(
    'org.bluez.Error.Failed',
    `restricted path ${DEVICE_PATH} for device ${ADDRESS}`,
  );
  const transport = makeTransport(fake);

  await assert.rejects(transport.refresh(), (error) => {
    assert.equal(error.name, 'BleTransportError');
    assert.equal(error.code, 'DBUS_TRANSPORT_FAILED');
    assert.equal(error.message, 'D-Bus transport failed');
    assert.equal(error.message.includes(ADDRESS), false);
    assert.equal(error.message.includes(DEVICE_PATH), false);
    return true;
  });
  assert.equal(fake.calls.writes.length, 0);
  await assert.rejects(transport.command({ brightness: 101 }), /brightness must be an integer in \[1, 100\]/);
  await transport.close();
});

test('proxy interface lookup errors include only the interface name', async () => {
  const fake = new FakeBluez();
  fake.throwGetInterfaceAt = ADAPTER_PATH;
  const transport = makeTransport(fake);

  await assert.rejects(transport.refresh(), (error) => {
    assert.equal(error.message, `BlueZ interface ${ADAPTER} is unavailable`);
    assert.equal(error.message.includes(ADDRESS), false);
    assert.equal(error.message.includes(ADAPTER_PATH), false);
    return true;
  });
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('an idle bus error retires the broken session before the next refresh', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const transport = makeTransport(fake, { idleDisconnectMs: 30000 });
  await transport.refresh();
  const failedBus = fake.bus;
  failedBus.failed = true;
  failedBus.emit('error', new Error('the D-Bus socket closed while idle'));

  const recovered = await transport.refresh();
  assert.equal(recovered.available, true);
  assert.equal(recovered.on, true);
  assert.equal(fake.calls.busOptions.length, 2);
  assert.notEqual(fake.bus, failedBus);
  assert.equal(fake.calls.connects, 2);
  await transport.close();
});

test('late errors on a disconnected bus do not affect the replacement session', async () => {
  const fake = new FakeBluez({ pendingRootProxy: true });
  const transport = makeTransport(fake, { idleDisconnectMs: 30000 });
  const firstRefresh = transport.refresh();
  await fake.rootProxyRequested;
  const retiredBus = fake.bus;
  retiredBus.emit('error', new Error('initial session failed'));
  await assert.rejects(firstRefresh, (error) => error.code === 'DBUS_TRANSPORT_FAILED');
  assert.equal(retiredBus.listenerCount('error'), 1);

  fake.pendingRootProxy = false;
  const snapshot = await transport.refresh();
  const activeBus = fake.bus;
  assert.notEqual(activeBus, retiredBus);
  assert.equal(activeBus.listenerCount('error'), 1);
  assert.equal(snapshot.available, true);

  retiredBus.emit('error', new Error('late error from disconnected socket'));
  assert.equal(transport.getLight().available, true);
  assert.equal(await transport.refresh().then((result) => result.available), true);
  await transport.close();
});

test('D-Bus error during a control write reports uncertainty and sends no follow-up frame', async () => {
  const fake = new FakeBluez({ initialOn: false });
  let releaseWrite;
  let resolveWriteStarted;
  const writeStarted = new Promise((resolve) => { resolveWriteStarted = resolve; });
  fake.writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  fake.onWriteStart = () => {
    if (resolveWriteStarted) {
      resolveWriteStarted();
      resolveWriteStarted = null;
    }
  };
  const transport = makeTransport(fake, { operationTimeoutMs: 3000 });
  const command = transport.command({ on: true });
  await writeStarted;
  fake.bus.emit('error', new Error(`SASL EXTERNAL failed for ${DEVICE_PATH} ${ADDRESS}`));
  await assert.rejects(command, (error) => (
    error.code === 'DBUS_TRANSPORT_FAILED'
    && error.uncertain === true
    && !error.message.includes(ADDRESS)
    && !error.message.includes(DEVICE_PATH)
  ));
  releaseWrite();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 0);
  assert.equal(fake.calls.disconnects, 1);
  await transport.close();
});

test('native system bus is selected only when busAddress is omitted', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const transport = makeTransport(fake, { busAddress: null });
  await transport.refresh();
  assert.equal(fake.calls.busFunctions[0], 'systemBus');
  assert.deepEqual(fake.calls.busOptions[0], { authMethods: ['EXTERNAL'] });
  await transport.close();
});

test('power commands are read back and uncertain writes are not retried', async () => {
  const fake = new FakeBluez({ initialOn: false });
  const transport = makeTransport(fake);
  const result = await transport.command({ on: true });
  assert.equal(result.available, true);
  assert.equal(result.on, true);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  await transport.close();

  const uncertain = new FakeBluez({ initialOn: false });
  uncertain.failPowerWrite = true;
  const failingTransport = makeTransport(uncertain);
  await assert.rejects(failingTransport.command({ on: true }), (error) => (
    error.uncertain === true
    && error.message.includes('a control write may have been applied but was not verified')
  ));
  assert.equal(uncertain.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  assert.equal(uncertain.calls.writes.filter((frame) => frame[1] === 0x01).length, 0);
  assert.equal(failingTransport.getLight().available, false);
  await failingTransport.close();
});

test('an in-flight control write timeout is reported uncertain and never retried', async () => {
  const fake = new FakeBluez({ initialOn: false });
  fake.delayWritesMs = 700;
  const transport = makeTransport(fake, {
    writeTimeoutMs: 400,
    notifyTimeoutMs: 100,
    operationTimeoutMs: 2000,
  });
  await assert.rejects(transport.command({ on: true }), (error) => (
    error.name === 'OperationTimeoutError'
    && error.uncertain === true
    && error.message.includes('may have been applied')
  ));
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 0);
  await transport.close();
});

test('brightness is opt-in, keeps the scene, and verifies off-to-on behavior', async () => {
  const disabledFake = new FakeBluez();
  const disabled = makeTransport(disabledFake, { brightnessEnabled: false });
  await assert.rejects(disabled.command({ brightness: 40 }), UnsupportedCommandError);
  assert.equal(disabledFake.calls.connects, 0);
  await disabled.close();

  const fake = new FakeBluez({ initialOn: false });
  const transport = makeTransport(fake, {
    writeTimeoutMs: 2000,
    notifyTimeoutMs: 3000,
    operationTimeoutMs: 8000,
  });
  const result = await transport.command({ brightness: 30 });
  assert.equal(result.on, true);
  assert.equal(result.brightness, 30);
  assert.equal(result.mode, 'preset');
  const writes = fake.calls.writes;
  assert.ok(writes.some((frame) => frame[1] === 0x03 && frame.readUInt16BE(5) === 300));
  assert.ok(writes.some((frame) => frame[1] === 0x02 && frame[3] === 1));
  assert.equal(fake.calls.pair, 0);
  await transport.close();
});

test('brightness read-back retries a stale status without repeating the preset write', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const currentStatusFrame = fake.statusFrame.bind(fake);
  let statusResponses = 0;
  fake.statusFrame = () => {
    statusResponses += 1;
    if (statusResponses === 2) return presetStatus({ on: true, scene: 1, brightness: 15 });
    return currentStatusFrame();
  };
  const transport = makeTransport(fake);

  const result = await transport.command({ brightness: 30 });
  assert.equal(result.brightness, 30);
  assert.equal(statusResponses, 3, 'the stale read-back is followed by one confirming read');
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x03).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 0);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 3);
  await transport.close();
});

test('persistent brightness mismatch reports the observed snapshot after one preset write', async () => {
  const fake = new FakeBluez({ initialOn: true });
  fake.statusFrame = () => presetStatus({ on: true, scene: 1, brightness: 15 });
  const transport = makeTransport(fake);

  await assert.rejects(transport.command({ brightness: 10 }), (error) => {
    assert.ok(error instanceof CommandNotVerifiedError);
    assert.match(error.message, /brightness request 10% was not verified \(controller reported mode=preset, scene=1, brightness=15%\)/);
    assert.equal(error.message.includes(ADDRESS), false, 'diagnostics do not contain the BLE address');
    assert.deepEqual({
      available: error.observed.available,
      on: error.observed.on,
      brightness: error.observed.brightness,
      mode: error.observed.mode,
    }, { available: true, on: true, brightness: 15, mode: 'preset' });
    return true;
  });

  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x03).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 0);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 4);
  await transport.close();
});

test('aborting during brightness verification pause sends no further frames and reports uncertainty', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const controller = new AbortController();
  const currentStatusFrame = fake.statusFrame.bind(fake);
  const secondStatusNotification = new Promise((resolve) => {
    const emitNotification = fake.emitNotification.bind(fake);
    let notifications = 0;
    fake.emitNotification = (frame) => {
      emitNotification(frame);
      notifications += 1;
      if (notifications === 2) resolve();
    };
  });
  let statusResponses = 0;
  fake.statusFrame = () => {
    statusResponses += 1;
    if (statusResponses === 2) return presetStatus({ on: true, scene: 1, brightness: 15 });
    return currentStatusFrame();
  };
  const transport = makeTransport(fake);
  const pending = transport.command({ brightness: 30 }, { signal: controller.signal });

  await secondStatusNotification;
  await new Promise((resolve) => setImmediate(resolve));
  const framesBeforeAbort = fake.calls.writes.length;
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x03).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 2);

  controller.abort();
  await assert.rejects(pending, (error) => (
    error.name === 'AbortError' && error.uncertain === true
  ));
  await new Promise((resolve) => setTimeout(resolve, 180));

  assert.equal(fake.calls.writes.length, framesBeforeAbort, 'abort prevents further GATT frames');
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x03).length, 1);
  await transport.close();
});

test('brightness in color mode fails before a control frame is sent', async () => {
  const fake = new FakeBluez({ colorMode: true });
  const transport = makeTransport(fake);
  await assert.rejects(transport.command({ brightness: 45 }), UnsupportedCommandError);
  assert.ok(fake.calls.writes.length >= 1);
  assert.ok(fake.calls.writes.every((frame) => frame[1] === 0x01));
  assert.equal(transport.getLight().brightness, null);
  assert.equal(transport.getLight().mode, 'color');
  await transport.close();
});

test('incompatible GATT profile is rejected without writing any frame', async () => {
  const fake = new FakeBluez({ wrongService: true });
  const transport = makeTransport(fake);
  await assert.rejects(transport.refresh(), /verified GATT service/);
  assert.equal(fake.calls.writes.length, 0);
  assert.equal(fake.calls.pair, 0);
  assert.equal(fake.calls.trust, 0);
  await transport.close();
});

test('operations serialize and only one transport instance owns a controller', async () => {
  const fake = new FakeBluez({ initialOn: false });
  fake.delayWritesMs = 10;
  const first = makeTransport(fake, { idleDisconnectMs: 300 });
  const second = makeTransport(fake, { idleDisconnectMs: 300 });
  const firstResult = await Promise.all([first.refresh(), first.command({ on: true })]);
  assert.equal(firstResult[1].on, true);
  assert.equal(fake.calls.maxActiveWrites, 1);
  await assert.rejects(second.refresh(), ControllerBusyError);
  await first.close();
  await second.close();
});

test('controller ownership is global across bus addresses and adapters', async () => {
  const firstFake = new FakeBluez({ initialOn: true });
  const secondFake = new FakeBluez({ initialOn: true });
  const first = makeTransport(firstFake, { idleDisconnectMs: 300 });
  const second = makeTransport(secondFake, {
    busAddress: 'unix:path=/mnt/other-bus',
    adapter: 'hci1',
  });

  await first.refresh();
  await assert.rejects(second.refresh(), ControllerBusyError);
  assert.equal(secondFake.calls.busOptions.length, 0);
  assert.equal(secondFake.calls.connects, 0);
  assert.equal(secondFake.calls.writes.length, 0);
  await first.close();
  await second.close();
});

test('deadline expiring in the FIFO queue prevents a later command write', async () => {
  const fake = new FakeBluez({ initialOn: true });
  let releaseFirstWrite;
  let resolveFirstWriteStarted;
  const firstWriteStarted = new Promise((resolve) => { resolveFirstWriteStarted = resolve; });
  fake.writeGate = new Promise((resolve) => { releaseFirstWrite = resolve; });
  fake.onWriteStart = () => {
    if (resolveFirstWriteStarted) {
      resolveFirstWriteStarted();
      resolveFirstWriteStarted = null;
    }
  };
  const transport = makeTransport(fake, { writeTimeoutMs: 400, operationTimeoutMs: 3000 });
  const running = transport.refresh();
  await firstWriteStarted;
  const queued = transport.command({ on: true }, { timeoutMs: 50 });
  await assert.rejects(queued, (error) => error.name === 'OperationTimeoutError' && error.uncertain === false);
  releaseFirstWrite();
  const result = await running;
  assert.equal(result.available, true);
  assert.equal(fake.calls.writes.length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 0);
  await transport.close();
});

test('an already-aborted signal prevents startup BLE work', async () => {
  const fake = new FakeBluez();
  const transport = makeTransport(fake);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(transport.refresh({ signal: controller.signal }), (error) => error.name === 'AbortError');
  assert.equal(fake.calls.starts, 0);
  assert.equal(fake.calls.connects, 0);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('aborting an active write rejects promptly, disconnects, and sends no follow-up frame', async () => {
  const fake = new FakeBluez({ initialOn: false });
  let releaseWrite;
  let resolveWriteStarted;
  const writeStarted = new Promise((resolve) => { resolveWriteStarted = resolve; });
  fake.writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  fake.onWriteStart = () => {
    if (resolveWriteStarted) {
      resolveWriteStarted();
      resolveWriteStarted = null;
    }
  };
  const transport = makeTransport(fake, { operationTimeoutMs: 3000 });
  const controller = new AbortController();
  const pendingCommand = transport.command({ on: true }, { signal: controller.signal });
  await writeStarted;
  controller.abort();
  await assert.rejects(pendingCommand, (error) => error.name === 'AbortError' && error.uncertain === true);
  releaseWrite();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x02).length, 1);
  assert.equal(fake.calls.writes.filter((frame) => frame[1] === 0x01).length, 0);
  assert.equal(fake.calls.disconnects, 1);
  assert.equal(transport.getLight().available, false);
  await transport.close();
});

test('operation deadline closes the session and prevents later writes after an uncertain await', async () => {
  const fake = new FakeBluez({ initialOn: true });
  fake.delayWritesMs = 1200;
  const transport = makeTransport(fake, {
    writeTimeoutMs: 1500,
    operationTimeoutMs: 1000,
  });
  await assert.rejects(transport.refresh(), /request deadline expired|timed out while writing a BLE frame/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(fake.calls.writes.length, 1);
  assert.equal(fake.calls.disconnects, 1);
  assert.equal(transport.getLight().available, false);
  await transport.close();
});

test('idle timeout disconnects only this GATT device and leaves adapter discovery available', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const transport = makeTransport(fake, { idleDisconnectMs: 15 });
  await transport.refresh();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fake.calls.disconnects, 1);
  assert.equal(fake.calls.stopNotify, 1);
  assert.equal(fake.calls.starts, 1);
  assert.equal(fake.calls.stops, 1);
  assert.equal(transport.getLight().available, true);
  await transport.refresh();
  assert.equal(fake.calls.connects, 2);
  await transport.close();
});

test('refresh with disconnectAfter closes the link at once and isConnected tracks it', async () => {
  const fake = new FakeBluez({ initialOn: true });
  const transport = makeTransport(fake, { idleDisconnectMs: 30000 });
  assert.equal(transport.isConnected(), false);
  await transport.refresh();
  assert.equal(transport.isConnected(), true, 'normal reads keep the link for the idle period');
  await transport.refresh({ disconnectAfter: true });
  assert.equal(transport.isConnected(), false);
  assert.equal(fake.calls.disconnects, 1);
  await transport.refresh({ disconnectAfter: true });
  assert.equal(fake.calls.connects, 2);
  assert.equal(fake.calls.disconnects, 2);
  assert.equal(fake.calls.writes.length, 3, 'only the three status requests are written');
  await transport.close();
});

test('connect phases are logged as durations only, without addresses or paths', async () => {
  const fake = new FakeBluez();
  const lines = [];
  const transport = makeTransport(fake, {}, { log: (line) => lines.push(line) });
  await transport.refresh();

  const text = lines.join('\n');
  for (const phase of ['discovery', 'connect:', 'services resolved', 'notify started', 'connect total']) {
    assert.ok(text.includes(phase), `missing phase ${phase}: ${text}`);
  }
  assert.ok(lines.every((line) => /^BLE [a-z ()]+:? ?\d* ?(ms)?/.test(line)));
  assert.equal(text.includes(ADDRESS), false);
  assert.equal(text.includes('dev_'), false);
  await transport.close();
});

test('a throwing debug logger never affects a request', async () => {
  const fake = new FakeBluez();
  const transport = makeTransport(fake, {}, { log: () => { throw new Error('log failed'); } });
  assert.equal((await transport.refresh()).available, true);
  await transport.close();
});

test('a cold connect reads the BlueZ object tree only four times', async () => {
  const fake = new FakeBluez();
  const transport = makeTransport(fake);
  await transport.refresh();
  // initial, the scan that sees the target, the pre-Connect recheck, services resolved.
  assert.equal(fake.managedObjectReads, 4);
  await transport.close();
});

test('discovery ends as soon as the target signals, not at the next poll', async () => {
  const fake = new FakeBluez();
  fake.discoverAfterMs = 60;
  const transport = makeTransport(fake, { discoveryPollMs: 2000, scanTimeoutMs: 4000 });
  const startedAt = Date.now();
  await transport.refresh();
  assert.ok(Date.now() - startedAt < 1000, 'waited for a poll instead of the signal');
  assert.equal(fake.calls.stops, 1);
  await transport.close();
});

test('services resolution wakes on the ServicesResolved signal instead of the poll', async () => {
  const fake = new FakeBluez();
  fake.servicesDelayMs = 40;
  const lines = [];
  const transport = makeTransport(fake, { connectTimeoutMs: 2000 }, { log: (line) => lines.push(line) });
  await transport.refresh();
  const line = lines.find((entry) => entry.startsWith('BLE services resolved'));
  const elapsed = Number(/(\d+) ms/.exec(line)[1]);
  assert.ok(elapsed < 200, `services took ${elapsed} ms, expected the signal (about 40 ms) not the 250 ms poll`);
  await transport.close();
});

test('a fast Connect abort is retried once and the command succeeds', async () => {
  const fake = new FakeBluez();
  fake.connectErrors = [new DBusError('org.bluez.Error.Failed', 'Software caused connection abort')];
  const transport = makeTransport(fake, { connectRetryDelayMs: 0 });
  const result = await transport.command({ on: true });
  assert.equal(result.on, true);
  assert.equal(fake.calls.connects, 2);
  assert.equal(fake.calls.disconnects, 1, 'only the idle disconnect after the command; the failed Connect needs none');
  await transport.close();
});

test('a Connect abort that repeats fails after the single retry', async () => {
  const fake = new FakeBluez();
  fake.connectErrors = [
    new DBusError('org.bluez.Error.Failed', 'le-connection-abort-by-local'),
    new DBusError('org.bluez.Error.Failed', 'le-connection-abort-by-local'),
    new DBusError('org.bluez.Error.Failed', 'le-connection-abort-by-local'),
  ];
  const transport = makeTransport(fake, { connectRetryDelayMs: 0 });
  await assert.rejects(transport.command({ on: true }));
  assert.equal(fake.calls.connects, 2);
  assert.equal(fake.calls.writes.length, 0);
  await transport.close();
});

test('other Connect failures and short request budgets are not retried', async () => {
  const other = new FakeBluez();
  other.connectErrors = [new DBusError('org.bluez.Error.Failed', 'Operation already in progress')];
  const first = makeTransport(other, { connectRetryDelayMs: 0 });
  await assert.rejects(first.command({ on: true }));
  assert.equal(other.calls.connects, 1);
  await first.close();

  const tight = new FakeBluez();
  tight.connectErrors = [new DBusError('org.bluez.Error.Failed', 'Software caused connection abort')];
  const second = makeTransport(tight, { connectRetryDelayMs: 0, operationTimeoutMs: 1400 });
  await assert.rejects(second.command({ on: true }));
  assert.equal(tight.calls.connects, 1);
  await second.close();
});
