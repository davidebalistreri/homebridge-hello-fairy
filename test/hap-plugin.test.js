'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { HAP_OPERATION_TIMEOUT_MS, REFRESH_COOLDOWN_MS, sanitizeName } = require('../lib/accessory');
const register = require('../index');
const { validatePlatformConfig } = require('../lib/platform');

const OTHER_ADDRESS = '11:22:33:44:55:66';
const THIRD_ADDRESS = '77:88:99:AA:00:11';
const {
  C,
  FakePlatformAccessory,
  TEST_ADDRESS,
  createApi,
  createFakeScanner,
  createHarness,
  createTransport,
  lightSnapshot,
} = require('./hap-fixture');

test('Config UI schema alias matches registered Homebridge platform name', () => {
  const schema = JSON.parse(readFileSync(join(__dirname, '..', 'config.schema.json'), 'utf8'));
  const api = createApi();
  register(api);

  assert.equal(schema.pluginAlias, api.registered[1]);
  assert.deepEqual(schema.schema.properties.platform.enum, [api.registered[1]]);
});

test('HomeKit setter budget stays below the ten-second HomeKit limit', () => {
  assert.equal(HAP_OPERATION_TIMEOUT_MS, 9500);
});

test('dynamic platform registers a stable single light and keeps brightness opt-in', async () => {
  const first = createHarness();
  const renamed = createHarness({ config: { name: 'Ignored legacy name' } });
  await Promise.all([first.handler.ready, renamed.handler.ready]);

  assert.equal(first.api.registered[0], 'homebridge-hello-fairy');
  assert.equal(first.api.registered[1], 'HelloFairy');
  assert.equal(first.api.registered[3], true);
  assert.equal(first.accessory.UUID, 'uuid:homebridge-hello-fairy:lights-main');
  assert.equal(first.accessory.UUID, renamed.accessory.UUID);
  assert.equal(first.accessory.displayName, 'Hello Fairy');
  assert.equal(renamed.accessory.displayName, 'Hello Fairy');
  assert.equal(first.handler.service.constructor.name, 'FakeLightbulb');
  assert.equal(first.handler.service.characteristics.has(C.On), true);
  assert.equal(first.handler.service.characteristics.has(C.Brightness), false);
  assert.equal(first.handler.service.characteristics.has(C.Hue), false);
  assert.equal(first.handler.service.characteristics.has(C.Saturation), false);
  assert.deepEqual(first.factoryCalls[0], {
    enabled: true,
    id: 'lights-main',
    address: TEST_ADDRESS,
    brightnessEnabled: false,
    idleDisconnectMs: 60000,
    refreshIntervalMs: 600000,
  });
});

test('disabling brightness removes its cached characteristic and value', async () => {
  const previouslyEnabled = createHarness({ config: { brightnessEnabled: true } });
  await previouslyEnabled.handler.ready;
  assert.equal(previouslyEnabled.handler.service.characteristics.has(C.Brightness), true);
  assert.equal(previouslyEnabled.handler.service.values.get(C.Brightness), 42);

  const restored = createHarness({
    config: { brightnessEnabled: false },
    restored: [previouslyEnabled.accessory],
  });
  await restored.handler.ready;

  assert.equal(restored.accessory, previouslyEnabled.accessory);
  assert.equal(restored.handler.service.characteristics.has(C.Brightness), false);
  assert.equal(restored.handler.service.values.has(C.Brightness), false);
  assert.equal(restored.handler.service.characteristics.has(C.On), true);

  await previouslyEnabled.platform.close();
  await restored.platform.close();
});

test('disabled platform unregisters only its own cached accessories and creates no transport', () => {
  const api = createApi();
  register(api);
  const owned = new FakePlatformAccessory('Old', 'uuid:old');
  owned.context.helloFairy = { plugin: 'homebridge-hello-fairy', id: 'old' };
  const unrelated = new FakePlatformAccessory('Other', 'uuid:other');
  unrelated.context.otherPlugin = true;
  const createTransportCalls = [];
  const platform = new api.registered[2](
    () => {},
    { enabled: false },
    api,
    { createTransport: (config) => createTransportCalls.push(config) },
  );
  platform.configureAccessory(owned);
  platform.configureAccessory(unrelated);
  api.emit('didFinishLaunching');

  assert.deepEqual(api.unregisteredAccessories, [owned]);
  assert.equal(platform.cachedAccessories.has(unrelated.UUID), true);
  assert.deepEqual(createTransportCalls, []);
});

test('invalid config is logged without crashing or dropping cached accessories', () => {
  const api = createApi();
  register(api);
  const owned = new FakePlatformAccessory('Old', 'uuid:old');
  owned.context.helloFairy = { plugin: 'homebridge-hello-fairy', id: 'old' };
  const errors = [];
  const log = Object.assign(() => {}, { error: (message) => errors.push(message) });
  const createTransportCalls = [];
  const platform = new api.registered[2](
    log,
    { enabled: true, id: 'lamp', name: 'Lamp', address: 'not-a-mac' },
    api,
    { createTransport: (config) => createTransportCalls.push(config) },
  );
  platform.configureAccessory(owned);
  api.emit('didFinishLaunching');

  assert.equal(errors.length, 1);
  assert.match(errors[0], /Invalid configuration/);
  assert.deepEqual(api.unregisteredAccessories, []);
  assert.deepEqual(api.registeredAccessories, []);
  assert.deepEqual(createTransportCalls, []);
});

