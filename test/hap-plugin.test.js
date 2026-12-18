'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { HAP_OPERATION_TIMEOUT_MS, sanitizeName } = require('../lib/accessory');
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

test('On writes are FIFO, verified from returned snapshots, and never retried', async () => {
  let releaseFirst;
  const firstCommand = new Promise((resolve) => { releaseFirst = resolve; });
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent) => {
      if (command.on === false) await firstCommand;
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const harness = createHarness({ transport });
  await harness.handler.ready;
  const setter = harness.handler.service.characteristics.get(C.On).setter;
  const off = setter(false);
  const on = setter(true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(
    transport.calls.filter((call) => call.method === 'command').map((call) => call.command),
    [{ on: false }],
  );
  releaseFirst();
  await Promise.all([off, on]);
  assert.deepEqual(
    transport.calls.filter((call) => call.method === 'command').map((call) => call.command),
    [{ on: false }, { on: true }],
  );
});

test('HAP deadline aborts queued work and prevents a late write', async () => {
  let signalAtFirstCommand;
  let reportFirstStarted;
  const firstStarted = new Promise((resolve) => { reportFirstStarted = resolve; });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const writes = [];
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent, { signal }) => {
      if (command.on === false) {
        signalAtFirstCommand = signal;
        reportFirstStarted();
        await firstGate;
      }
      if (signal.aborted) throw signal.reason || new Error('cancelled before GATT write');
      writes.push(command);
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      return next;
    },
  });
  const harness = createHarness({ transport, hapTimeoutMs: 20 });
  await harness.handler.ready;

  const setter = harness.handler.service.characteristics.get(C.On).setter;
  const first = setter(false);
  await firstStarted;
  const queued = setter(true);
  await Promise.all([
    assert.rejects(first),
    assert.rejects(queued),
  ]);
  assert.equal(signalAtFirstCommand.aborted, true);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);

  releaseFirst();
  await harness.handler.operationQueue;
  assert.deepEqual(writes, []);
  assert.deepEqual(
    transport.calls.filter((call) => call.method === 'command').map((call) => call.command),
    [{ on: false }],
  );
});

test('uncertain command error is faulted without retrying or reading back', async () => {
  const transport = createTransport(lightSnapshot(), {
    command: async (command, current, setCurrent) => {
      const next = { ...current, on: command.on, observed_at: new Date().toISOString() };
      setCurrent(next);
      throw new Error('transport detail must not reach HomeKit');
    },
  });
  const harness = createHarness({ transport });
  await harness.handler.ready;

  await assert.rejects(harness.handler.service.characteristics.get(C.On).setter(false));
  assert.equal(transport.calls.filter((call) => call.method === 'command').length, 1);
  assert.equal(transport.calls.filter((call) => call.method === 'getLight').length, 1);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);
});

test('mismatched command snapshot fails without a second command', async () => {
  const transport = createTransport(lightSnapshot(), {
    command: async (_command, current) => current,
  });
  const warnings = [];
  const log = () => {};
  log.warn = (message) => warnings.push(message);
  const harness = createHarness({ transport, log });
  await harness.handler.ready;

  await assert.rejects(harness.handler.service.characteristics.get(C.On).setter(false));
  assert.equal(transport.calls.filter((call) => call.method === 'command').length, 1);
  assert.deepEqual(warnings, ['Hello Fairy: command failed: the light did not confirm the change']);
});

test('brightness is opt-in; setter delegates preset pre-read and never writes in color mode', async () => {
  let presetState = lightSnapshot({ mode: 'preset', brightness: 30 });
  let presetReads = 0;
  const presetWrites = [];
  const unknownCacheTransport = createTransport(null, {
    command: async (command, _current, setCurrent) => {
      if (Object.hasOwn(command, 'on')) {
        presetWrites.push(command);
        presetState = { ...presetState, on: command.on, observed_at: new Date().toISOString() };
        setCurrent(presetState);
        return presetState;
      }
      presetReads += 1;
      if (presetState.mode !== 'preset') throw new Error('unsupported color mode');
      presetWrites.push(command);
      presetState = {
        ...presetState,
        brightness: command.brightness,
        on: true,
        observed_at: new Date().toISOString(),
      };
      setCurrent(presetState);
      return presetState;
    },
  });
  const preset = createHarness({
    config: { brightnessEnabled: true },
    snapshot: null,
    transport: unknownCacheTransport,
  });
  await preset.handler.ready;
  const setter = preset.handler.service.characteristics.get(C.Brightness).setter;
  await setter(0);
  await setter(75);

  assert.deepEqual(
    unknownCacheTransport.calls.map((call) => call.method),
    ['getLight', 'command', 'command'],
  );
  assert.deepEqual(presetWrites, [{ on: false }, { brightness: 75 }]);
  assert.equal(presetReads, 1);
  assert.equal(unknownCacheTransport.getCurrent().brightness, 75);
  assert.equal(unknownCacheTransport.getCurrent().on, true);

  let colorPreReads = 0;
  const colorWrites = [];
  const colorTransport = createTransport(lightSnapshot({ mode: 'color', brightness: null }), {
    command: async (command) => {
      if (Object.hasOwn(command, 'brightness')) {
        colorPreReads += 1;
        throw new Error('brightness is unsupported in color mode');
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
  await assert.rejects(color.handler.service.characteristics.get(C.Brightness).setter(75));
  assert.equal(colorPreReads, 1);
  assert.deepEqual(colorWrites, []);
  assert.equal(color.handler.service.values.get(C.StatusActive), false);
});

test('a failed refresh faults the accessory, is logged once and respects the cooldown', async () => {
  const old = lightSnapshot({ observed_at: new Date(Date.now() - 700000).toISOString() });
  let refreshCount = 0;
  const transport = createTransport(old, {
    refresh: async () => {
      refreshCount += 1;
      throw new Error('connection timed out; detail');
    },
  });
  const warnings = [];
  const log = () => {};
  log.warn = (message) => warnings.push(message);
  log.info = () => {};
  const harness = createHarness({ transport, log });
  await harness.handler.ready;

  const getter = harness.handler.service.characteristics.get(C.On).getter;
  assert.equal(await getter(), true);
  await harness.handler.refreshing;
  assert.throws(() => getter());
  assert.throws(() => getter());
  assert.equal(refreshCount, 1);
  assert.equal(harness.handler.service.values.get(C.StatusActive), false);
  assert.equal(harness.handler.service.values.get(C.StatusFault), C.StatusFault.GENERAL_FAULT);
  assert.deepEqual(warnings, ['Hello Fairy: unreachable: connection timed out']);
});

test('platform shutdown closes the injected transport when supported', async () => {
  const harness = createHarness();
  await harness.handler.ready;
  harness.api.emit('shutdown');
  await harness.platform.close();
  assert.equal(harness.transport.calls.filter((call) => call.method === 'close').length, 1);
});
