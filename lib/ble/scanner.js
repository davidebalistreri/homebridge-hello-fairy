'use strict';

const {
  BleTransportError,
  deviceNameFrom,
  normalizeAdapter,
  normalizeAddress,
  property,
} = require('./transport');

const BLUEZ = 'org.bluez';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const HELLO_FAIRY_NAME = /^hello\s*fairy\b/i;
const CALL_TIMEOUT_MS = 3000;
const DEFAULT_SCAN_MS = 10000;
const MAX_SCAN_MS = 30000;

// Discovery is observation only: it starts a bounded LE scan and reads the BlueZ
// object tree. It never connects, pairs or writes to any device. Hello Fairy
// controllers are recognised by their advertised name, because their GATT
// service UUID is a generic serial profile shared with unrelated products.
class HelloFairyScanner {
  constructor(config = {}, dependencies = {}) {
    this.busAddress = config.busAddress ? String(config.busAddress) : null;
    this.adapterPath = normalizeAdapter(config.adapter);
    this.dependencies = dependencies;
    this.active = null;
  }

  scan(options = {}) {
    if (this.active) return this.active;
    const durationMs = boundedDuration(options.durationMs);
    this.active = this._scan(durationMs, options.signal || null).finally(() => {
      this.active = null;
    });
    return this.active;
  }

  async _scan(durationMs, signal) {
    const dbus = this._getDbus();
    const bus = this.busAddress
      ? dbus.sessionBus({ busAddress: this.busAddress, authMethods: ['EXTERNAL'] })
      : dbus.systemBus({ authMethods: ['EXTERNAL'] });
    const onBusError = () => {};
    if (typeof bus.on === 'function') bus.on('error', onBusError);
    let adapter = null;
    let discovering = false;
    try {
      const root = await withTimeout(bus.getProxyObject(BLUEZ, '/'), 'opening the BlueZ object manager');
      const manager = root.getInterface(OBJECT_MANAGER);
      const before = await withTimeout(manager.GetManagedObjects(), 'reading the BlueZ object tree');
      if (!before[this.adapterPath] || !before[this.adapterPath][ADAPTER]) {
        throw new BleTransportError(`configured BlueZ adapter ${this.adapterPath} is unavailable`);
      }
      const adapterObject = await withTimeout(bus.getProxyObject(BLUEZ, this.adapterPath), 'opening the BlueZ adapter');
      adapter = adapterObject.getInterface(ADAPTER);
      await withTimeout(
        adapter.SetDiscoveryFilter({ Transport: new dbus.Variant('s', 'le') }),
        'setting the LE discovery filter',
      );
      await withTimeout(adapter.StartDiscovery(), 'starting BLE discovery');
      discovering = true;
      await sleep(durationMs, signal);
      const after = await withTimeout(manager.GetManagedObjects(), 'reading discovered BLE devices');
      return helloFairyDevices(after, this.adapterPath);
    } finally {
      if (discovering && adapter) {
        await withTimeout(adapter.StopDiscovery(), 'stopping BLE discovery').catch(() => {});
      }
      try {
        bus.disconnect();
      } catch (_) {
        // The bus may already be closed.
      }
      if (typeof bus.removeListener === 'function') bus.removeListener('error', onBusError);
    }
  }

  _getDbus() {
    if (this.dependencies.dbusNext) return this.dependencies.dbusNext;
    try {
      return require('@particle/dbus-next');
    } catch (error) {
      throw new BleTransportError('@particle/dbus-next v0.11.4 is required for BLE discovery', { cause: error });
    }
  }
}

function helloFairyDevices(objects, adapterPath) {
  const prefix = `${adapterPath}/dev_`;
  const devices = [];
  for (const [path, interfaces] of Object.entries(objects || {})) {
    if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) continue;
    const properties = interfaces && interfaces[DEVICE];
    if (!properties) continue;
    const name = deviceNameFrom(properties);
    if (!name || !HELLO_FAIRY_NAME.test(name)) continue;
    let address;
    try {
      address = normalizeAddress(String(property(properties, 'Address') || ''));
    } catch (_) {
      continue;
    }
    const rssi = property(properties, 'RSSI');
    devices.push({
      address,
      name,
      rssi: Number.isInteger(rssi) ? rssi : null,
    });
  }
  return devices.sort((a, b) => a.address.localeCompare(b.address));
}

function boundedDuration(value) {
  if (value === undefined || value === null) return DEFAULT_SCAN_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SCAN_MS) {
    throw new TypeError(`durationMs must be an integer in [1, ${MAX_SCAN_MS}]`);
  }
  return value;
}

function withTimeout(promise, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BleTransportError(`timed out while ${label}`)), CALL_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function sleep(milliseconds, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function createScanner(config, dependencies) {
  return new HelloFairyScanner(config, dependencies);
}

module.exports = {
  DEFAULT_SCAN_MS,
  HELLO_FAIRY_NAME,
  HelloFairyScanner,
  createScanner,
  helloFairyDevices,
};