test('a new accessory is published with the name reported by the controller', async () => {
  const transport = createTransport(lightSnapshot({ on: false }));
  let deviceName = null;
  transport.refresh = async () => {
    transport.calls.push({ method: 'refresh' });
    deviceName = 'Hello Fairy-1A2B';
    return transport.getCurrent();
  };
  transport.getDeviceName = () => deviceName;
  const harness = createHarness({ transport });

  assert.deepEqual(harness.api.registeredAccessories, []);
  await harness.platform.ready;

  assert.deepEqual(harness.api.registeredAccessories, [harness.accessory]);
  assert.equal(harness.accessory.displayName, 'Hello Fairy-1A2B');
  assert.equal(harness.handler.service.values.get(C.Name), 'Hello Fairy-1A2B');
  assert.equal(harness.accessory.context.helloFairy.deviceName, 'Hello Fairy-1A2B');
  assert.deepEqual(transport.calls.filter((call) => call.method === 'command'), []);

  deviceName = 'Renamed on device';
  harness.handler.applySnapshot(transport.getCurrent());
  assert.equal(harness.accessory.displayName, 'Renamed on device');
  assert.deepEqual(harness.api.updatedAccessories, [harness.accessory]);
});

test('an unreachable controller still publishes the accessory with the default name', async () => {
  const transport = createTransport(lightSnapshot());
  transport.refresh = async () => { throw new Error('out of range'); };
  transport.getDeviceName = () => null;
  const harness = createHarness({ transport });
  await harness.platform.ready;

  assert.deepEqual(harness.api.registeredAccessories, [harness.accessory]);
  assert.equal(harness.accessory.displayName, 'Hello Fairy');
});

test('device names are sanitized for HomeKit', () => {
  assert.equal(sanitizeName('  _Hello Fairy #2!  '), 'Hello Fairy 2');
  assert.equal(sanitizeName('\u0000***'), null);
  assert.equal(sanitizeName(42), null);
});

test('config validates BLE identity and defaults brightness to disabled', () => {
  const config = validatePlatformConfig({
    enabled: true,
    id: 'stairs-main',
    address: TEST_ADDRESS.toLowerCase(),
  });
  assert.deepEqual(config.devices, [{
    id: 'stairs-main', address: TEST_ADDRESS, enabled: true, brightnessEnabled: false,
  }]);
  assert.equal(config.discovery, 'all');
  assert.equal(config.discoveryIntervalMinutes, 0);
  assert.equal(config.minRssi, null);
  assert.equal(config.busAddress, undefined);
  assert.equal(config.adapter, undefined);

  const listed = validatePlatformConfig({
    enabled: true,
    discovery: 'allowlist',
    devices: [{ address: TEST_ADDRESS.toLowerCase(), brightnessEnabled: true }, { address: OTHER_ADDRESS, enabled: false }],
  });
  assert.deepEqual(listed.devices, [
    { id: 'ble-aabbccddeeff', address: TEST_ADDRESS, enabled: true, brightnessEnabled: true },
    { id: 'ble-112233445566', address: OTHER_ADDRESS, enabled: false, brightnessEnabled: false },
  ]);

  assert.throws(() => validatePlatformConfig({ enabled: true, id: 'bad/id', address: TEST_ADDRESS }));
  assert.throws(() => validatePlatformConfig({ enabled: true, id: 'lamp', address: 'not-a-mac' }));
  assert.throws(() => validatePlatformConfig({ enabled: true, id: 'lamp', address: TEST_ADDRESS, brightnessEnabled: 'yes' }));
  assert.throws(() => validatePlatformConfig({ enabled: true, id: 'lamp', address: TEST_ADDRESS, busAddress: 'tcp:host=localhost' }));
  assert.throws(() => validatePlatformConfig({ enabled: true, id: 'lamp', address: TEST_ADDRESS, adapter: 'hci' }));
  assert.throws(() => validatePlatformConfig({ enabled: true, discovery: 'everything' }));
  assert.throws(() => validatePlatformConfig({ enabled: true, discoveryIntervalMinutes: -1 }));
  assert.throws(() => validatePlatformConfig({ enabled: true, minRssi: 10 }));
  assert.throws(() => validatePlatformConfig({ enabled: true, devices: [{ address: 'nope' }] }));
  assert.throws(() => validatePlatformConfig({ enabled: true, devices: [{ address: OTHER_ADDRESS, name: '***' }] }));
  assert.throws(() => validatePlatformConfig({ enabled: true, devices: [{ address: OTHER_ADDRESS, name: 42 }] }));
  assert.equal(validatePlatformConfig({ enabled: true, devices: [{ address: OTHER_ADDRESS, name: ' Porch lights ' }] })
    .devices[0].name, 'Porch lights');
  assert.throws(() => validatePlatformConfig({ enabled: true, devices: [{ address: OTHER_ADDRESS, enabled: 'no' }] }));
  assert.throws(() => validatePlatformConfig({
    enabled: true, devices: [{ address: OTHER_ADDRESS }, { address: OTHER_ADDRESS.toLowerCase() }],
  }));
});

