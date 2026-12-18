'use strict';

// A known state is refreshed at most this often, and only when HomeKit reads it.
const STATE_TTL_MS = 600000;
const REFRESH_COOLDOWN_MS = 120000;
const REFRESH_RETRIES = 2;
const SKIP_REFRESH = Symbol('skip refresh');
// HomeKit gives a handler about ten seconds before it reports no response.
const HAP_OPERATION_TIMEOUT_MS = 9500;
const DEFAULT_NAME = 'Hello Fairy';
// A command is delivered in the background, so it can wait longer than HomeKit.
const DELIVERY_TIMEOUT_MS = 25000;
const DELIVERY_RETRIES = 2;
const DELIVERY_BACKOFF_MS = 2000;
// Errors that mean the light answered but did not confirm the change.
const FINAL_ERROR_NAMES = new Set(['CommandNotVerifiedError', 'UnsupportedCommandError']);

function createTransport(config) {
  const ble = require('./ble');
  if (!ble || typeof ble.createTransport !== 'function') {
    throw new TypeError('The BLE transport does not expose createTransport(config)');
  }
  return ble.createTransport(config);
}

function createScanner(config) {
  return require('./ble').createScanner(config);
}

class HelloFairyAccessory {
  constructor(log, config, api, dependencies = {}) {
    this.log = typeof log === 'function' ? log : () => {};
    this.config = config;
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.now = dependencies.now || Date.now;
    this.deliveryTimeoutMs = positiveInteger(dependencies.deliveryTimeoutMs, DELIVERY_TIMEOUT_MS);
    this.deliveryBackoffMs = Number.isInteger(dependencies.deliveryBackoffMs) && dependencies.deliveryBackoffMs >= 0
      ? dependencies.deliveryBackoffMs
      : DELIVERY_BACKOFF_MS;
    // desired: what HomeKit last asked for; target: the part not yet taken by
    // the delivery loop. Both are null while no command is pending.
    this.desired = null;
    this.target = null;
    this.delivering = false;
    this.wakeBackoff = null;
    this.closeController = new AbortController();
    this.operationQueue = Promise.resolve();
    this.snapshot = null;
    this.transportAvailable = false;
    this.lastRefreshAttemptAt = null;
    this.refreshing = null;
    this.refreshIntervalMs = Number.isInteger(config.refreshIntervalMs) && config.refreshIntervalMs >= 0
      ? config.refreshIntervalMs
      : STATE_TTL_MS;
    this.unreachableLogged = false;
    this.closed = false;

    const factory = dependencies.createTransport || createTransport;
    try {
      this.transport = dependencies.transport || factory(config);
      validateTransport(this.transport);
      this.transportAvailable = true;
    } catch (_) {
      this.transport = null;
    }

    const accessory = dependencies.accessory;
    if (!accessory || typeof accessory.getService !== 'function' || typeof accessory.addService !== 'function') {
      throw new TypeError('A Homebridge PlatformAccessory is required');
    }
    this.accessory = accessory;
    this.registered = false;
    // A name from the plugin config wins over the name advertised by the device.
    this.configuredName = sanitizeName(dependencies.configuredName);
    const name = this.configuredName || sanitizeName(accessory.displayName) || DEFAULT_NAME;
    accessory.displayName = name;
    this.accessoryInformation = accessory.getService(this.Service.AccessoryInformation)
      || accessory.addService(this.Service.AccessoryInformation);
    this.accessoryInformation
      .setCharacteristic(this.Characteristic.Manufacturer, 'Hello Fairy')
      .setCharacteristic(this.Characteristic.Model, 'BLE light')
      .setCharacteristic(this.Characteristic.SerialNumber, config.id);

    this.service = accessory.getService(this.Service.Lightbulb)
      || accessory.addService(this.Service.Lightbulb, name);
    this.service.setCharacteristic(this.Characteristic.Name, name);
    this.service.getCharacteristic(this.Characteristic.On)
      .onGet(() => this.getField('on'))
      .onSet((value) => this.setOn(value));

    if (config.brightnessEnabled) {
      const brightness = this.service.getCharacteristic(this.Characteristic.Brightness);
      if (typeof brightness.setProps === 'function') {
        brightness.setProps({ minValue: 0, maxValue: 100, minStep: 1 });
      }
      brightness.onGet(() => this.getField('brightness'))
        .onSet((value) => this.setBrightness(value));
    } else if (this.service.testCharacteristic(this.Characteristic.Brightness)) {
      this.service.removeCharacteristic(this.service.getCharacteristic(this.Characteristic.Brightness));
    }

    this.addStatusCharacteristics();
    this.setStatus(false);

    // getLight is a cache read. Startup must not wake or turn on the light.
    this.ready = this.enqueue(async () => {
      if (!this.transport) throw new Error('transport unavailable');
      const snapshot = await this.transport.getLight();
      if (!this.delivering) this.applySnapshot(snapshot);
    }).catch(() => {
      this.markUnavailable();
    });
  }

