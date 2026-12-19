'use strict';

const {
  DEFAULT_NAME,
  HelloFairyAccessory,
  createScanner,
  createTransport,
  sanitizeName,
} = require('./accessory');

const PLUGIN_NAME = 'homebridge-hello-fairy';
const PLATFORM_NAME = 'HelloFairy';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BLE_ADDRESS_PATTERN = /^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const ADAPTER_PATTERN = /^(?:hci[0-9]+|\/org\/bluez\/hci[0-9]+)$/i;
const DISCOVERY_MODES = ['all', 'allowlist', 'off'];
const SCAN_DURATION_MS = 10000;
const MAX_INTERVAL_MINUTES = 1440;
const DEFAULT_REFRESH_MINUTES = 60;
const MIN_REFRESH_MINUTES = 15;

class HelloFairyPlatform {
  constructor(log, config, api, dependencies = {}) {
    this.log = typeof log === 'function' ? log : () => {};
    this.rawLog = log;
    this.configError = null;
    try {
      this.config = validatePlatformConfig(config);
    } catch (error) {
      // An invalid config must not crash Homebridge or drop cached accessories.
      this.configError = error;
      this.config = { enabled: false, brightnessEnabled: false };
      logAt(log, 'error', `Invalid configuration, plugin not started: ${error.message}`);
    }
    this.api = api;
    this.dependencies = dependencies;
    this.cachedAccessories = new Map();
    this.handlers = new Map();
    this.reportedOutsideAllowlist = new Set();
    this.ready = Promise.resolve();
    this.closed = false;
    this.closeController = new AbortController();
    this.discoveryTimer = null;
    this.scanner = null;
    api.on('didFinishLaunching', () => this.didFinishLaunching());
    api.on('shutdown', () => this.close());
  }

  configureAccessory(accessory) {
    if (accessory && typeof accessory.UUID === 'string') {
      this.cachedAccessories.set(accessory.UUID, accessory);
    }
  }

  didFinishLaunching() {
    if (this.configError) return;
    if (!this.config.enabled) {
      this.unregisterOwnedAccessories([...this.cachedAccessories.values()]);
      return;
    }

    const wanted = new Set();
    for (const device of this.config.devices) {
      if (!device.enabled) continue;
      wanted.add(this.ensureAccessory(device, null));
    }
    // Lights known from an earlier run (found by a scan, or removed from the device
    // list) are kept from the Homebridge cache, so they work after a restart without
    // scanning again and keep their HomeKit identity.
    for (const accessory of [...this.cachedAccessories.values()]) {
      const context = accessory.context?.helloFairy;
      if (context?.plugin !== PLUGIN_NAME || wanted.has(accessory.UUID)) continue;
      if (!isValidAddress(context.address) || context.id !== addressId(context.address.toUpperCase())) continue;
      if (!this.acceptsDiscovered(context.address)) continue;
      wanted.add(this.ensureAccessory(this.discoveredDevice(context.address), null));
    }
    const stale = [...this.cachedAccessories.values()].filter((candidate) => (
      !wanted.has(candidate.UUID) && candidate.context?.helloFairy?.plugin === PLUGIN_NAME
    ));
    this.unregisterOwnedAccessories(stale);

    if (this.config.discovery !== 'off') {
      this.ready = this.ready.then(() => this.discover());
      const minutes = this.config.discoveryIntervalMinutes;
      if (minutes > 0) {
        this.discoveryTimer = setInterval(() => {
          this.ready = this.ready.then(() => this.discover());
        }, minutes * 60000);
        if (typeof this.discoveryTimer.unref === 'function') this.discoveryTimer.unref();
      }
    }
  }