function discoveryHarness({ config = {}, scanResults = [], restored = [] } = {}) {
  const api = createApi();
  register(api);
  const transports = [];
  const scanner = createFakeScanner(scanResults);
  const info = [];
  const log = Object.assign(() => {}, { info: (message) => info.push(message), warn() {}, error() {} });
  const platform = new api.registered[2](
    log,
    { enabled: true, ...config },
    api,
    {
      createTransport: (transportConfig) => {
        const transport = createTransport(lightSnapshot({ id: transportConfig.id }));
        transport.config = transportConfig;
        transports.push(transport);
        return transport;
      },
      createScanner: () => scanner,
    },
  );
  for (const accessory of restored) platform.configureAccessory(accessory);
  api.emit('didFinishLaunching');
  return { api, info, platform, scanner, transports };
}

test('connection and refresh timing options are validated', () => {
  const defaults = validatePlatformConfig({ enabled: true });
  assert.equal(defaults.keepConnectedSeconds, 60);
  assert.equal(defaults.refreshMinutes, 10);
  const custom = validatePlatformConfig({ enabled: true, keepConnectedSeconds: 0, refreshMinutes: 0 });
  assert.equal(custom.keepConnectedSeconds, 0);
  assert.equal(custom.refreshMinutes, 0);
  assert.throws(() => validatePlatformConfig({ enabled: true, keepConnectedSeconds: 601 }), /keepConnectedSeconds/);
  assert.throws(() => validatePlatformConfig({ enabled: true, refreshMinutes: -1 }), /refreshMinutes/);
});

test('discovery publishes every Hello Fairy found with its advertised name, without connecting', async () => {
  const { api, platform, scanner, transports } = discoveryHarness({
    scanResults: [{ address: OTHER_ADDRESS, name: 'Hello Fairy-5566', rssi: -60 }],
  });
  await platform.ready;

  assert.equal(scanner.calls.length, 1);
  assert.equal(api.registeredAccessories.length, 1);
  const [accessory] = api.registeredAccessories;
  assert.equal(accessory.UUID, 'uuid:homebridge-hello-fairy:ble-112233445566');
  assert.equal(accessory.displayName, 'Hello Fairy-5566');
  assert.deepEqual(accessory.context.helloFairy, {
    plugin: 'homebridge-hello-fairy',
    id: 'ble-112233445566',
    address: OTHER_ADDRESS,
    discovered: true,
    deviceName: 'Hello Fairy-5566',
  });
  assert.equal(transports.length, 1);
  assert.equal(transports[0].config.brightnessEnabled, false);
  assert.deepEqual(transports[0].calls.filter((call) => call.method !== 'getLight'), []);

  await platform.discover();
  assert.equal(api.registeredAccessories.length, 1, 'a known light is not added twice');
});

test('a configured name replaces the advertised name and needs no connection', async () => {
  const { api, platform, transports } = discoveryHarness({
    config: { devices: [{ address: TEST_ADDRESS, name: '  Porch lights ' }] },
    scanResults: [{ address: TEST_ADDRESS, name: 'Hello Fairy-EEFF', rssi: -60 }],
  });
  assert.equal(api.registeredAccessories.length, 1, 'published at once with the configured name');
  await platform.ready;

  const [accessory] = api.registeredAccessories;
  assert.equal(accessory.displayName, 'Porch lights');
  assert.equal(accessory.context.helloFairy.deviceName, 'Hello Fairy-EEFF');
  const handler = platform.handlers.get(accessory.UUID);
  assert.equal(handler.service.values.get(C.Name), 'Porch lights');
  assert.deepEqual(transports[0].calls.filter((call) => call.method === 'refresh'), []);

  handler.setDeviceName('Hello Fairy-renamed');
  assert.equal(accessory.displayName, 'Porch lights');
});

test('adding a name renames a cached light; removing it restores the device name', async () => {
  const cached = new FakePlatformAccessory('Hello Fairy-EEFF', 'uuid:homebridge-hello-fairy:ble-aabbccddeeff');
  cached.context.helloFairy = {
    plugin: 'homebridge-hello-fairy', id: 'ble-aabbccddeeff', address: TEST_ADDRESS, deviceName: 'Hello Fairy-EEFF',
  };
  const named = discoveryHarness({
    config: { discovery: 'off', devices: [{ address: TEST_ADDRESS, name: 'Porch lights' }] },
    restored: [cached],
  });
  await named.platform.ready;
  assert.equal(cached.displayName, 'Porch lights');
  assert.deepEqual(named.api.updatedAccessories, [cached]);
  await named.platform.close();

  const unnamed = discoveryHarness({
    scanResults: [{ address: TEST_ADDRESS, name: 'Hello Fairy-EEFF', rssi: -60 }],
    restored: [cached],
  });
  await unnamed.platform.ready;
  assert.equal(cached.displayName, 'Hello Fairy-EEFF');
  assert.deepEqual(unnamed.api.unregisteredAccessories, [], 'a light removed from the list keeps its accessory');
});

test('a disabled device is never published and is removed from the cache', async () => {
  const cached = new FakePlatformAccessory('Old', 'uuid:homebridge-hello-fairy:ble-112233445566');
  cached.context.helloFairy = {
    plugin: 'homebridge-hello-fairy', id: 'ble-112233445566', address: OTHER_ADDRESS, discovered: true,
  };
  const { api, platform } = discoveryHarness({
    config: { devices: [{ address: OTHER_ADDRESS, enabled: false }] },
    scanResults: [{ address: OTHER_ADDRESS, name: 'Hello Fairy-5566', rssi: -40 }],
    restored: [cached],
  });
  await platform.ready;

  assert.deepEqual(api.unregisteredAccessories, [cached]);
  assert.deepEqual(api.registeredAccessories, []);
});

