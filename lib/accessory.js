'use strict';

// Shown until the light has confirmed a state: off, at full brightness.
const DEFAULT_BRIGHTNESS = 100;
const DEFAULT_NAME = 'Hello Fairy';
// A command is delivered in the background, so it can wait longer than HomeKit.
const DELIVERY_TIMEOUT_MS = 25000;
const DELIVERY_RETRIES = 2;
const DELIVERY_BACKOFF_MS = 2000;
// Errors that mean the light answered but did not confirm the change.
const FINAL_ERROR_NAMES = new Set(['CommandNotVerifiedError', 'UnsupportedCommandError']);
// Each periodic check is moved later by up to this share of the interval, so
// several lights do not connect together.
const REFRESH_JITTER_SHARE = 0.1;
// Consecutive failed periodic checks before one warning is logged.
const REFRESH_WARN_AFTER = 3;

function createTransport(config, dependencies) {
  const ble = require('./ble');
  if (!ble || typeof ble.createTransport !== 'function') {
    throw new TypeError('The BLE transport does not expose createTransport(config)');
  }
  return ble.createTransport(config, dependencies);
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
    // The last state the light confirmed (restored from the Homebridge cache).
    // HomeKit is always answered from it: the light is never read in the
    // background, only connected to when a command has to be delivered.
    this.snapshot = null;
    // False only after a failed delivery; cleared by the next successful one.
    this.transportAvailable = false;
    this.unreachableLogged = false;
    this.closed = false;
    // Periodic check of the real state; 0 (or absent) disables it.
    this.refreshIntervalMs = positiveInteger(dependencies.refreshIntervalMs, 0);
    this.random = typeof dependencies.random === 'function' ? dependencies.random : Math.random;
    this.refreshTimer = null;
    this.checking = false;
    this.refreshFailures = 0;

    const factory = dependencies.createTransport || createTransport;
    try {
      this.transport = dependencies.transport
        || factory(config, { log: (message) => this.logDebug(message) });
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
    // Startup never connects: the remembered state is shown as it was left.
    this.restoreState(accessory.context && accessory.context.helloFairy
      && accessory.context.helloFairy.state);
    this.showKnownState();
    this.setStatus(this.transportAvailable);
    this.ready = Promise.resolve();
    // The first check comes one interval after startup, never at startup.
    if (this.transport) this.scheduleRefresh();
  }

  scheduleRefresh() {
    if (this.closed || this.refreshIntervalMs <= 0) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    const jitter = Math.floor(this.random() * this.refreshIntervalMs * REFRESH_JITTER_SHARE);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.checkState().catch(() => {});
    }, this.refreshIntervalMs + jitter);
    if (typeof this.refreshTimer.unref === 'function') this.refreshTimer.unref();
  }

  // Reads the real state of the light once, through the same queue as the
  // commands, and disconnects right away. Never writes and never raises a fault.
  async checkState() {
    try {
      if (this.closed) return;
      if (this.isBusy()) {
        this.logDebug('state check skipped: a command is pending');
        return;
      }
      if (typeof this.transport.isConnected === 'function' && this.transport.isConnected()) {
        // A recent command left the link open and its read-back is fresh.
        this.logDebug('state check skipped: the connection is already open');
        return;
      }
      this.checking = true;
      const startedAt = Date.now();
      let observed = null;
      let failure = null;
      try {
        observed = await this.enqueue(async () => {
          if (this.closed || this.isBusy()) return null;
          return this.transport.refresh({
            signal: this.closeController.signal,
            timeoutMs: Math.min(this.deliveryTimeoutMs, 30000),
            disconnectAfter: true,
          });
        });
      } catch (error) {
        failure = error;
      }
      if (this.closed) return;
      const duration = Date.now() - startedAt;
      if (failure || observed === null) {
        if (failure) this.noteRefreshFailure(failure, duration);
        return;
      }
      let applied = false;
      const previous = this.snapshot;
      try {
        applied = this.applySnapshot(observed);
      } catch (error) {
        this.noteRefreshFailure(error, duration);
        return;
      }
      if (!applied) {
        this.noteRefreshFailure(new Error('the light did not report a usable state'), duration);
        return;
      }
      this.refreshFailures = 0;
      if (previous && describeState(previous) !== describeState(this.snapshot)) {
        this.logInfo(`state changed outside HomeKit: ${describeState(previous)} -> ${describeState(this.snapshot)}`);
      }
      this.logDebug(`state check done in ${duration} ms`);
    } finally {
      this.checking = false;
      this.scheduleRefresh();
    }
  }

  isBusy() {
    return this.delivering || this.target !== null;
  }

  noteRefreshFailure(error, duration) {
    this.refreshFailures += 1;
    this.logDebug(`state check failed after ${duration} ms: ${describeError(error)}`);
    if (this.refreshFailures === REFRESH_WARN_AFTER) {
      this.logWarn(`state check failed ${REFRESH_WARN_AFTER} times in a row: ${describeError(error)}`);
    }
  }

  restoreState(state) {
    if (!state || typeof state !== 'object' || typeof state.on !== 'boolean') return;
    const brightness = Number.isInteger(state.brightness) && state.brightness >= 0 && state.brightness <= 100
      ? state.brightness
      : null;
    this.snapshot = {
      id: this.config.id,
      available: true,
      on: state.on,
      brightness,
      mode: typeof state.mode === 'string' ? state.mode : null,
      observed_at: null,
    };
  }

  // Remembers the confirmed state in the accessory context so it survives a
  // Homebridge restart.
  persistState() {
    const { on, brightness, mode } = this.snapshot;
    const context = this.accessory.context || (this.accessory.context = {});
    const previous = (context.helloFairy && context.helloFairy.state) || {};
    const kept = Number.isInteger(brightness) ? brightness : (Number.isInteger(previous.brightness) ? previous.brightness : null);
    const state = { on, brightness: kept, mode: mode ?? null };
    if (previous.on === state.on && previous.brightness === state.brightness && previous.mode === state.mode) return;
    context.helloFairy = { ...(context.helloFairy || {}), state };
    if (this.registered && typeof this.api.updatePlatformAccessories === 'function') {
      this.api.updatePlatformAccessories([this.accessory]);
    }
  }

  knownBrightness() {
    if (this.snapshot && Number.isInteger(this.snapshot.brightness)) return this.snapshot.brightness;
    const state = this.accessory.context && this.accessory.context.helloFairy
      && this.accessory.context.helloFairy.state;
    return state && Number.isInteger(state.brightness) ? state.brightness : DEFAULT_BRIGHTNESS;
  }

  showKnownState() {
    const C = this.Characteristic;
    this.service.updateCharacteristic(C.On, this.snapshot ? this.snapshot.on === true : false);
    if (this.config.brightnessEnabled) this.service.updateCharacteristic(C.Brightness, this.knownBrightness());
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
      this.service.getCharacteristic(C.StatusActive).onGet(() => this.isAvailable());
    }
    if (C.StatusFault) {
      this.service.getCharacteristic(C.StatusFault).onGet(() => this.faultValue());
    }
  }

  // Answers from the last known state; the light is assumed unchanged since.
  getField(field) {
    if (!this.transport) throw this.communicationError();
    // While a command is being delivered HomeKit sees the requested value.
    if (this.delivering && this.desired && this.desired[field] !== undefined) {
      return this.desired[field];
    }
    if (field === 'brightness') return this.knownBrightness();
    return this.snapshot ? this.snapshot.on === true : false;
  }

  setOn(value) {
    if (typeof value !== 'boolean' || !this.transport) return Promise.reject(this.communicationError());
    this.logInfo(value ? 'turn on requested' : 'turn off requested');
    const brightness = value && this.desired ? this.desired.brightness : undefined;
    this.request(value ? { on: true, brightness } : { on: false });
    return undefined;
  }

  setBrightness(value) {
    if (!this.config.brightnessEnabled || !this.transport
        || !Number.isInteger(value) || value < 0 || value > 100) {
      return Promise.reject(this.communicationError());
    }
    this.logInfo(`brightness ${value}% requested`);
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

    const startedAt = Date.now();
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
          this.logInfo(`command failed (${describeError(error)}), retrying (${attempt + 1} of ${DELIVERY_RETRIES})`);
          await this.backoff(this.deliveryBackoffMs * (attempt + 1));
          if (this.closed) return;
          if (this.target) return; // superseded while waiting
          continue;
        }
        this.failDelivery(error);
        return;
      }
      try {
        const applied = this.applySnapshot(observed);
        // A newer request is waiting: keep showing it, not the older result.
        if (this.target) this.showDesired();
        if (!applied || !verify(this.snapshot)) {
          throw new Error('the light did not confirm the change');
        }
        const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        this.logInfo(`now ${describeState(this.snapshot)} (delivered in ${seconds} s)`);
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
      if (!this.applySnapshot(observed)) return false;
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
    this.showKnownState();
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

  syncDeviceName() {
    if (!this.transport || typeof this.transport.getDeviceName !== 'function') return null;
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

  // Takes a state the light confirmed. Returns whether it carried a usable one.
  applySnapshot(snapshot) {
    const validated = validateSnapshot(snapshot, this.config.id);
    this.syncDeviceName();
    if (!validated || !validated.available || typeof validated.on !== 'boolean') return false;
    this.snapshot = validated;
    this.transportAvailable = true;
    if (this.unreachableLogged) {
      this.unreachableLogged = false;
      this.logInfo('reachable again');
    }
    this.updateKnownCharacteristics(this.snapshot);
    this.persistState();
    this.setStatus(true);
    return true;
  }

  updateKnownCharacteristics(snapshot) {
    const C = this.Characteristic;
    if (snapshot.on !== null) this.service.updateCharacteristic(C.On, snapshot.on);
    if (this.config.brightnessEnabled) this.service.updateCharacteristic(C.Brightness, this.knownBrightness());
  }

  // The light is reported faulty only after a failed delivery, never because
  // its state is unknown or old.
  isAvailable() {
    return this.transportAvailable;
  }

  faultValue() {
    const fault = this.Characteristic.StatusFault;
    return this.isAvailable()
      ? (fault && fault.NO_FAULT !== undefined ? fault.NO_FAULT : 0)
      : (fault && fault.GENERAL_FAULT !== undefined ? fault.GENERAL_FAULT : 1);
  }

  setStatus(available) {
    const C = this.Characteristic;
    const current = Boolean(available);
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

  logDebug(message) {
    if (this.log && typeof this.log.debug === 'function') {
      this.log.debug(`${this.accessory.displayName}: ${message}`);
    }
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
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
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

function describeState(snapshot) {
  if (!snapshot || snapshot.on !== true) return 'off';
  return Number.isInteger(snapshot.brightness) ? `on, brightness ${snapshot.brightness}%` : 'on';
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
  DELIVERY_TIMEOUT_MS,
  createScanner,
  createTransport,
  sanitizeName,
  validateSnapshot,
};