  addStatusCharacteristics() {
    const C = this.Characteristic;
    for (const characteristic of [C.StatusActive, C.StatusFault]) {
      if (characteristic && typeof this.service.addOptionalCharacteristic === 'function') {
        this.service.addOptionalCharacteristic(characteristic);
      }
    }
    // Status reads answer from memory: HomeKit must never wait for Bluetooth.
    if (C.StatusActive) {
      this.service.getCharacteristic(C.StatusActive).onGet(() => {
        this.refreshInBackground();
        return this.isAvailable();
      });
    }
    if (C.StatusFault) {
      this.service.getCharacteristic(C.StatusFault).onGet(() => {
        this.refreshInBackground();
        return this.faultValue();
      });
    }
  }

  // Answers from the last known state and refreshes it in the background when
  // it is old. Only an unreachable light or an unknown state is an error.
  getField(field) {
    this.refreshInBackground();
    // While a command is being delivered HomeKit sees the requested value.
    if (this.delivering && this.desired && this.desired[field] !== undefined) {
      return this.desired[field];
    }
    if (!this.isAvailable()) throw this.communicationError();
    if (field === 'brightness' && !this.isBrightnessAvailable()) {
      throw this.communicationError();
    }
    const value = this.snapshot[field];
    if (value === null || value === undefined) throw this.communicationError();
    return value;
  }

  // Every refresh costs a Bluetooth connection: a known state is reused until it
  // is older than the refresh interval (0 = refresh only when nothing is known).
  isFresh() {
    if (!this.isAvailable()) return false;
    if (this.refreshIntervalMs === 0) return true;
    const age = this.now() - parseTimestamp(this.snapshot.observed_at);
    return age >= -5000 && age <= this.refreshIntervalMs;
  }