test('allowlist mode publishes only listed devices and reports the others once', async () => {
  const { api, info, platform } = discoveryHarness({
    config: { discovery: 'allowlist', devices: [{ address: TEST_ADDRESS }] },
    scanResults: [
      { address: TEST_ADDRESS, name: 'Hello Fairy-EEFF', rssi: -70 },
      { address: OTHER_ADDRESS, name: 'Hello Fairy-5566', rssi: -40 },
    ],
  });
  await platform.ready;
  await platform.discover();

  assert.deepEqual(api.registeredAccessories.map((accessory) => accessory.displayName), ['Hello Fairy-EEFF']);
  assert.equal(info.filter((line) => line.includes(OTHER_ADDRESS)).length, 1);
});

test('minRssi ignores weak discovered lights but never configured ones', async () => {
  const { api, platform } = discoveryHarness({
    config: { minRssi: -75, devices: [{ address: TEST_ADDRESS }] },
    scanResults: [
      { address: TEST_ADDRESS, name: 'Hello Fairy-EEFF', rssi: -90 },
      { address: OTHER_ADDRESS, name: 'Hello Fairy-5566', rssi: -80 },
      { address: THIRD_ADDRESS, name: 'Hello Fairy-9900', rssi: null },
    ],
  });
  await platform.ready;

  assert.deepEqual(api.registeredAccessories.map((accessory) => accessory.context.helloFairy.address), [TEST_ADDRESS]);
});

test('a light found earlier is restored from the cache before scanning; discovery off drops it', async () => {
  const cachedAccessory = () => {
    const accessory = new FakePlatformAccessory('Hello Fairy-5566', 'uuid:homebridge-hello-fairy:ble-112233445566');
    accessory.context.helloFairy = {
      plugin: 'homebridge-hello-fairy', id: 'ble-112233445566', address: OTHER_ADDRESS, discovered: true,
    };
    return accessory;
  };
  const restored = discoveryHarness({ restored: [cachedAccessory()] });
  assert.equal(restored.platform.handlers.size, 1);
  assert.equal(restored.api.updatedAccessories.length, 1);
  await restored.platform.ready;
  assert.deepEqual(restored.api.unregisteredAccessories, []);

  const off = discoveryHarness({ config: { discovery: 'off' }, restored: [cachedAccessory()] });
  await off.platform.ready;
  assert.equal(off.scanner.calls.length, 0);
  assert.equal(off.api.unregisteredAccessories.length, 1);
});

test('a failed scan is logged and keeps configured lights', async () => {
  const api = createApi();
  register(api);
  const warnings = [];
  const platform = new api.registered[2](
    Object.assign(() => {}, { warn: (message) => warnings.push(message), info() {} }),
    { enabled: true, devices: [{ address: TEST_ADDRESS }] },
    api,
    {
      createTransport: () => createTransport(lightSnapshot({ id: 'ble-aabbccddeeff' })),
      createScanner: () => ({ scan: async () => { throw new Error('adapter unavailable'); } }),
    },
  );
  api.emit('didFinishLaunching');
  await platform.ready;

  assert.equal(api.registeredAccessories.length, 1);
  assert.match(warnings[0], /discovery failed: adapter unavailable/);
});

test('startup reads the transport cache without issuing an ON or other command', async () => {
  const transport = createTransport(lightSnapshot({ on: false }));
  const harness = createHarness({ transport });
  await harness.handler.ready;

  assert.deepEqual(transport.calls.map((call) => call.method), ['getLight']);
  assert.equal(harness.handler.service.values.get(C.On), false);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
});

test('getters answer from memory and refresh an old state once in the background', async () => {
  let clock = Date.now();
  const oldSnapshot = lightSnapshot({ observed_at: new Date(clock - 700000).toISOString() });
  const freshSnapshot = lightSnapshot({ on: false, observed_at: new Date(clock).toISOString() });
  let releaseRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  const transport = createTransport(oldSnapshot, {
    refresh: async () => {
      await refreshGate;
      return freshSnapshot;
    },
  });
  const harness = createHarness({ transport, now: () => clock });
  await harness.handler.ready;
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(await getter(), true);
  assert.equal(await getter(), true);
  assert.equal(transport.calls.filter((call) => call.method === 'refresh').length, 1);

  releaseRefresh();
  await harness.handler.refreshing;
  assert.equal(harness.handler.service.values.get(C.On), false);

  clock += 60000;
  assert.equal(await getter(), false);
  assert.equal(transport.calls.filter((call) => call.method === 'refresh').length, 1);
  assert.deepEqual([...new Set(transport.calls.map((call) => call.method))], ['getLight', 'refresh']);
});

test('a refresh interval of zero never reconnects for a known state', async () => {
  const oldSnapshot = lightSnapshot({ observed_at: new Date(Date.now() - 86400000).toISOString() });
  const transport = createTransport(oldSnapshot);
  const harness = createHarness({ transport, config: { refreshMinutes: 0 } });
  await harness.handler.ready;

  assert.equal(await harness.handler.service.characteristics.get(C.On).getter(), true);
  assert.equal(transport.calls.filter((call) => call.method === 'refresh').length, 0);
});

// Resolves once the background delivery (including retries) has finished.
async function settle(handler) {
  do {
    await handler.operationQueue;
    await new Promise((resolve) => setImmediate(resolve));
  } while (handler.delivering);
}

function warnLog() {
  const warnings = [];
  const log = () => {};
  log.warn = (message) => warnings.push(message);
  log.info = () => {};
  return { log, warnings };
}

