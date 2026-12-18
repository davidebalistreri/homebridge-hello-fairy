'use strict';

const { DEFAULT_NAME, HelloFairyAccessory, createTransport } = require('./accessory');

const PLUGIN_NAME = 'homebridge-hello-fairy';
const PLATFORM_NAME = 'HelloFairy';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BLE_ADDRESS_PATTERN = /^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const ADAPTER_PATTERN = /^(?:hci[0-9]+|\/org\/bluez\/hci[0-9]+)$/i;

class HelloFairyPlatform {
  constructor(log, config, api, dependencies = {}) {
    this.log = typeof log === 'function' ? log : () => {};
    this.configError = null;
    try {
      this.config = validatePlatformConfig(config);
    } catch (error) {
      // An invalid config must not crash Homebridge or drop cached accessories.
      this.configError = error;
      this.config = { enabled: false, brightnessEnabled: false };
      logError(log, `Invalid configuration, plugin not started: ${error.message}`);
    }
    this.api = api;
    this.dependencies = dependencies;
    this.cachedAccessories = new Map();
    this.handlers = new Map();
    this.ready = Promise.resolve();
    this.closed = false;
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
    this.discoverAccessory();
  }

  discoverAccessory() {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${this.config.id}`);
    let accessory = this.cachedAccessories.get(uuid);
    const isNew = !accessory;
    if (!accessory) accessory = new this.api.platformAccessory(DEFAULT_NAME, uuid);

    accessory.category = this.api.hap.Categories.LIGHTBULB;
    accessory.context = accessory.context || {};
    const previous = accessory.context.helloFairy || {};
    accessory.context.helloFairy = {
      plugin: PLUGIN_NAME,
      id: this.config.id,
      ...(typeof previous.deviceName === 'string' ? { deviceName: previous.deviceName } : {}),
    };

    const handler = new HelloFairyAccessory(
      this.log,
      this.config,
      this.api,
      { ...this.dependencies, createTransport: this.dependencies.createTransport || createTransport, accessory }
    );
    this.handlers.set(uuid, handler);
    this.cachedAccessories.set(uuid, accessory);

    const publish = () => {
      if (this.closed || this.handlers.get(uuid) !== handler) return;
      if (isNew) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
      handler.registered = true;
    };
    // A new accessory is published with the name reported by the controller, so
    // HomeKit sees it from the start; the default name is only a fallback.
    if (isNew && handler.canResolveDeviceName()) {
      this.ready = handler.resolveDeviceName().then(publish, publish);
    } else {
      publish();
    }

    const stale = [...this.cachedAccessories.values()].filter((candidate) => (
      candidate.UUID !== uuid
      && candidate.context?.helloFairy?.plugin === PLUGIN_NAME
    ));
    this.unregisterOwnedAccessories(stale);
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

  const id = typeof config.id === 'string' ? config.id.trim() : '';
  const address = typeof config.address === 'string' ? config.address.trim() : '';
  if (!DEVICE_ID_PATTERN.test(id) || !BLE_ADDRESS_PATTERN.test(address)) {
    throw new TypeError('Hello Fairy requires a valid id and BLE address');
  }

  const busAddress = optionalString(config.busAddress, 'busAddress');
  const adapter = optionalString(config.adapter, 'adapter');
  if (busAddress && !busAddress.startsWith('unix:')) {
    throw new TypeError('busAddress must be a D-Bus address beginning with unix:');
  }
  if (adapter && !ADAPTER_PATTERN.test(adapter)) {
    throw new TypeError('adapter must be hciN or /org/bluez/hciN');
  }
  return {
    enabled,
    id,
    address,
    brightnessEnabled: config.brightnessEnabled === true,
    ...(busAddress ? { busAddress } : {}),
    ...(adapter ? { adapter } : {}),
  };
}

function logError(log, message) {
  if (log && typeof log.error === 'function') log.error(message);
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
  HelloFairyPlatform,
  validatePlatformConfig,
};