  refreshInBackground() {
    if (this.closed || !this.transport || this.refreshing || this.delivering || this.isFresh()) return null;
    const now = this.now();
    if (this.lastRefreshAttemptAt !== null
        && now - this.lastRefreshAttemptAt < REFRESH_COOLDOWN_MS) return null;
    this.lastRefreshAttemptAt = now;
    const refreshing = this.refreshWithRetries();
    this.refreshing = refreshing.finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async refreshWithRetries() {
    for (let attempt = 0; attempt <= REFRESH_RETRIES; attempt += 1) {
      if (this.closed || this.delivering || !this.transport) return;

      let snapshot;
      try {
        snapshot = await this.enqueue(() => {
          if (this.closed || this.delivering || !this.transport) return SKIP_REFRESH;
          return this.transport.refresh({ signal: this.closeController.signal });
        });
      } catch (error) {
        if (this.closed || this.delivering) return;
        this.markUnavailable(error);
        if (attempt === REFRESH_RETRIES) {
          return;
        }
        await this.backoff(this.deliveryBackoffMs * (attempt + 1));
        if (this.closed || this.delivering) return;
        continue;
      }

      if (snapshot === SKIP_REFRESH || this.closed || this.delivering) return;
      try {
        this.applySnapshot(snapshot);
      } catch (error) {
        if (!this.closed && !this.delivering) this.markUnavailable(error);
      }
      return;
    }
  }

  setOn(value) {
    if (typeof value !== 'boolean' || !this.transport) return Promise.reject(this.communicationError());
    const brightness = value && this.desired ? this.desired.brightness : undefined;
    this.request(value ? { on: true, brightness } : { on: false });
    return undefined;
  }

  setBrightness(value) {
    if (!this.config.brightnessEnabled || !this.transport
        || !Number.isInteger(value) || value < 0 || value > 100) {
      return Promise.reject(this.communicationError());
    }
    this.request(value === 0 ? { on: false } : { on: true, brightness: value });
    return undefined;
  }

  enqueue(operation) {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  // Records what HomeKit asked for, shows it at once and delivers it to the
  // light in the background. A newer request replaces one not yet sent.
  request(desired) {
    if (this.closed) return;
    this.desired = desired;
    this.target = { ...desired };
    this.showDesired();
    // A command takes priority over read retries. If it fails, the next state
    // read may start a fresh refresh sequence instead of waiting out cooldown.
    if (this.refreshing) this.lastRefreshAttemptAt = null;
    if (this.wakeBackoff) this.wakeBackoff();
    if (this.delivering) return;
    this.delivering = true;
    this.enqueue(() => this.deliverPending()).catch(() => {});
  }

  showDesired() {
    const C = this.Characteristic;
    const { desired } = this;
    this.service.updateCharacteristic(C.On, desired.on);
    if (this.config.brightnessEnabled && desired.brightness !== undefined) {
      this.service.updateCharacteristic(C.Brightness, desired.brightness);
    }
  }

  async deliverPending() {
    try {
      while (!this.closed && this.target) {
        const target = this.target;
        this.target = null;
        await this.deliver(target);
      }
    } finally {
      this.delivering = false;
      this.desired = null;
      this.target = null;
    }
  }

  async deliver(target) {
    const command = target.brightness !== undefined
      ? { brightness: target.brightness }
      : { on: target.on };
    const verify = target.brightness !== undefined
      ? (snapshot) => snapshot.mode === 'preset'
        && snapshot.brightness === target.brightness && snapshot.on === true
      : (snapshot) => snapshot.on === target.on;

    for (let attempt = 0; ; attempt += 1) {
      let observed;
      try {
        observed = await this.transport.command(command, {
          signal: this.closeController.signal,
          timeoutMs: this.deliveryTimeoutMs,
        });
      } catch (error) {
        if (this.closed) return;
        if (error && error.name === 'CommandNotVerifiedError'
            && this.applyObservedMismatch(error, target)) {
          return;
        }
        // Only a failure that cannot have moved the light is worth repeating,
        // and only while nothing newer was requested.
        const retry = attempt < DELIVERY_RETRIES && !this.target
          && error && error.uncertain !== true && !FINAL_ERROR_NAMES.has(error.name);
        if (retry) {
          await this.backoff(this.deliveryBackoffMs * (attempt + 1));
          if (this.closed) return;
          if (this.target) return; // superseded while waiting
          continue;
        }
        this.failDelivery(error);
        return;
      }
      try {
        this.applySnapshot(observed);
        // A newer request is waiting: keep showing it, not the older result.
        if (this.target) this.showDesired();
        if (!this.isAvailable() || !verify(this.snapshot)) {
          throw new Error('the light did not confirm the change');
        }
      } catch (error) {
        if (!this.closed) this.logWarn(`command failed: ${describeError(error)}`);
      }
      return;
    }
  }

  applyObservedMismatch(error, target) {
    try {
      const observed = validateSnapshot(error.observed, this.config.id);
      if (!observed || !observed.available || typeof observed.on !== 'boolean'
          || parseTimestamp(observed.observed_at) === null) return false;
      if (target.brightness !== undefined
          && (observed.mode !== 'preset' || !Number.isInteger(observed.brightness))) return false;
      this.applySnapshot(observed);
    } catch (_) {
      return false;
    }

    // A newer request supersedes the failed target. Keep displaying that
    // request while the delivery loop moves on to it.
    if (this.target) this.showDesired();
    this.logWarn(`command not verified: ${describeError(error)}`);
    return true;
  }

  // The light could not be reached: log it, show the last confirmed state
  // again and mark the accessory as faulty.
  failDelivery(error) {
    this.logWarn(`command failed: ${describeError(error)}`);
    if (this.target) return; // a newer command will be tried instead
    if (this.snapshot && typeof this.snapshot.on === 'boolean') {
      this.updateKnownCharacteristics(this.snapshot);
    }
    this.markUnavailable(error);
  }

  backoff(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakeBackoff = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeBackoff = done;
    });
  }