const commandsOf = (transport) => transport.calls
  .filter((call) => call.method === 'command').map((call) => call.command);

test('setters answer at once, show the value and deliver it in the background', async () => {
  let releaseCommand;
  const gate = new Promise((resolve) => { releaseCommand = resolve; });
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent) => {
      await gate;
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const harness = createHarness({ transport });
  await harness.handler.ready;
  const characteristic = harness.handler.service.characteristics.get(C.On);

  assert.equal(await characteristic.setter(false), undefined);
  assert.equal(harness.handler.service.values.get(C.On), false);
  assert.equal(characteristic.getter(), false, 'reads show the requested value while pending');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(commandsOf(transport), [{ on: false }]);

  releaseCommand();
  await settle(harness.handler);
  assert.equal(harness.handler.service.values.get(C.On), false);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
  assert.equal(harness.handler.delivering, false);
});

test('commands sent while one is in flight coalesce to the latest target', async () => {
  let releaseFirst;
  const firstCommand = new Promise((resolve) => { releaseFirst = resolve; });
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent) => {
      if (command.on === false && !releaseFirst.done) {
        releaseFirst.done = true;
        await firstCommand;
      }
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const harness = createHarness({ transport });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.On).setter;

  setter(false);
  await new Promise((resolve) => setImmediate(resolve));
  setter(true);
  setter(false);
  setter(true);
  setter(false);
  assert.equal(harness.handler.service.values.get(C.On), false);

  releaseFirst();
  await settle(harness.handler);
  assert.deepEqual(commandsOf(transport), [{ on: false }, { on: false }]);
  assert.equal(harness.handler.service.values.get(C.On), false);
});

test('a failure that cannot have moved the light is retried a limited number of times', async () => {
  let failures = 2;
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent) => {
      if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error('timed out while connecting'), { uncertain: false });
      }
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.On).setter(false);
  await settle(harness.handler);
  assert.equal(commandsOf(transport).length, 3);
  assert.equal(harness.handler.service.values.get(C.On), false);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
  assert.deepEqual(warnings, []);

  failures = 99;
  harness.handler.service.characteristics.get(C.On).setter(true);
  await settle(harness.handler);
  assert.equal(commandsOf(transport).length, 6, 'one attempt plus two retries, then it gives up');
});

test('an uncertain write is never retried; the light is reverted, logged and faulted', async () => {
  const transport = createTransport(lightSnapshot({ on: true }), {
    command: async () => {
      throw Object.assign(new Error('timed out; a control write may have been applied'), { uncertain: true });
    },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.On).setter(false);
  assert.equal(harness.handler.service.values.get(C.On), false);
  await settle(harness.handler);

  assert.equal(commandsOf(transport).length, 1);
  assert.equal(transport.calls.filter((call) => call.method === 'getLight').length, 1);
  assert.equal(harness.handler.service.values.get(C.On), true, 'back to the last confirmed state');
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);
  assert.deepEqual(warnings, [
    'Hello Fairy: command failed: timed out',
    'Hello Fairy: unreachable: timed out',
  ]);
});

test('final failure after retries reverts, logs once per outage and faults', async () => {
  const transport = createTransport(lightSnapshot({ on: true }), {
    command: async () => { throw new Error('unable to reach the light; detail'); },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ transport, log });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.On).setter;

  setter(false);
  await settle(harness.handler);
  assert.equal(commandsOf(transport).length, 3);
  assert.equal(harness.handler.service.values.get(C.On), true);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);

  setter(false);
  await settle(harness.handler);
  assert.deepEqual(warnings, [
    'Hello Fairy: command failed: unable to reach the light',
    'Hello Fairy: unreachable: unable to reach the light',
    'Hello Fairy: command failed: unable to reach the light',
  ]);
});