  ensureAccessory(device, scannedName) {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${device.id}`);
    const existing = this.handlers.get(uuid);
    if (existing) {
      if (scannedName) existing.setDeviceName(scannedName);
      return uuid;
    }

    let accessory = this.cachedAccessories.get(uuid);
    const isNew = !accessory;
    if (!accessory) accessory = new this.api.platformAccessory(DEFAULT_NAME, uuid);

    accessory.category = this.api.hap.Categories.LIGHTBULB;
    accessory.context = accessory.context || {};
    const previous = accessory.context.helloFairy || {};
    accessory.context.helloFairy = {
      plugin: PLUGIN_NAME,
      id: device.id,
      address: device.address,
      ...(device.discovered ? { discovered: true } : {}),
      ...(typeof previous.deviceName === 'string' ? { deviceName: previous.deviceName } : {}),
      ...(previous.state && typeof previous.state === 'object' ? { state: previous.state } : {}),
    };

    const handler = new HelloFairyAccessory(
      this.log,
      this.transportConfig(device),
      this.api,
      {
        ...this.dependencies,
        createTransport: this.dependencies.createTransport || createTransport,
        refreshIntervalMs: this.config.refreshMinutes * 60000,
        accessory,
        configuredName: device.name,
      }
    );
    if (scannedName) handler.setDeviceName(scannedName);
    this.handlers.set(uuid, handler);
    this.cachedAccessories.set(uuid, accessory);

    const publish = () => {
      if (this.closed || this.handlers.get(uuid) !== handler) return;
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        logAt(this.rawLog, 'info', `Added ${accessory.displayName} (${device.address})`);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
      handler.registered = true;
    };
    // Publishing never connects: the name is the configured or scanned one, or
    // the default until a scan reports the advertised name.
    publish();
    return uuid;
  }

  async discover() {
    if (this.closed || this.config.discovery === 'off') return [];
    let found;
    try {
      if (!this.scanner) {
        const factory = this.dependencies.createScanner || createScanner;
        this.scanner = factory({ busAddress: this.config.busAddress, adapter: this.config.adapter });
      }
      found = await this.scanner.scan({
        durationMs: this.dependencies.scanDurationMs || SCAN_DURATION_MS,
        signal: this.closeController.signal,
      });
    } catch (error) {
      logAt(this.rawLog, 'warn', `Bluetooth discovery failed: ${error.message}`);
      return [];
    }
    if (this.closed) return [];

    const added = [];
    for (const result of found) {
      if (!isValidAddress(result.address)) continue;
      const address = result.address.toUpperCase();
      const configured = this.configuredDevice(address);
      if (configured) {
        if (configured.enabled) this.ensureAccessory(configured, result.name);
        continue;
      }
      if (this.config.discovery === 'allowlist') {
        if (!this.reportedOutsideAllowlist.has(address)) {
          this.reportedOutsideAllowlist.add(address);
          logAt(this.rawLog, 'info', `Found ${result.name} (${address}), not in the device list: ignored`);
        }
        continue;
      }
      if (this.config.minRssi !== null && (result.rssi === null || result.rssi < this.config.minRssi)) continue;
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${addressId(address)}`);
      const known = this.handlers.has(uuid);
      this.ensureAccessory(this.discoveredDevice(address), result.name);
      if (!known) added.push(address);
    }
    return added;
  }

  acceptsDiscovered(address) {
    const configured = this.configuredDevice(address);
    if (configured) return configured.enabled;
    return this.config.discovery === 'all';
  }

  configuredDevice(address) {
    const normalized = address.toUpperCase();
    return this.config.devices.find((device) => device.address === normalized) || null;
  }

  discoveredDevice(address) {
    const normalized = address.toUpperCase();
    return {
      id: addressId(normalized),
      address: normalized,
      enabled: true,
      brightnessEnabled: false,
      discovered: true,
    };
  }

  transportConfig(device) {
    return {
      enabled: true,
      id: device.id,
      address: device.address,
      brightnessEnabled: device.brightnessEnabled,
      idleDisconnectMs: this.config.keepConnectedSeconds * 1000,
      ...(this.config.busAddress ? { busAddress: this.config.busAddress } : {}),
      ...(this.config.adapter ? { adapter: this.config.adapter } : {}),
    };
  }

  unregisterOwnedAccessories(accessories) {
    const owned = accessories.filter((candidate) => candidate.context?.helloFairy?.plugin === PLUGIN_NAME);
    if (owned.length === 0) return;
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, owned);
    for (const accessory of owned) {
      const handler = this.handlers.get(accessory.UUID);
      if (handler) void handler.close();
      this.cachedAccessories.delete(accessory.UUID);
      this.handlers.delete(accessory.UUID);
    }
  }

  close() {
    this.closed = true;
    this.closeController.abort();
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    const closing = [...this.handlers.values()].map((handler) => handler.close());
    this.handlers.clear();
    return Promise.all(closing);
  }
}

function validatePlatformConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Hello Fairy platform config is required');
  }
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
    throw new TypeError('enabled must be a boolean');
  }
  if (config.brightnessEnabled !== undefined && typeof config.brightnessEnabled !== 'boolean') {
    throw new TypeError('brightnessEnabled must be a boolean');
  }

  const enabled = config.enabled === true;
  if (!enabled) return { enabled: false, brightnessEnabled: false };

  const busAddress = optionalString(config.busAddress, 'busAddress');
  const adapter = optionalString(config.adapter, 'adapter');
  if (busAddress && !busAddress.startsWith('unix:')) {
    throw new TypeError('busAddress must be a D-Bus address beginning with unix:');
  }
  if (adapter && !ADAPTER_PATTERN.test(adapter)) {
    throw new TypeError('adapter must be hciN or /org/bluez/hciN');
  }

  const discovery = config.discovery === undefined ? 'all' : config.discovery;
  if (!DISCOVERY_MODES.includes(discovery)) {
    throw new TypeError(`discovery must be one of ${DISCOVERY_MODES.join(', ')}`);
  }
  const discoveryIntervalMinutes = config.discoveryIntervalMinutes === undefined ? 0 : config.discoveryIntervalMinutes;
  if (!Number.isInteger(discoveryIntervalMinutes) || discoveryIntervalMinutes < 0
      || discoveryIntervalMinutes > MAX_INTERVAL_MINUTES) {
    throw new TypeError(`discoveryIntervalMinutes must be an integer in [0, ${MAX_INTERVAL_MINUTES}]`);
  }
  const keepConnectedSeconds = config.keepConnectedSeconds === undefined ? 60 : config.keepConnectedSeconds;
  if (!Number.isInteger(keepConnectedSeconds) || keepConnectedSeconds < 0 || keepConnectedSeconds > 600) {
    throw new TypeError('keepConnectedSeconds must be an integer in [0, 600]');
  }
  // 0 turns the periodic check off; otherwise it is kept within a sensible range.
  const rawRefresh = config.refreshMinutes === undefined || config.refreshMinutes === null
    ? DEFAULT_REFRESH_MINUTES : config.refreshMinutes;
  if (typeof rawRefresh !== 'number' || !Number.isFinite(rawRefresh)) {
    throw new TypeError('refreshMinutes must be a number');
  }
  const refreshMinutes = rawRefresh <= 0
    ? 0
    : Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_REFRESH_MINUTES, Math.round(rawRefresh)));
  const minRssi = config.minRssi === undefined || config.minRssi === null ? null : config.minRssi;
  if (minRssi !== null && (!Number.isInteger(minRssi) || minRssi < -120 || minRssi > 0)) {
    throw new TypeError('minRssi must be an integer in [-120, 0]');
  }

  const devices = [];
  // The single-device fields of 0.1 remain supported and keep their stable id.
  if (config.address !== undefined || config.id !== undefined) {
    const id = typeof config.id === 'string' ? config.id.trim() : '';
    const address = typeof config.address === 'string' ? config.address.trim() : '';
    if (!DEVICE_ID_PATTERN.test(id) || !BLE_ADDRESS_PATTERN.test(address)) {
      throw new TypeError('Hello Fairy requires a valid id and BLE address');
    }
    devices.push({
      id,
      address: address.toUpperCase(),
      enabled: true,
      brightnessEnabled: config.brightnessEnabled === true,
    });
  }
  if (config.devices !== undefined) {
    if (!Array.isArray(config.devices)) throw new TypeError('devices must be a list');
    config.devices.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TypeError(`devices[${index}] must be an object`);
      }
      const address = typeof entry.address === 'string' ? entry.address.trim() : '';
      if (!BLE_ADDRESS_PATTERN.test(address)) throw new TypeError(`devices[${index}].address must be a BLE address`);
      for (const key of ['enabled', 'brightnessEnabled']) {
        if (entry[key] !== undefined && typeof entry[key] !== 'boolean') {
          throw new TypeError(`devices[${index}].${key} must be a boolean`);
        }
      }
      const name = optionalString(entry.name, `devices[${index}].name`);
      if (name && !sanitizeName(name)) throw new TypeError(`devices[${index}].name must contain a letter or digit`);
      devices.push({
        id: addressId(address),
        address: address.toUpperCase(),
        enabled: entry.enabled !== false,
        brightnessEnabled: entry.brightnessEnabled === true,
        ...(name ? { name: sanitizeName(name) } : {}),
      });
    });
  }
  const addresses = devices.map((device) => device.address);
  if (new Set(addresses).size !== addresses.length) {
    throw new TypeError('each BLE address may appear only once');
  }

  return {
    enabled,
    discovery,
    discoveryIntervalMinutes,
    minRssi,
    keepConnectedSeconds,
    refreshMinutes,
    devices,
    ...(busAddress ? { busAddress } : {}),
    ...(adapter ? { adapter } : {}),
  };
}

function addressId(address) {
  return `ble-${address.replace(/:/g, '').toLowerCase()}`;
}

function isValidAddress(value) {
  return typeof value === 'string' && BLE_ADDRESS_PATTERN.test(value);
}

function logAt(log, level, message) {
  if (log && typeof log[level] === 'function') log[level](message);
  else if (typeof log === 'function') log(message);
}

function optionalString(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string when specified`);
  }
  return value.trim();
}

module.exports = {
  BLE_ADDRESS_PATTERN,
  ADAPTER_PATTERN,
  DEVICE_ID_PATTERN,
  DISCOVERY_MODES,
  HelloFairyPlatform,
  addressId,
  validatePlatformConfig,
};