  canResolveDeviceName() {
    return Boolean(this.transport && typeof this.transport.getDeviceName === 'function');
  }

  // Reads the controller status once (no control write) so that BlueZ reports the
  // advertised name before the accessory is published to HomeKit.
  resolveDeviceName() {
    if (!this.canResolveDeviceName()) return Promise.resolve(null);
    return this.enqueue(async () => {
      this.applySnapshot(await this.transport.refresh({ timeoutMs: HAP_OPERATION_TIMEOUT_MS }));
    }).catch((error) => {
      this.markUnavailable(error);
    }).then(() => this.syncDeviceName());
  }

  syncDeviceName() {
    if (!this.canResolveDeviceName()) return null;
    let name;
    try {
      name = this.transport.getDeviceName();
    } catch (_) {
      return null;
    }
    return this.setDeviceName(name);
  }

  // Applies the name reported by the controller (after a connection or a scan).
  setDeviceName(value) {
    const deviceName = sanitizeName(value);
    if (!deviceName) return null;
    const context = this.accessory.context || (this.accessory.context = {});
    context.helloFairy = { ...(context.helloFairy || {}), deviceName };
    const name = this.configuredName || deviceName;
    if (this.accessory.displayName === name) return name;
    this.accessory.displayName = name;
    this.service.updateCharacteristic(this.Characteristic.Name, name);
    if (this.registered && typeof this.api.updatePlatformAccessories === 'function') {
      this.api.updatePlatformAccessories([this.accessory]);
    }
    return name;
  }

  applySnapshot(snapshot) {
    this.snapshot = validateSnapshot(snapshot, this.config.id);
    this.syncDeviceName();
    this.transportAvailable = true;
    if (this.unreachableLogged && this.isAvailable()) {
      this.unreachableLogged = false;
      this.logInfo('reachable again');
    }
    if (this.isAvailable()) this.updateKnownCharacteristics(this.snapshot);
    this.setStatus(this.isAvailable());
  }

  updateKnownCharacteristics(snapshot) {
    const C = this.Characteristic;
    if (snapshot.on !== null) this.service.updateCharacteristic(C.On, snapshot.on);
    if (this.config.brightnessEnabled && this.isBrightnessAvailable()) {
      this.service.updateCharacteristic(C.Brightness, snapshot.brightness);
    }
  }

  // A known state stays valid while the light is idle; only a failed exchange
  // with the light (or no state at all) marks the accessory as faulty.
  isAvailable() {
    return Boolean(this.transportAvailable && this.snapshot
      && typeof this.snapshot.on === 'boolean'
      && parseTimestamp(this.snapshot.observed_at) !== null);
  }

  isBrightnessAvailable() {
    return this.config.brightnessEnabled
      && this.isAvailable()
      && this.snapshot.mode === 'preset'
      && Number.isInteger(this.snapshot.brightness)
      && this.snapshot.brightness >= 0
      && this.snapshot.brightness <= 100;
  }

  faultValue() {
    const fault = this.Characteristic.StatusFault;
    return this.isAvailable()
      ? (fault && fault.NO_FAULT !== undefined ? fault.NO_FAULT : 0)
      : (fault && fault.GENERAL_FAULT !== undefined ? fault.GENERAL_FAULT : 1);
  }