test('a newer command supersedes a pending retry', async () => {
  let attempts = 0;
  const transport = createTransport(lightSnapshot({ on: true }), {
    command: async (command, current, setCurrent) => {
      attempts += 1;
      if (attempts === 1) throw new Error('timed out while connecting');
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.On).setter;

  setter(false);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  setter(true);
  await settle(harness.handler);
  assert.deepEqual(commandsOf(transport), [{ on: false }, { on: true }]);
  assert.equal(harness.handler.service.values.get(C.On), true);
});

test('a mismatched read-back is final: no retry and no second command', async () => {
  const transport = createTransport(lightSnapshot(), {
    command: async (_command, current) => current,
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.On).setter(false);
  await settle(harness.handler);
  assert.equal(commandsOf(transport).length, 1);
  assert.deepEqual(warnings, ['Hello Fairy: command failed: the light did not confirm the change']);
  assert.equal(harness.handler.service.values.get(C.On), true, 'shows the state the light reported');
});

test('a BLE command mismatch applies its valid observed state without faulting the light', async () => {
  const observed = lightSnapshot({ brightness: 15 });
  const mismatchMessage = 'brightness read-back mismatch: requested=10, observed=15';
  const mismatch = Object.assign(new Error(mismatchMessage), {
    name: 'CommandNotVerifiedError',
    observed,
  });
  const transport = createTransport(lightSnapshot({ brightness: 30 }), {
    command: async () => { throw mismatch; },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ config: { brightnessEnabled: true }, transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.Brightness).setter(10);
  await settle(harness.handler);

  assert.deepEqual(commandsOf(transport), [{ brightness: 10 }]);
  assert.equal(harness.handler.service.values.get(C.Brightness), 15);
  assert.equal(harness.handler.service.values.get(C.On), true);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.NO_FAULT);
  assert.deepEqual(warnings, [`Hello Fairy: command not verified: ${mismatchMessage}`]);
  assert.match(warnings[0], /requested=10/);
  assert.match(warnings[0], /observed=15/);
  assert.equal(warnings[0].includes(';'), false);
});

test('a brightness mismatch without a readable preset snapshot retains fail-safe fault behavior', async () => {
  const invalidSnapshots = [
    undefined,
    lightSnapshot({ id: 'unexpected-light' }),
    lightSnapshot({ available: false }),
    lightSnapshot({ mode: 'color', brightness: null }),
  ];

  for (const observed of invalidSnapshots) {
    const mismatch = Object.assign(new Error('brightness read-back did not match the request'), {
      name: 'CommandNotVerifiedError',
      observed,
    });
    const transport = createTransport(lightSnapshot({ brightness: 30 }), {
      command: async () => { throw mismatch; },
    });
    const harness = createHarness({ config: { brightnessEnabled: true }, transport });
    await harness.handler.ready;

    harness.handler.service.characteristics.get(C.Brightness).setter(10);
    await settle(harness.handler);

    assert.deepEqual(commandsOf(transport), [{ brightness: 10 }]);
    assert.equal(harness.handler.service.values.get(C.Brightness), 30);
    assert.equal(harness.handler.service.values.get(C.StatusActive), false);
    assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);
  }
});

test('a newer brightness command survives an unreadable color-mode mismatch snapshot', async () => {
  let releaseFirst;
  const firstCommand = new Promise((resolve) => { releaseFirst = resolve; });
  let attempts = 0;
  let brightnessBeforeNextCommand;
  const colorObserved = lightSnapshot({ mode: 'color', brightness: null });
  const mismatch = Object.assign(new Error(
    'brightness request 10% was not verified (controller reported mode=color, scene=unknown, brightness=unknown)',
  ), {
    name: 'CommandNotVerifiedError',
    observed: colorObserved,
  });
  const transport = createTransport(lightSnapshot({ brightness: 30 }), {
    command: async (command, current, setCurrent) => {
      attempts += 1;
      if (attempts === 1) {
        await firstCommand;
        throw mismatch;
      }
      brightnessBeforeNextCommand = current.brightness;
      const next = {
        ...current,
        on: true,
        brightness: command.brightness,
        mode: 'preset',
        observed_at: new Date().toISOString(),
      };
      setCurrent(next);
      return next;
    },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ config: { brightnessEnabled: true }, transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.Brightness).setter(10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'the initial brightness command is in flight');
  harness.handler.service.characteristics.get(C.Brightness).setter(70);
  releaseFirst();
  await settle(harness.handler);

  assert.deepEqual(commandsOf(transport), [{ brightness: 10 }, { brightness: 70 }]);
  assert.equal(brightnessBeforeNextCommand, 30, 'the unreadable color snapshot was not applied');
  assert.equal(harness.handler.service.values.get(C.Brightness), 70);
  assert.equal(harness.handler.service.values.get(C.On), true);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.NO_FAULT);
  assert.deepEqual(warnings, [
    'Hello Fairy: command failed: brightness request 10% was not verified (controller reported mode=color, scene=unknown, brightness=unknown)',
  ]);
});

test('a newer command survives a mismatch snapshot and is delivered next', async () => {
  let releaseFirst;
  const firstCommand = new Promise((resolve) => { releaseFirst = resolve; });
  let attempts = 0;
  const observed = lightSnapshot({ brightness: 15 });
  const mismatch = Object.assign(new Error('brightness read-back mismatch: requested=10, observed=15'), {
    name: 'CommandNotVerifiedError',
    observed,
  });
  const transport = createTransport(lightSnapshot({ brightness: 30 }), {
    command: async (command, current, setCurrent) => {
      attempts += 1;
      if (attempts === 1) {
        await firstCommand;
        throw mismatch;
      }
      const next = {
        ...current,
        on: true,
        brightness: command.brightness,
        observed_at: new Date().toISOString(),
      };
      setCurrent(next);
      return next;
    },
  });
  const { log, warnings } = warnLog();
  const harness = createHarness({ config: { brightnessEnabled: true }, transport, log });
  await harness.handler.ready;

  harness.handler.service.characteristics.get(C.Brightness).setter(10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1, 'the first command is still in flight');
  harness.handler.service.characteristics.get(C.Brightness).setter(70);
  releaseFirst();
  await settle(harness.handler);

  assert.deepEqual(commandsOf(transport), [{ brightness: 10 }, { brightness: 70 }]);
  assert.equal(harness.handler.service.values.get(C.Brightness), 70);
  assert.equal(harness.handler.service.values.get(C.On), true);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.NO_FAULT);
  assert.deepEqual(warnings, ['Hello Fairy: command not verified: brightness read-back mismatch: requested=10, observed=15']);
});

test('a refresh result older than a pending command does not overwrite it', async () => {
  let clock = Date.now();
  let releaseRefresh;
  let enterRefresh;
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve; });
  const refreshStarted = new Promise((resolve) => { enterRefresh = resolve; });
  const transport = createTransport(
    lightSnapshot({ observed_at: new Date(clock - 700000).toISOString() }),
    { refresh: async (current) => { enterRefresh(); await refreshGate; return current; } },
  );
  const harness = createHarness({ transport, now: () => clock });
  await harness.handler.ready;
  const characteristic = harness.handler.service.characteristics.get(C.On);

  assert.equal(characteristic.getter(), true);
  await refreshStarted;
  characteristic.setter(false);
  releaseRefresh();
  await settle(harness.handler);
  await harness.handler.refreshing;
  assert.equal(harness.handler.service.values.get(C.On), false);
  assert.equal(transport.calls.filter((call) => call.method === 'refresh').length, 1);
});

