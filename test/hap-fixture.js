'use strict';

const register = require('../index');

const TEST_ADDRESS = 'AA:BB:CC:DD:EE:FF';

const C = {
  Name: 'Name',
  Manufacturer: 'Manufacturer',
  Model: 'Model',
  SerialNumber: 'SerialNumber',
  On: 'On',
  Brightness: 'Brightness',
  StatusActive: 'StatusActive',
  StatusFault: Object.assign('StatusFault', { NO_FAULT: 0, GENERAL_FAULT: 1 }),
};

class FakeCharacteristic {
  constructor(type) {
    this.type = type;
    this.getter = null;
    this.setter = null;
    this.props = null;
  }

  onGet(handler) { this.getter = handler; return this; }
  onSet(handler) { this.setter = handler; return this; }
  setProps(props) { this.props = props; return this; }
}

class FakeService {
  constructor(name = '') {
    this.name = name;
    this.characteristics = new Map();
    this.values = new Map();
  }

  setCharacteristic(type, value) {
    this.values.set(type, value);
    return this;
  }

  getCharacteristic(type) {
    if (!this.characteristics.has(type)) {
      this.characteristics.set(type, new FakeCharacteristic(type));
    }
    return this.characteristics.get(type);
  }

  testCharacteristic(type) {
    return this.characteristics.has(type);
  }

  removeCharacteristic(characteristic) {
    this.characteristics.delete(characteristic.type);
    this.values.delete(characteristic.type);
    return this;
  }

  addOptionalCharacteristic(type) {
    this.getCharacteristic(type);
  }

  updateCharacteristic(type, value) {
    this.values.set(type, value);
    return this;
  }
}

class FakeLightbulb extends FakeService {}
class FakeAccessoryInformation extends FakeService {}

class FakePlatformAccessory {
  constructor(displayName, UUID) {
    this.displayName = displayName;
    this.UUID = UUID;
    this.services = [];
    this.context = {};
  }

  getService(ServiceType) {
    return this.services.find((service) => service instanceof ServiceType) || null;
  }

  addService(ServiceType, name = '') {
    const service = new ServiceType(name);
    this.services.push(service);
    return service;
  }
}

function createApi() {
  const listeners = new Map();
  return {
    registered: null,
    registeredAccessories: [],
    updatedAccessories: [],
    unregisteredAccessories: [],
    on(event, handler) {
      const handlers = listeners.get(event) || [];
      handlers.push(handler);
      listeners.set(event, handlers);
    },
    emit(event) {
      for (const handler of listeners.get(event) || []) handler();
    },
    registerPlatform(...args) { this.registered = args; },
    registerPlatformAccessories(_plugin, _platform, accessories) {
      this.registeredAccessories.push(...accessories);
    },
    updatePlatformAccessories(accessories) { this.updatedAccessories.push(...accessories); },
    unregisterPlatformAccessories(_plugin, _platform, accessories) {
      this.unregisteredAccessories.push(...accessories);
    },
    platformAccessory: FakePlatformAccessory,
    hap: {
      Service: { Lightbulb: FakeLightbulb, AccessoryInformation: FakeAccessoryInformation },
      Characteristic: C,
      Categories: { LIGHTBULB: 5 },
      uuid: { generate: (value) => `uuid:${value}` },
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
      HapStatusError: class HapStatusError extends Error {
        constructor(status) { super(`HAP ${status}`); this.status = status; }
      },
    },
  };
}

function lightSnapshot(overrides = {}) {
  return {
    id: 'lights-main',
    available: true,
    on: true,
    brightness: 42,
    mode: 'preset',
    observed_at: new Date().toISOString(),
    ...overrides,
  };
}

function createTransport(initialSnapshot = lightSnapshot(), hooks = {}) {
  let current = clone(initialSnapshot);
  const calls = [];
  const transport = {
    calls,
    getCurrent: () => clone(current),
    setCurrent(value) { current = clone(value); },
    async getLight() {
      calls.push({ method: 'getLight' });
      if (hooks.getLight) return clone(await hooks.getLight(current));
      return clone(current);
    },
    async refresh(options = {}) {
      calls.push({ method: 'refresh' });
      if (hooks.refresh) current = clone(await hooks.refresh(current, options));
      return clone(current);
    },
    async command(command, options = {}) {
      calls.push({ method: 'command', command: clone(command) });
      if (hooks.command) {
        const result = await hooks.command(
          clone(command),
          current,
          (next) => { current = clone(next); },
          options,
        );
        if (result !== undefined) return clone(result);
      } else if (Object.hasOwn(command, 'on')) {
        current = { ...current, on: command.on, observed_at: new Date().toISOString() };
      } else if (Object.hasOwn(command, 'brightness')) {
        current = {
          ...current,
          on: true,
          mode: 'preset',
          brightness: command.brightness,
          observed_at: new Date().toISOString(),
        };
      }
      return clone(current);
    },
    async close() { calls.push({ method: 'close' }); },
  };
  return transport;
}

function createHarness({
  config = {},
  snapshot = lightSnapshot(),
  transport = createTransport(snapshot),
  createTransport: factory,
  restored = [],
  state = null,
  now = Date.now,
  deliveryBackoffMs = 5,
  deliveryTimeoutMs,
  scanResults = [],
  createScanner,
  log = { warn() {} },
} = {}) {
  const api = createApi();
  register(api);
  const factoryCalls = [];
  const create = factory || ((value) => {
    factoryCalls.push(value);
    return transport;
  });
  const platform = new api.registered[2](
    log,
    {
      enabled: true,
      id: 'lights-main',
      address: TEST_ADDRESS,
      ...config,
    },
    api,
    {
      createTransport: create,
      createScanner: createScanner || (() => createFakeScanner(scanResults)),
      now,
      deliveryBackoffMs,
      deliveryTimeoutMs,
    },
  );
  for (const accessory of restored) platform.configureAccessory(accessory);
  if (state) {
    // A light whose last confirmed state was kept by an earlier run.
    const remembered = new FakePlatformAccessory('Hello Fairy', api.hap.uuid.generate('homebridge-hello-fairy:lights-main'));
    remembered.context.helloFairy = {
      plugin: 'homebridge-hello-fairy', id: 'lights-main', address: TEST_ADDRESS, state,
    };
    platform.configureAccessory(remembered);
  }
  api.emit('didFinishLaunching');

  const uuid = api.hap.uuid.generate('homebridge-hello-fairy:lights-main');
  const accessory = platform.cachedAccessories.get(uuid) || null;
  const handler = platform.handlers.get(uuid) || null;
  return { accessory, api, factoryCalls, handler, platform, transport };
}

function createFakeScanner(results = []) {
  const scanner = {
    calls: [],
    results,
    async scan(options) {
      scanner.calls.push(options);
      return clone(scanner.results);
    },
  };
  return scanner;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

module.exports = {
  C,
  TEST_ADDRESS,
  FakePlatformAccessory,
  createApi,
  createFakeScanner,
  createHarness,
  createTransport,
  lightSnapshot,
};