  setStatus(available) {
    const C = this.Characteristic;
    const current = Boolean(available && this.isAvailable());
    if (C.StatusActive) this.service.updateCharacteristic(C.StatusActive, current);
    if (C.StatusFault) this.service.updateCharacteristic(C.StatusFault, this.faultValue());
  }

  markUnavailable(error) {
    this.transportAvailable = false;
    this.setStatus(false);
    if (error && !this.unreachableLogged && !this.closed) {
      this.unreachableLogged = true;
      this.logWarn(`unreachable: ${describeError(error)}`);
    }
  }

  logWarn(message) {
    logAt(this.log, 'warn', `${this.accessory.displayName}: ${message}`);
  }

  logInfo(message) {
    logAt(this.log, 'info', `${this.accessory.displayName}: ${message}`);
  }

  communicationError() {
    const hap = this.api.hap;
    if (typeof hap.HapStatusError === 'function' && hap.HAPStatus) {
      return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return new Error('Hello Fairy state is unavailable or unverified');
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.target = null;
    if (this.wakeBackoff) this.wakeBackoff();
    this.closeController.abort();
    if (this.transport && typeof this.transport.close === 'function') {
      try {
        await this.transport.close();
      } catch (_) {
        // Closing is best effort; do not log transport details that may be private.
      }
    }
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function logAt(log, level, message) {
  if (log && typeof log[level] === 'function') log[level](message);
  else if (typeof log === 'function') log(message);
}

// Transport errors carry no addresses or payloads, only what went wrong.
function describeError(error) {
  if (!(error instanceof Error)) return 'unknown error';
  return error.message.split(';')[0].slice(0, 160) || error.name;
}

// HomeKit names must start and end with a letter or digit and use only a small
// set of punctuation.
function sanitizeName(value) {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/[^\p{L}\p{N} '.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .slice(0, 64)
    .trim();
  return clean || null;
}

function validateTransport(transport) {
  if (!transport || typeof transport.getLight !== 'function'
      || typeof transport.refresh !== 'function'
      || typeof transport.command !== 'function') {
    throw new TypeError('BLE transport does not implement the Hello Fairy transport contract');
  }
}

function validateSnapshot(snapshot, expectedId) {
  if (snapshot === null) return null;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
      || snapshot.id !== expectedId || typeof snapshot.available !== 'boolean') {
    throw new TypeError('BLE transport returned an invalid light snapshot');
  }
  nullableBoolean(snapshot.on, 'on');
  nullableInteger(snapshot.brightness, 'brightness', 0, 100);
  if (snapshot.mode !== null && snapshot.mode !== undefined && typeof snapshot.mode !== 'string') {
    throw new TypeError('BLE transport returned an invalid light mode');
  }
  if (snapshot.observed_at !== null && snapshot.observed_at !== undefined
      && (typeof snapshot.observed_at !== 'string' || parseTimestamp(snapshot.observed_at) === null)) {
    throw new TypeError('BLE transport returned an invalid observation timestamp');
  }
  return {
    id: snapshot.id,
    available: snapshot.available,
    on: snapshot.on ?? null,
    brightness: snapshot.brightness ?? null,
    mode: snapshot.mode ?? null,
    observed_at: snapshot.observed_at ?? null,
  };
}

function nullableBoolean(value, field) {
  if (value !== null && value !== undefined && typeof value !== 'boolean') {
    throw new TypeError(`BLE transport returned an invalid ${field}`);
  }
}

function nullableInteger(value, field, min, max) {
  if (value !== null && value !== undefined
      && (!Number.isInteger(value) || value < min || value > max)) {
    throw new TypeError(`BLE transport returned an invalid ${field}`);
  }
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || value === '') return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

module.exports = {
  DEFAULT_NAME,
  HelloFairyAccessory,
  HAP_OPERATION_TIMEOUT_MS,
  DELIVERY_TIMEOUT_MS,
  REFRESH_COOLDOWN_MS,
  STATE_TTL_MS,
  createScanner,
  createTransport,
  sanitizeName,
  validateSnapshot,
};