test('close cancels a pending delivery and its retry backoff', async () => {
  const transport = createTransport(lightSnapshot(), {
    command: async () => { throw new Error('timed out while connecting'); },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.On).setter;

  setter(false);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(commandsOf(transport).length, 1);
  await harness.handler.close();
  await settle(harness.handler);
  assert.equal(commandsOf(transport).length, 1, 'no retry after close');

  setter(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(commandsOf(transport).length, 1, 'no new delivery after close');

  const queued = createHarness({ transport: createTransport(lightSnapshot()) });
  await queued.handler.ready;
  queued.handler.service.characteristics.get(C.On).setter(false);
  await queued.handler.close();
  await settle(queued.handler);
  assert.deepEqual(commandsOf(queued.transport), []);
});

test('invalid values still reject', async () => {
  const harness = createHarness();
  await harness.handler.ready;
  await assert.rejects(harness.handler.service.characteristics.get(C.On).setter('on'));
  await assert.rejects(harness.handler.setBrightness(50), 'brightness is disabled');
  const bright = createHarness({ config: { brightnessEnabled: true } });
  await bright.handler.ready;
  const setter = bright.handler.service.characteristics.get(C.Brightness).setter;
  await assert.rejects(setter(101));
  await assert.rejects(setter(1.5));
  assert.deepEqual(commandsOf(bright.transport), []);
});

test('brightness is delivered in the background; 0 turns off; color mode is never written', async () => {
  const transport = createTransport(lightSnapshot({ mode: 'preset', brightness: 30 }));
  const harness = createHarness({ config: { brightnessEnabled: true }, transport });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.Brightness).setter;

  setter(0);
  await settle(harness.handler);
  setter(75);
  assert.equal(harness.handler.service.values.get(C.Brightness), 75);
  assert.equal(harness.handler.service.values.get(C.On), true);
  await settle(harness.handler);
  assert.deepEqual(commandsOf(transport), [{ on: false }, { brightness: 75 }]);
  assert.equal(transport.getCurrent().brightness, 75);
  assert.equal(transport.getCurrent().on, true);

  harness.handler.service.characteristics.get(C.On).setter(false);
  harness.handler.service.characteristics.get(C.On).setter(true);
  await settle(harness.handler);
  assert.deepEqual(commandsOf(transport).slice(2), [{ on: true }]);

  const colorWrites = [];
  const colorTransport = createTransport(lightSnapshot({ mode: 'color', brightness: null }), {
    command: async (command) => {
      if (Object.hasOwn(command, 'brightness')) {
        throw Object.assign(new Error('brightness is unsupported in color mode'), {
          name: 'UnsupportedCommandError',
        });
      }
      colorWrites.push(command);
    },
  });
  const color = createHarness({
    config: { brightnessEnabled: true },
    snapshot: lightSnapshot({ mode: 'color', brightness: null }),
    transport: colorTransport,
  });
  await color.handler.ready;
  color.handler.service.characteristics.get(C.Brightness).setter(75);
  await settle(color.handler);
  assert.equal(commandsOf(colorTransport).length, 1, 'unsupported is not retried');
  assert.deepEqual(colorWrites, []);
  assert.equal(color.handler.service.values.get(C.StatusActive), false);
});

test('a read-only refresh retries transient errors and recovers without commands', async () => {
  const now = Date.now();
  const old = lightSnapshot({ observed_at: new Date(now - 700000).toISOString() });
  const fresh = lightSnapshot({ on: false, observed_at: new Date(now).toISOString() });
  let refreshCount = 0;
  const transport = createTransport(old, {
    refresh: async () => {
      refreshCount += 1;
      if (refreshCount < 3) throw new Error('connection timed out; detail');
      return fresh;
    },
  });
  const harness = createHarness({ transport, now: () => now, deliveryBackoffMs: 60000 });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(getter(), true);
  const refreshing = harness.handler.refreshing;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshCount, 1);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.throws(() => getter(), 'a failed exchange marks the accessory unavailable before retrying');
  assert.equal(typeof harness.handler.wakeBackoff, 'function');

  harness.handler.wakeBackoff();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCount, 2);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  harness.handler.wakeBackoff();
  await refreshing;

  assert.equal(refreshCount, 3, 'initial refresh plus two bounded retries');
  assert.equal(getter(), false);
  assert.deepEqual(commandsOf(transport), [], 'refresh retries never send control commands');
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
});

test('a command arriving during a refresh interrupts retries and runs next', async () => {
  const old = lightSnapshot({ observed_at: new Date(Date.now() - 700000).toISOString() });
  let refreshCount = 0;
  let enterRefresh;
  let rejectRefresh;
  const refreshStarted = new Promise((resolve) => { enterRefresh = resolve; });
  const refreshGate = new Promise((_resolve, reject) => { rejectRefresh = reject; });
  const transport = createTransport(old, {
    refresh: () => {
      refreshCount += 1;
      enterRefresh();
      return refreshGate;
    },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(getter(), true);
  const refreshing = harness.handler.refreshing;
  await refreshStarted;
  harness.handler.service.characteristics.get(C.On).setter(false);
  rejectRefresh(new Error('connection timed out'));
  await refreshing;
  await settle(harness.handler);

  assert.equal(refreshCount, 1, 'a pending command prevents any read retry');
  assert.deepEqual(commandsOf(transport), [{ on: false }]);
  assert.deepEqual(transport.calls.map((call) => call.method), ['getLight', 'refresh', 'command']);
});

test('a command wakes refresh backoff and runs before another read', async () => {
  const old = lightSnapshot({ observed_at: new Date(Date.now() - 700000).toISOString() });
  let refreshCount = 0;
  const transport = createTransport(old, {
    refresh: async () => {
      refreshCount += 1;
      throw new Error('connection timed out');
    },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(getter(), true);
  const refreshing = harness.handler.refreshing;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCount, 1);
  assert.equal(typeof harness.handler.wakeBackoff, 'function');

  harness.handler.service.characteristics.get(C.On).setter(false);
  assert.equal(harness.handler.wakeBackoff, null, 'the pending retry backoff is cleared immediately');
  await refreshing;
  await settle(harness.handler);

  assert.equal(refreshCount, 1);
  assert.deepEqual(commandsOf(transport), [{ on: false }]);
  assert.deepEqual(transport.calls.map((call) => call.method), ['getLight', 'refresh', 'command']);
});

test('shutdown during refresh backoff stops retries', async () => {
  const old = lightSnapshot({ observed_at: new Date(Date.now() - 700000).toISOString() });
  let refreshCount = 0;
  const transport = createTransport(old, {
    refresh: async () => {
      refreshCount += 1;
      throw new Error('connection timed out');
    },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(getter(), true);
  const refreshing = harness.handler.refreshing;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCount, 1);
  assert.equal(typeof harness.handler.wakeBackoff, 'function');

  await Promise.all([harness.handler.close(), refreshing]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshCount, 1, 'shutdown cancels the pending retry');
  assert.deepEqual(commandsOf(transport), []);
});

test('shutdown aborts an in-flight refresh', async () => {
  const old = lightSnapshot({ observed_at: new Date(Date.now() - 700000).toISOString() });
  let refreshCount = 0;
  let refreshStarted;
  let signal;
  let inFlight = false;
  const started = new Promise((resolve) => { refreshStarted = resolve; });
  const transport = createTransport(old, {
    refresh: (_current, options) => {
      refreshCount += 1;
      signal = options.signal;
      inFlight = true;
      refreshStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          inFlight = false;
          reject(Object.assign(new Error('request aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });
  const harness = createHarness({ transport, deliveryBackoffMs: 60000 });
  await harness.handler.ready;

  assert.equal(harness.handler.service.characteristics.get(C.On).getter(), true);
  const refreshing = harness.handler.refreshing;
  await started;
  assert.equal(inFlight, true);
  await Promise.all([harness.handler.close(), refreshing]);

  assert.equal(signal.aborted, true);
  assert.equal(inFlight, false);
  assert.equal(refreshCount, 1, 'shutdown prevents further refresh attempts');
  assert.deepEqual(commandsOf(transport), []);
});

test('a failed refresh respects the cooldown and recovers after it expires', async () => {
  let now = Date.now();
  const old = lightSnapshot({ observed_at: new Date(now - 700000).toISOString() });
  const fresh = lightSnapshot({ observed_at: new Date(now + REFRESH_COOLDOWN_MS).toISOString() });
  let refreshCount = 0;
  const transport = createTransport(old, {
    refresh: async () => {
      refreshCount += 1;
      if (refreshCount <= 3) throw new Error('connection timed out; detail');
      return fresh;
    },
  });
  const warnings = [];
  const log = () => {};
  log.warn = (message) => warnings.push(message);
  log.info = () => {};
  const harness = createHarness({ transport, log, now: () => now, deliveryBackoffMs: 1 });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(getter(), true);
  await harness.handler.refreshing;
  assert.throws(() => getter());
  assert.throws(() => getter());
  assert.equal(refreshCount, 3);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);
  assert.deepEqual(warnings, ['Hello Fairy: unreachable: connection timed out']);

  now += REFRESH_COOLDOWN_MS - 1;
  assert.throws(() => getter());
  assert.equal(refreshCount, 3, 'cooldown suppresses another refresh sequence');
  now += 1;
  assert.throws(() => getter());
  await harness.handler.refreshing;
  assert.equal(refreshCount, 4);
  assert.equal(getter(), true);
  assert.equal(harness.handler.service.values.get(C.StatusActive), true);
});

test('platform shutdown closes the injected transport when supported', async () => {
  const harness = createHarness();
  await harness.handler.ready;
  harness.api.emit('shutdown');
  await harness.platform.close();
  assert.equal(harness.transport.calls.filter((call) => call.method === 'close').length, 1);
});

test('platform shutdown aborts an in-flight discovery scan', async () => {
  let scanSignal = null;
  const harness = createHarness({
    createScanner: () => ({
      scan: (options) => {
        scanSignal = options.signal;
        return new Promise(() => {});
      },
    }),
  });
  void harness.platform.discover();
  assert.ok(scanSignal, 'scan receives an abort signal');
  assert.equal(scanSignal.aborted, false);
  harness.api.emit('shutdown');
  await harness.platform.close();
  assert.equal(scanSignal.aborted, true);
});
