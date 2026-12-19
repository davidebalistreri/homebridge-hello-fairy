'use strict';

const { performance } = require('node:perf_hooks');
const {
  SERVICE_UUID,
  WRITE_UUID,
  NOTIFY_UUID,
  ProtocolError,
  encodeStatusRequest,
  encodePower,
  encodePreset,
  decodeStatus,
} = require('./protocol');

const BLUEZ = 'org.bluez';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const SERVICE = 'org.bluez.GattService1';
const CHARACTERISTIC = 'org.bluez.GattCharacteristic1';
const DEVICE_ADDRESS = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const ADAPTER_NAME = /^hci[0-9]+$/i;
const monotonicNow = () => performance.now();
const MIN_CONTROL_WRITE_MARGIN_MS = 1000;
const CONNECT_CLEANUP_SETTLE_MS = 2000;
const RELEASE_POLL_MS = 250;
// A Connect that fails this quickly never reached the radio for long (for
// example le-connection-abort) and is worth one more attempt.
const FAST_CONNECT_FAILURE_MS = 2000;
const FAST_CONNECT_FAILURE = /le-connection-abort|software caused connection abort|connectionattemptfailed/i;
// Safety net only: a ServicesResolved/Connected signal wakes the wait at once.
const SERVICES_POLL_MS = 250;
const BRIGHTNESS_READBACK_ATTEMPTS = 3;
const BRIGHTNESS_READBACK_DELAY_MS = 150;
const ignoreStaleBusError = () => {};

// Proxy allowlist surface: D-Bus GetNameOwner('org.bluez') and AddMatch/RemoveMatch
// at `/org/freedesktop/DBus`; Introspectable.Introspect on the requested org.bluez
// paths; ObjectManager.GetManagedObjects at `/`; Adapter1
// SetDiscoveryFilter/StartDiscovery/StopDiscovery; Device1 Connect/Disconnect;
// GattCharacteristic1 StartNotify/StopNotify/WriteValue. Only PropertiesChanged
// from the configured Device1 and verified notify characteristic is matched.
// D-Bus daemon calls use the public bus.call(Message) API.

// Prevents duplicate transport instances in this process; D-Bus policy must
// provide any required exclusivity against other processes.
const activeOwners = new Map();

class BleTransportError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'BleTransportError';
  }
}

class OperationTimeoutError extends BleTransportError {
  constructor(message = 'BLE operation timed out') {
    super(message);
    this.name = 'OperationTimeoutError';
  }
}

class RequestAbortedError extends BleTransportError {
  constructor() {
    super('BLE request was aborted');
    this.name = 'AbortError';
  }
}

class ControllerBusyError extends BleTransportError {
  constructor() {
    super('BLE controller already has an owner in this process');
    this.name = 'ControllerBusyError';
  }
}

class UnsupportedCommandError extends BleTransportError {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedCommandError';
  }
}

class CommandNotVerifiedError extends BleTransportError {
  constructor(message) {
    super(message);
    this.name = 'CommandNotVerifiedError';
  }
}

function normalizeAddress(address) {
  if (typeof address !== 'string' || !DEVICE_ADDRESS.test(address)) {
    throw new TypeError('address must be a Bluetooth MAC address');
  }
  return address.toUpperCase();
}

function normalizeAdapter(adapter) {
  const value = adapter === undefined || adapter === null || adapter === '' ? 'hci0' : String(adapter);
  const match = value.match(/^(?:\/org\/bluez\/)?(hci[0-9]+)$/i);
  if (!match || !ADAPTER_NAME.test(match[1])) {
    throw new TypeError('adapter must be hciN or /org/bluez/hciN');
  }
  return `/org/bluez/${match[1].toLowerCase()}`;
}

function normalizeConfig(config) {
  if (!config || typeof config !== 'object') throw new TypeError('transport config is required');
  if (typeof config.id !== 'string' || config.id.trim() === '') throw new TypeError('id is required');
  if (typeof config.brightnessEnabled !== 'boolean') {
    throw new TypeError('brightnessEnabled must be a boolean');
  }
  const address = normalizeAddress(config.address);
  const busAddress = config.busAddress === undefined || config.busAddress === null || config.busAddress === ''
    ? null
    : String(config.busAddress);
  if (busAddress !== null && busAddress.trim() === '') throw new TypeError('busAddress must not be empty');
  return {
    id: config.id.trim(),
    address,
    brightnessEnabled: config.brightnessEnabled,
    busAddress,
    adapterPath: normalizeAdapter(config.adapter),
    scanTimeoutMs: boundedInteger(config.scanTimeoutMs, 4000, 1000, 8000, 'scanTimeoutMs'),
    connectTimeoutMs: boundedInteger(config.connectTimeoutMs, 12000, 500, 15000, 'connectTimeoutMs'),
    writeTimeoutMs: boundedInteger(config.writeTimeoutMs, 500, 100, 8000, 'writeTimeoutMs'),
    notifyTimeoutMs: boundedInteger(config.notifyTimeoutMs, 1000, 100, 8000, 'notifyTimeoutMs'),
    operationTimeoutMs: boundedInteger(config.operationTimeoutMs, 25000, 100, 30000, 'operationTimeoutMs'),
    idleDisconnectMs: boundedInteger(config.idleDisconnectMs, 60000, 0, 600000, 'idleDisconnectMs'),
    // BlueZ can report a link as connected for a moment after a disconnect.
    releaseWaitMs: boundedInteger(config.releaseWaitMs, 3000, 0, 5000, 'releaseWaitMs'),
    stateTtlMs: boundedInteger(config.stateTtlMs, 120000, 1000, 3600000, 'stateTtlMs'),
    discoveryPollMs: boundedInteger(config.discoveryPollMs, 250, 100, 2000, 'discoveryPollMs'),
    connectRetryDelayMs: boundedInteger(config.connectRetryDelayMs, 250, 0, 2000, 'connectRetryDelayMs'),
  };
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer in [${minimum}, ${maximum}]`);
  }
  return value;
}

function normalizeRequestOptions(options, defaultTimeoutMs) {
  if (options === undefined) options = {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('request options must be an object');
  }
  const timeoutMs = boundedInteger(options.timeoutMs, defaultTimeoutMs, 1, 30000, 'timeoutMs');
  const signal = options.signal === undefined ? null : options.signal;
  if (signal !== null && (!signal || typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function'
    || typeof signal.removeEventListener !== 'function')) {
    throw new TypeError('signal must be an AbortSignal');
  }
  return { timeoutMs, signal, disconnectAfter: options.disconnectAfter === true };
}

function unwrap(value) {
  let current = value;
  while (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, 'value')) {
    current = current.value;
  }
  return current;
}

function property(properties, name) {
  if (!properties || !Object.prototype.hasOwnProperty.call(properties, name)) return undefined;
  return unwrap(properties[name]);
}

// The advertised GAP name reported by the controller; Alias is skipped because
// BlueZ falls back to the address and allows local overrides.
function deviceNameFrom(properties) {
  const name = properties && property(properties, 'Name');
  if (typeof name !== 'string') return null;
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return clean || null;
}

function normalizeObjectPathForAddress(adapterPath, address) {
  return `${adapterPath}/dev_${address.replace(/:/g, '_')}`;
}

function propertiesMatch(path) {
  return `type='signal',sender='org.bluez',path='${path}',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'`;
}

function isSignal(message) {
  return Boolean(message && (message.type === 4 || message.type === 'signal' || message.type === 'SIGNAL'));
}

function normalizeByteArray(value) {
  const unwrapped = unwrap(value);
  if (Buffer.isBuffer(unwrapped)) return Buffer.from(unwrapped);
  if (unwrapped instanceof Uint8Array) return Buffer.from(unwrapped);
  if (Array.isArray(unwrapped) && unwrapped.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(unwrapped);
  }
  return null;
}

function dbusTransportError(original) {
  const error = new BleTransportError('D-Bus transport failed');
  error.code = 'DBUS_TRANSPORT_FAILED';
  if (original) {
    // Only used to classify the failure; never part of a message or log line.
    Object.defineProperty(error, 'dbusDetail', {
      value: `${original.type || ''} ${original.text || ''}`,
      enumerable: false,
    });
  }
  return error;
}

function deadline(promise, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new OperationTimeoutError(message)), milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isConnectedTarget(objects, targetPath, address) {
  const properties = objects[targetPath] && objects[targetPath][DEVICE];
  const cachedAddress = properties && property(properties, 'Address');
  return typeof cachedAddress === 'string'
    && normalizeAddress(cachedAddress) === address
    && property(properties, 'Connected') === true;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class HelloFairyBleTransport {
  constructor(config, dependencies = {}) {
    this.config = normalizeConfig(config);
    this.dependencies = dependencies;
    this._debugLog = typeof dependencies.log === 'function' ? dependencies.log : null;
    this._closed = false;
    this._queue = Promise.resolve();
    this._activeContext = null;
    this._dropPromise = null;
    this._ownerReleasePending = false;
    this._connectOutcomeUncertain = false;
    this._connectAttempt = null;
    this._requests = new Set();
    this._idleTimer = null;
    this._idleGeneration = 0;
    this._ownerKey = this.config.address;
    this._ownerClaimed = false;
    this._bus = null;
    this._dbus = null;
    this._messageHandler = null;
    this._busErrorHandler = null;
    this._propertiesMatchRules = [];
    this._manager = null;
    this._adapter = null;
    this._device = null;
    this._deviceConnected = false;
    this._discoveryActive = false;
    this._discovering = false;
    this._discoveryWaiters = new Set();
    this._servicesWaiters = new Set();
    this._waitingForServices = false;
    this._writeCharacteristic = null;
    this._notifyCharacteristic = null;
    this._notifyStarted = false;
    this._notifyPath = null;
    this._notificationQueue = [];
    this._notificationWaiter = null;
    this._targetPath = null;
    this._available = false;
    this._lastSnapshot = null;
    this._deviceName = null;
  }

  getDeviceName() {
    return this._deviceName;
  }

  // Phase timings for diagnosing slow connections; durations only.
  _debug(message) {
    if (!this._debugLog) return;
    try { this._debugLog(message); } catch (_) { /* logging never affects a request */ }
  }

  _phase(label, startedAt) {
    this._debug(`BLE ${label}: ${Math.round(monotonicNow() - startedAt)} ms`);
  }

  getLight() {
    return this._snapshot();
  }

  // Whether the link is open and ready, so a status read would not connect.
  isConnected() {
    return Boolean(this._bus && this._deviceConnected && this._writeCharacteristic && this._notifyStarted);
  }

  // options.disconnectAfter closes the link as soon as the read is done.
  refresh(options = {}) {
    return this._enqueue(async (context) => {
      const status = await this._readStatus(context);
      this._publish(status);
      return this._snapshot();
    }, options);
  }

  async command(command, options = {}) {
    const normalized = validateCommand(command, this.config.brightnessEnabled);
    return this._enqueue(async (context) => {
      if (Object.prototype.hasOwnProperty.call(normalized, 'on')) {
        await this._ensureConnected(context);
        this._requireWriteBudget(context);
        await this._writeFrame(encodePower(normalized.on), context);
        const status = await this._readStatus(context);
        this._publish(status);
        context.controlWriteUnverified = false;
        if (status.on !== normalized.on) {
          throw this._commandNotVerified('power read-back did not match the request');
        }
        return this._snapshot();
      }

      await this._ensureConnected(context);
      const before = await this._readStatus(context);
      this._publish(before);
      if (before.mode === 'color') {
        throw new UnsupportedCommandError('brightness changes in color mode are disabled until its scale is verified');
      }
      if (before.mode !== 'preset' || !Number.isInteger(before.scene)) {
        throw new UnsupportedCommandError('brightness is supported only for a verified preset scene');
      }

      this._requireWriteBudget(context);
      await this._writeFrame(encodePreset(before.scene, normalized.brightness), context);
      let after = await this._readStatus(context);
      this._publish(after);

      let verified = false;
      for (let attempt = 0; attempt < BRIGHTNESS_READBACK_ATTEMPTS; attempt += 1) {
        verified = after.mode === 'preset'
          && after.scene === before.scene
          && after.brightness === normalized.brightness;
        if (verified) break;
        if (attempt + 1 === BRIGHTNESS_READBACK_ATTEMPTS) break;
        await this._pauseForReadback(context, BRIGHTNESS_READBACK_DELAY_MS);
        after = await this._readStatus(context);
        this._publish(after);
      }
      if (!verified) {
        context.controlWriteUnverified = false;
        const mode = typeof after.mode === 'string' ? after.mode : 'unknown';
        const scene = Number.isInteger(after.scene) ? after.scene : 'unknown';
        const brightness = Number.isInteger(after.brightness) ? `${after.brightness}%` : 'unknown';
        throw this._commandNotVerified(
          `brightness request ${normalized.brightness}% was not verified (controller reported mode=${mode}, scene=${scene}, brightness=${brightness})`,
        );
      }
      context.controlWriteUnverified = false;
      if (!after.on) {
        this._requireWriteBudget(context);
        await this._writeFrame(encodePower(true), context);
        after = await this._readStatus(context);
        this._publish(after);
        context.controlWriteUnverified = false;
      }
      if (!after.on || after.mode !== 'preset' || after.scene !== before.scene || after.brightness !== normalized.brightness) {
        throw this._commandNotVerified('brightness and power read-back did not match the request');
      }
      return this._snapshot();
    }, options);
  }

  _commandNotVerified(message) {
    const error = new CommandNotVerifiedError(message);
    error.observed = this._snapshot();
    return error;
  }

  async _pauseForReadback(context, milliseconds) {
    this._assertActive(context);
    const remaining = context.deadlineAt - monotonicNow();
    if (remaining <= 0) {
      this._assertActive(context);
      throw new OperationTimeoutError('BLE request deadline expired during brightness verification');
    }
    let timer;
    const pause = new Promise((resolve) => {
      timer = setTimeout(resolve, Math.min(milliseconds, remaining));
    });
    try {
      await Promise.race([pause, context.abortPromise]);
    } finally {
      clearTimeout(timer);
    }
    this._assertActive(context);
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this._invalidateIdleTimer();
    for (const context of this._requests) context.cancel(false);
    await this._queue.catch(() => {});
    await this._dropSession();
  }

  _snapshot() {
    const now = Date.now();
    const observedAt = this._lastSnapshot ? Date.parse(this._lastSnapshot.observed_at) : NaN;
    const fresh = Number.isFinite(observedAt) && now - observedAt <= this.config.stateTtlMs;
    const snapshot = this._lastSnapshot || {
      id: this.config.id,
      available: false,
      on: null,
      brightness: null,
      mode: null,
      observed_at: null,
    };
    return {
      id: this.config.id,
      available: Boolean(this._available && fresh),
      on: snapshot.on,
      brightness: snapshot.brightness,
      mode: snapshot.mode,
      observed_at: snapshot.observed_at,
    };
  }

  _publish(status) {
    this._lastSnapshot = {
      id: this.config.id,
      on: status.on,
      brightness: status.brightness,
      mode: status.mode,
      observed_at: new Date().toISOString(),
    };
    this._available = true;
  }

  _markUnavailable() {
    this._available = false;
  }

  _enqueue(operation, options = {}) {
    if (this._closed) return Promise.reject(new BleTransportError('BLE transport is closed'));

    let requestOptions;
    try {
      requestOptions = normalizeRequestOptions(options, this.config.operationTimeoutMs);
    } catch (error) {
      return Promise.reject(error);
    }

    const context = {
      cancelled: false,
      started: false,
      completed: false,
      controlWriteUnverified: false,
      connectionUncertain: false,
      deadlineAt: monotonicNow() + requestOptions.timeoutMs,
      signal: requestOptions.signal,
      error: null,
      rejectAbort: null,
    };
    this._requests.add(context);
    let rejectAbortPromise;
    context.abortPromise = new Promise((_, reject) => { rejectAbortPromise = reject; });
    context.abortPromise.catch(() => {});
    context.cancel = (timedOut = false, error = null) => {
      if (context.cancelled) return;
      context.cancelled = true;
      if (!error) error = timedOut
        ? new OperationTimeoutError('BLE request deadline expired')
        : new RequestAbortedError();
      if (context.controlWriteUnverified) {
        error.uncertain = true;
        error.message = `${error.message}; a control write may have been applied but was not verified`;
      } else {
        error.uncertain = false;
      }
      if (context.connectionUncertain) {
        error.connectionUncertain = true;
        if (!error.message.includes('a residual session may remain')) {
          error.message = `${error.message}; BLE connection state is unknown and a residual session may remain`;
        }
      }
      context.error = error;
      rejectAbortPromise(error);
      if (context.started) {
        this._markUnavailable();
        this._dropSession().catch(() => {});
      }
      if (context.rejectAbort) context.rejectAbort(error);
    };

    this._invalidateIdleTimer();
    let resolveCaller;
    let rejectCaller;
    let callerSettled = false;
    let deadlineTimer = null;
    let abortListener = null;
    const callerPromise = new Promise((resolve, reject) => {
      resolveCaller = resolve;
      rejectCaller = reject;
    });
    const cleanupCaller = () => {
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      deadlineTimer = null;
      if (requestOptions.signal && abortListener) {
        requestOptions.signal.removeEventListener('abort', abortListener);
      }
      abortListener = null;
      this._requests.delete(context);
    };
    context.rejectAbort = (error) => {
      if (callerSettled) return;
      callerSettled = true;
      cleanupCaller();
      rejectCaller(error);
    };
    deadlineTimer = setTimeout(() => context.cancel(true), requestOptions.timeoutMs);
    if (requestOptions.signal) {
      abortListener = () => context.cancel(false);
      requestOptions.signal.addEventListener('abort', abortListener, { once: true });
      if (requestOptions.signal.aborted) abortListener();
    }

    const queuedOperation = this._queue.then(async () => {
      if (context.cancelled) throw context.error;
      if (this._closed) throw new BleTransportError('BLE transport is closed');
      context.started = true;

      this._activeContext = context;
      let idleEligible = false;
      let work = null;
      try {
        this._assertActive(context);
        const remaining = context.deadlineAt - monotonicNow();
        if (remaining <= 0) {
          context.cancel(true);
          throw context.error;
        }
        work = Promise.resolve().then(() => operation(context));
        work.catch(() => {});
        const abortableWork = Promise.race([work, context.abortPromise]);
        const result = await deadline(abortableWork, remaining, 'BLE request deadline expired');
        this._assertActive(context);
        context.completed = true;
        idleEligible = true;
        return result;
      } catch (error) {
        if (context.cancelled) error = context.error || error;
        else if (error instanceof OperationTimeoutError) context.cancel(true, error);
        if (context.cancelled) {
          this._markUnavailable();
          await this._dropSession();
          if (work) await work.catch(() => {});
          throw context.error || error;
        }
        if (context.controlWriteUnverified) {
          if (!(error instanceof Error)) error = new BleTransportError('BLE operation failed');
          error.uncertain = true;
          if (!error.message.includes('a control write may have been applied but was not verified')) {
            error.message = `${error.message}; a control write may have been applied but was not verified`;
          }
        }
        const verifiedStateMismatch = error instanceof CommandNotVerifiedError
          || error instanceof UnsupportedCommandError;
        if (!verifiedStateMismatch) {
          this._markUnavailable();
          await this._dropSession();
        }
        idleEligible = verifiedStateMismatch;
        throw error;
      } finally {
        if (this._activeContext === context) this._activeContext = null;
        if (this._ownerReleasePending && !this._bus) {
          this._ownerReleasePending = false;
          if (!this._connectOutcomeUncertain
            || (this._closed && (!this._connectAttempt || this._connectAttempt.status !== 'pending'))) {
            this._releaseOwner();
          }
        }
        if (idleEligible && !this._closed) {
          if (requestOptions.disconnectAfter) await this._dropSession();
          else await this._scheduleIdleDisconnect();
        }
      }
    });
    this._queue = queuedOperation.catch(() => {});
    queuedOperation.then((result) => {
      if (callerSettled) return;
      callerSettled = true;
      cleanupCaller();
      resolveCaller(result);
    }, (error) => {
      if (callerSettled) return;
      callerSettled = true;
      cleanupCaller();
      rejectCaller(error);
    });
    return callerPromise;
  }

  _assertActive(context) {
    if (context && !context.cancelled && monotonicNow() >= context.deadlineAt) context.cancel(true);
    if (context && context.cancelled) throw context.error || new OperationTimeoutError('BLE operation was cancelled');
    if (this._closed) throw new BleTransportError('BLE transport is closed');
  }

  _requireWriteBudget(context) {
    this._assertActive(context);
    if (context.deadlineAt - monotonicNow() < MIN_CONTROL_WRITE_MARGIN_MS) {
      const error = new OperationTimeoutError('not enough request time remains to start a BLE control write');
      context.cancel(true, error);
      throw error;
    }
  }

  _invalidateIdleTimer() {
    this._idleGeneration += 1;
    if (this._idleTimer !== null) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  async _scheduleIdleDisconnect() {
    if (this.config.idleDisconnectMs === 0) {
      await this._dropSession();
      return;
    }
    if (!this._bus) return;
    const generation = ++this._idleGeneration;
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (generation !== this._idleGeneration || this._closed) return;
      const disconnect = this._queue.then(async () => {
        if (generation === this._idleGeneration && !this._closed) await this._dropSession();
      });
      this._queue = disconnect.catch(() => {});
      disconnect.catch(() => {});
    }, this.config.idleDisconnectMs);
    if (typeof this._idleTimer.unref === 'function') this._idleTimer.unref();
  }

  async _ensureConnected(context) {
    this._assertActive(context);
    if (this._bus && this._deviceConnected && this._writeCharacteristic && this._notifyStarted) return;
    await this._dropSession();
    await this._connect(context);
  }

  _getDbus() {
    if (this._dbus) return this._dbus;
    if (this.dependencies.dbusNext) {
      this._dbus = this.dependencies.dbusNext;
    } else {
      try {
        this._dbus = require('@particle/dbus-next');
      } catch (error) {
        throw new BleTransportError('@particle/dbus-next v0.11.4 is required for the BlueZ transport', { cause: error });
      }
    }
    return this._dbus;
  }

  async _connect(context) {
    if (this._connectAttempt && this._connectAttempt.status === 'pending') {
      throw new ControllerBusyError();
    }
    if (this._connectAttempt) this._connectAttempt = null;
    this._claimOwner();
    const connectStartedAt = monotonicNow();
    try {
      this._assertActive(context);
      const dbus = this._getDbus();
      if (this.config.busAddress) {
        if (typeof dbus.sessionBus !== 'function') throw new BleTransportError('dbus-next sessionBus() is unavailable for an explicit bus address');
        this._bus = dbus.sessionBus({ busAddress: this.config.busAddress, authMethods: ['EXTERNAL'] });
      } else {
        if (typeof dbus.systemBus !== 'function') throw new BleTransportError('dbus-next systemBus() is unavailable');
        this._bus = dbus.systemBus({ authMethods: ['EXTERNAL'] });
      }
      if (!this._bus || typeof this._bus.getProxyObject !== 'function') {
        throw new BleTransportError('D-Bus system bus could not be created');
      }
      this._messageHandler = (message) => this._onMessage(message);
      this._bus.on('message', this._messageHandler);
      this._busErrorHandler = () => {
        this._markUnavailable();
        const error = dbusTransportError();
        this._rejectNotificationWaiter(error);
        if (this._activeContext && !this._activeContext.cancelled) {
          this._activeContext.cancel(false, error);
        } else {
          this._dropSession().catch(() => {});
        }
      };
      if (typeof this._bus.on === 'function') this._bus.on('error', this._busErrorHandler);

      let objects = await this._getManagedObjects(context);
      if (!objects[this.config.adapterPath] || !objects[this.config.adapterPath][ADAPTER]) {
        throw new BleTransportError(`configured BlueZ adapter ${this.config.adapterPath} is unavailable`);
      }
      this._adapter = await this._getInterface(this.config.adapterPath, ADAPTER, context);

      const targetPath = normalizeObjectPathForAddress(this.config.adapterPath, this.config.address);
      this._targetPath = targetPath;
      if (isConnectedTarget(objects, targetPath, this.config.address)) {
        objects = await this._waitForRelease(targetPath, context);
        if (isConnectedTarget(objects, targetPath, this.config.address)) {
          // BlueZ keeps a link open after the client that opened it exits (for
          // example a restarted Homebridge). GATT is shared, so reuse the link.
          this._deviceName = deviceNameFrom(objects[targetPath][DEVICE]) || this._deviceName;
          await this._addPropertiesMatch(targetPath, context);
          this._device = await this._getInterface(targetPath, DEVICE, context);
          this._deviceConnected = true;
          this._connectOutcomeUncertain = false;
          await this._openGattSession(targetPath, context);
          this._phase('connect (existing link) total', connectStartedAt);
          return;
        }
      }
      const cachedDeviceProperties = objects[targetPath] && objects[targetPath][DEVICE];
      const cachedAddress = cachedDeviceProperties && property(cachedDeviceProperties, 'Address');
      const hasCachedTarget = typeof cachedAddress === 'string'
        && normalizeAddress(cachedAddress) === this.config.address;
      const cachedConnected = hasCachedTarget ? property(cachedDeviceProperties, 'Connected') : undefined;
      if (hasCachedTarget && cachedConnected === true) {
        this._connectOutcomeUncertain = false;
        throw new ControllerBusyError();
      }
      const canConnectCachedTarget = hasCachedTarget && cachedConnected === false;
      if (canConnectCachedTarget) this._connectOutcomeUncertain = false;

      await this._addPropertiesMatch(targetPath, context);
      let deviceProperties = cachedDeviceProperties;
      if (!canConnectCachedTarget) {
        const filter = {
          Transport: new dbus.Variant('s', 'le'),
          Pattern: new dbus.Variant('s', this.config.address),
        };
        await this._callBus(this._adapter.SetDiscoveryFilter && this._adapter.SetDiscoveryFilter.bind(this._adapter), [filter], this.config.writeTimeoutMs, 'setting the target BLE discovery filter', context);

        const discoveryStartedAt = monotonicNow();
        // The object tree read by the scan that saw the target is reused; the
        // check right before Connect below reads it again after introspection.
        const discoveredObjects = await this._discoverTarget(targetPath, context);
        this._phase('discovery', discoveryStartedAt);
        deviceProperties = discoveredObjects[targetPath] && discoveredObjects[targetPath][DEVICE];
      }
      if (!deviceProperties || normalizeAddress(String(property(deviceProperties, 'Address') || '')) !== this.config.address) {
        throw new BleTransportError('configured BLE controller was not discovered');
      }
      const connected = property(deviceProperties, 'Connected');
      if (connected === true) {
        this._connectOutcomeUncertain = false;
        throw new ControllerBusyError();
      }
      if (connected !== false) throw new BleTransportError('BLE controller connection state is unknown');
      this._connectOutcomeUncertain = false;

      this._device = await this._getInterface(targetPath, DEVICE, context);
      const connectMethod = this._device.Connect && this._device.Connect.bind(this._device);
      if (typeof connectMethod !== 'function') throw new BleTransportError('BLE Device1.Connect method is unavailable');
      const callStartedAt = monotonicNow();
      let outcome = await this._connectOnce(targetPath, connectMethod, context);
      if (outcome === 'retry') {
        // The first attempt failed at once and nothing was written yet.
        this._debug('BLE connect failed fast, retrying once');
        if (this.config.connectRetryDelayMs > 0) await sleep(this.config.connectRetryDelayMs);
        this._assertActive(context);
        outcome = await this._connectOnce(targetPath, connectMethod, context, false);
      }
      this._phase('connect', callStartedAt);
      await this._openGattSession(targetPath, context);
      this._phase('connect total', connectStartedAt);
    } catch (error) {
      await this._dropSession();
      throw error;
    }
  }

  async _connectOnce(targetPath, connectMethod, context, retryable = true) {
    // Recheck after proxy introspection to narrow the race with other bus clients.
    // This process-local lock cannot provide interprocess exclusivity.
    const latestObjects = await this._getManagedObjects(context);
    const latestDeviceProperties = latestObjects[targetPath] && latestObjects[targetPath][DEVICE];
    if (!latestDeviceProperties
      || normalizeAddress(String(property(latestDeviceProperties, 'Address') || '')) !== this.config.address) {
      throw new BleTransportError('configured BLE controller is no longer available');
    }
    this._deviceName = deviceNameFrom(latestDeviceProperties) || this._deviceName;
    const latestConnected = property(latestDeviceProperties, 'Connected');
    if (latestConnected === true) {
      this._connectOutcomeUncertain = false;
      throw new ControllerBusyError();
    }
    if (latestConnected !== false) throw new BleTransportError('BLE controller connection state is unknown');
    this._connectOutcomeUncertain = false;
    let connectInvoked = false;
    const startedAt = monotonicNow();
    let connectAttempt = null;
    try {
      connectAttempt = {
        bus: this._bus,
        device: this._device,
        context,
        promise: null,
        status: 'pending',
        cleanupStatus: null,
      };
      const connectPromise = Promise.resolve().then(() => {
        this._assertActive(context);
        connectInvoked = true;
        context.connectionUncertain = true;
        return connectMethod();
      });
      connectAttempt.promise = connectPromise;
      connectPromise.then(
        () => {
          connectAttempt.status = 'success';
          if (this._closed && this._connectAttempt === connectAttempt) {
            this._connectAttempt = null;
            this._releaseOwner();
          }
        },
        () => {
          connectAttempt.status = 'failure';
          if (this._closed && this._connectAttempt === connectAttempt) {
            this._connectAttempt = null;
            this._releaseOwner();
          }
        },
      );
      this._connectAttempt = connectAttempt;
      await this._callBus(() => connectPromise, [], this.config.connectTimeoutMs, 'connecting to the target BLE controller', context);
    } catch (error) {
      if (connectInvoked && retryable && this._isFastConnectFailure(error, startedAt, context)) {
        // BlueZ answered with an error: no link exists, so nothing is uncertain.
        if (this._connectAttempt === connectAttempt) this._connectAttempt = null;
        context.connectionUncertain = false;
        this._connectOutcomeUncertain = false;
        return 'retry';
      }
      if (connectInvoked) {
        // Connect can finish after its reply is lost. Cleanup observes the
        // original promise before deciding whether this instance may disconnect.
        if (connectAttempt.cleanupStatus !== 'disconnected') this._connectOutcomeUncertain = true;
        if (!(error instanceof Error)) error = new BleTransportError('BLE connection request failed');
        error.connectionUncertain = true;
        if (!error.message.includes('a residual session may remain')) {
          error.message = `${error.message}; BLE connection state is unknown and a residual session may remain`;
        }
        if (error instanceof OperationTimeoutError && !context.cancelled) context.cancel(true, error);
      }
      throw error;
    }
    this._deviceConnected = true;
    this._connectOutcomeUncertain = false;
    context.connectionUncertain = false;
    if (this._connectAttempt === connectAttempt) this._connectAttempt = null;
    return 'connected';
  }

  _isFastConnectFailure(error, startedAt, context) {
    if (!error || error.code !== 'DBUS_TRANSPORT_FAILED') return false;
    if (!FAST_CONNECT_FAILURE.test(error.dbusDetail || '')) return false;
    if (monotonicNow() - startedAt > FAST_CONNECT_FAILURE_MS) return false;
    if (context.cancelled || context.controlWriteUnverified || this._closed) return false;
    // Enough time must remain for a full second attempt and the write after it.
    return context.deadlineAt - monotonicNow() >= this.config.connectTimeoutMs + MIN_CONTROL_WRITE_MARGIN_MS;
  }

  async _openGattSession(targetPath, context) {
    const servicesStartedAt = monotonicNow();
    const resolvedObjects = await this._waitForServices(targetPath, context);
    this._phase('services resolved', servicesStartedAt);
    const notifyStartedAt = monotonicNow();
    try {
      // The tree that reported ServicesResolved already holds the GATT objects.
      this._resolveGattProfile(targetPath, resolvedObjects);
    } catch (error) {
      if (!(error instanceof BleTransportError)) throw error;
      this._resolveGattProfile(targetPath, await this._getManagedObjects(context));
    }
    // Independent D-Bus round trips run together; all settle before moving on.
    const [write, notify, match] = await Promise.allSettled([
      this._getInterface(this._writePath, CHARACTERISTIC, context),
      this._getInterface(this._notifyPath, CHARACTERISTIC, context),
      this._addPropertiesMatch(this._notifyPath, context),
    ]);
    for (const result of [write, notify, match]) if (result.status === 'rejected') throw result.reason;
    this._writeCharacteristic = write.value;
    this._notifyCharacteristic = notify.value;
    await this._callBus(this._notifyCharacteristic.StartNotify && this._notifyCharacteristic.StartNotify.bind(this._notifyCharacteristic), [], this.config.writeTimeoutMs, 'subscribing to BLE status notifications', context);
    this._notifyStarted = true;
    this._phase('notify started', notifyStartedAt);
    this._assertActive(context);
  }

  _claimOwner() {
    const owner = activeOwners.get(this._ownerKey);
    if (owner && owner !== this) throw new ControllerBusyError();
    activeOwners.set(this._ownerKey, this);
    this._ownerClaimed = true;
  }

  async _addPropertiesMatch(path, context) {
    const rule = propertiesMatch(path);
    const dbus = this._getDbus();
    const message = new dbus.Message({
      destination: 'org.freedesktop.DBus',
      path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus',
      member: 'AddMatch',
      signature: 's',
      body: [rule],
    });
    await this._callBus(
      this._bus.call && this._bus.call.bind(this._bus),
      [message],
      this.config.writeTimeoutMs,
      'installing a path-scoped D-Bus property signal match',
      context,
    );
    this._propertiesMatchRules.push(rule);
  }

  _releaseOwner() {
    if (this._ownerClaimed && activeOwners.get(this._ownerKey) === this) {
      activeOwners.delete(this._ownerKey);
    }
    this._ownerClaimed = false;
  }

  async _discoverTarget(targetPath, context) {
    let started = false;
    this._discovering = true;
    try {
      started = true;
      this._discoveryActive = true;
      await this._callBus(this._adapter.StartDiscovery && this._adapter.StartDiscovery.bind(this._adapter), [], this.config.writeTimeoutMs, 'starting filtered BLE discovery', context);
      const until = monotonicNow() + this.config.scanTimeoutMs;
      while (monotonicNow() < until) {
        this._assertActive(context);
        const objects = await this._getManagedObjects(context);
        const properties = objects[targetPath] && objects[targetPath][DEVICE];
        const address = properties && property(properties, 'Address');
        const rssi = properties && property(properties, 'RSSI');
        if (properties && typeof address === 'string'
          && normalizeAddress(address) === this.config.address
          && Number.isInteger(rssi)) return objects;

        await this._waitForSignal(this._discoveryWaiters, Math.min(this.config.discoveryPollMs, Math.max(1, until - monotonicNow())), context);
      }
      throw new OperationTimeoutError('configured BLE address was not seen before the scan deadline');
    } finally {
      this._discovering = false;
      this._discoveryWaiters.clear();
      if (started && this._adapter && this._bus) {
        try {
          await this._callBus(this._adapter.StopDiscovery && this._adapter.StopDiscovery.bind(this._adapter), [], this.config.writeTimeoutMs, 'stopping BLE discovery');
        } catch (_) {
          // Discovery is stopped best-effort; never disable the adapter.
        }
        this._discoveryActive = false;
      }
    }
  }

  async _waitForSignal(waiters, milliseconds, context) {
    if (milliseconds <= 0) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        waiters.delete(onSignal);
        if (error) reject(error);
        else resolve();
      };
      const onSignal = () => finish();
      const timer = setTimeout(() => finish(), milliseconds);
      waiters.add(onSignal);
      if (context.cancelled) finish(new OperationTimeoutError('BLE wait was cancelled'));
    });
  }

  // Waits briefly for a link that is still closing (for example the one this
  // transport dropped a moment ago). A link held by another client stays busy.
  async _waitForRelease(targetPath, context) {
    // Keep enough of the request budget to connect once the link is free.
    const until = Math.min(
      monotonicNow() + this.config.releaseWaitMs,
      context.deadlineAt - this.config.connectTimeoutMs,
    );
    let objects = null;
    while (monotonicNow() < until) {
      this._assertActive(context);
      await sleep(Math.min(RELEASE_POLL_MS, Math.max(0, until - monotonicNow())));
      this._assertActive(context);
      objects = await this._getManagedObjects(context);
      if (!isConnectedTarget(objects, targetPath, this.config.address)) return objects;
    }
    return objects || this._getManagedObjects(context);
  }

  // Returns the object tree read once the services are resolved. A change of
  // the device's ServicesResolved/Connected wakes the poll at once.
  async _waitForServices(targetPath, context) {
    const until = monotonicNow() + this.config.connectTimeoutMs;
    try {
      this._waitingForServices = true;
      while (monotonicNow() < until) {
        this._assertActive(context);
        const objects = await this._getManagedObjects(context);
        const properties = objects[targetPath] && objects[targetPath][DEVICE];
        if (!properties) throw new BleTransportError('BlueZ removed the target device while connecting');
        if (property(properties, 'Connected') !== true) throw new BleTransportError('BLE connection was lost during service discovery');
        if (property(properties, 'ServicesResolved') === true) return objects;
        await this._waitForSignal(this._servicesWaiters, Math.min(SERVICES_POLL_MS, Math.max(1, until - monotonicNow())), context);
      }
    } finally {
      this._waitingForServices = false;
      this._servicesWaiters.clear();
    }
    throw new OperationTimeoutError('BLE GATT services were not resolved in time');
  }

  _resolveGattProfile(devicePath, objects) {
    const serviceEntry = Object.entries(objects).find(([path, interfaces]) => (
      path.startsWith(`${devicePath}/service`)
      && interfaces[SERVICE]
      && String(property(interfaces[SERVICE], 'UUID') || '').toLowerCase() === SERVICE_UUID
      && property(interfaces[SERVICE], 'Device') === devicePath
    ));
    if (!serviceEntry) throw new BleTransportError('target controller does not expose the verified GATT service');
    const [servicePath] = serviceEntry;

    const chars = Object.entries(objects).filter(([path, interfaces]) => (
      path.startsWith(`${servicePath}/char`)
      && interfaces[CHARACTERISTIC]
      && property(interfaces[CHARACTERISTIC], 'Service') === servicePath
    ));
    const write = chars.find(([, interfaces]) => String(property(interfaces[CHARACTERISTIC], 'UUID') || '').toLowerCase() === WRITE_UUID);
    const notify = chars.find(([, interfaces]) => String(property(interfaces[CHARACTERISTIC], 'UUID') || '').toLowerCase() === NOTIFY_UUID);
    if (!write) throw new BleTransportError('verified BLE write characteristic is missing');
    if (!notify) throw new BleTransportError('verified BLE notify characteristic is missing');

    const writeFlags = property(write[1][CHARACTERISTIC], 'Flags');
    const notifyFlags = property(notify[1][CHARACTERISTIC], 'Flags');
    if (!Array.isArray(writeFlags) || !writeFlags.includes('write')) {
      throw new BleTransportError('verified BLE characteristic does not support acknowledged writes');
    }
    if (!Array.isArray(notifyFlags) || !notifyFlags.includes('notify')) {
      throw new BleTransportError('verified BLE characteristic does not support notifications');
    }
    this._writePath = write[0];
    this._notifyPath = notify[0];
  }

  async _readStatus(context) {
    this._assertActive(context);
    await this._ensureConnected(context);
    this._notificationQueue.length = 0;
    await this._writeFrame(encodeStatusRequest(), context);
    const until = monotonicNow() + this.config.notifyTimeoutMs;
    let lastProtocolError = null;
    while (monotonicNow() < until) {
      this._assertActive(context);
      const remaining = Math.max(1, until - monotonicNow());
      let notification;
      try {
        notification = await this._nextNotification(remaining, context);
      } catch (error) {
        if (error instanceof OperationTimeoutError && lastProtocolError) {
          throw new BleTransportError('no valid status notification was received', { cause: lastProtocolError });
        }
        throw error;
      }
      this._assertActive(context);
      try {
        return decodeStatus(notification);
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        lastProtocolError = error;
      }
    }
    if (lastProtocolError) throw new BleTransportError('no valid status notification was received', { cause: lastProtocolError });
    throw new OperationTimeoutError('BLE status notification timed out');
  }

  async _writeFrame(frame, context) {
    this._assertActive(context);
    if (!this._writeCharacteristic || !this._deviceConnected) {
      throw new BleTransportError('BLE controller is not connected');
    }
    const dbus = this._getDbus();
    const options = { type: new dbus.Variant('s', 'request') };
    const frameBytes = Array.from(frame);
    const isControlFrame = frame[1] !== 0x01;
    const writeMethod = this._writeCharacteristic.WriteValue
      && this._writeCharacteristic.WriteValue.bind(this._writeCharacteristic);
    await this._callBus(
      () => {
        this._assertActive(context);
        if (isControlFrame) context.controlWriteUnverified = true;
        if (typeof writeMethod !== 'function') throw new BleTransportError('BLE WriteValue method is unavailable');
        return writeMethod(frameBytes, options);
      },
      [],
      this.config.writeTimeoutMs,
      'writing a BLE frame',
      context,
    );
    this._assertActive(context);
  }

  _nextNotification(milliseconds, context) {
    this._assertActive(context);
    if (this._notificationQueue.length > 0) return Promise.resolve(this._notificationQueue.shift());
    if (this._notificationWaiter) return Promise.reject(new BleTransportError('only one BLE status read may be active'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._notificationWaiter === waiter) this._notificationWaiter = null;
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new OperationTimeoutError('BLE notification timed out')), milliseconds);
      const waiter = { resolve: (value) => finish(null, value), reject: (error) => finish(error) };
      this._notificationWaiter = waiter;
      if (context.cancelled) finish(new OperationTimeoutError('BLE status read was cancelled'));
    });
  }

  _rejectNotificationWaiter(error) {
    if (this._notificationWaiter) this._notificationWaiter.reject(error);
    this._notificationWaiter = null;
  }

  _onMessage(message) {
    if (!isSignal(message) || message.interface !== PROPERTIES || message.member !== 'PropertiesChanged') return;
    const [interfaceName, changedProperties] = message.body || [];
    const changes = changedProperties && typeof changedProperties === 'object' ? changedProperties : {};

    if (this._discovering && message.path === this._targetPath
      && interfaceName === DEVICE && Object.prototype.hasOwnProperty.call(changes, 'RSSI')) {
      for (const wake of this._discoveryWaiters) wake();
    }
    if (this._waitingForServices && message.path === this._targetPath && interfaceName === DEVICE
      && (Object.prototype.hasOwnProperty.call(changes, 'ServicesResolved')
        || Object.prototype.hasOwnProperty.call(changes, 'Connected'))) {
      for (const wake of this._servicesWaiters) wake();
    }

    if (interfaceName !== CHARACTERISTIC || message.path !== this._notifyPath
      || !Object.prototype.hasOwnProperty.call(changes, 'Value')) return;
    const value = normalizeByteArray(changes.Value);
    if (!value) return;
    if (this._notificationWaiter) {
      this._notificationWaiter.resolve(value);
      return;
    }
    if (this._notificationQueue.length >= 16) this._notificationQueue.shift();
    this._notificationQueue.push(value);
  }

  async _getManagedObjects(context) {
    this._assertActive(context);
    if (!this._manager) this._manager = await this._getInterface('/', OBJECT_MANAGER, context);
    return this._callBus(
      this._manager.GetManagedObjects && this._manager.GetManagedObjects.bind(this._manager),
      [],
      this.config.writeTimeoutMs,
      'reading the BlueZ object tree',
      context,
    );
  }

  async _getInterface(path, interfaceName, context) {
    this._assertActive(context);
    const proxy = await this._callBus(
      this._bus.getProxyObject && this._bus.getProxyObject.bind(this._bus),
      [BLUEZ, path],
      this.config.writeTimeoutMs,
      `opening BlueZ interface ${interfaceName}`,
      context,
    );
    if (!proxy || typeof proxy.getInterface !== 'function') throw new BleTransportError(`BlueZ interface ${interfaceName} is unavailable`);
    let iface;
    try {
      iface = proxy.getInterface(interfaceName);
    } catch (_) {
      throw new BleTransportError(`BlueZ interface ${interfaceName} is unavailable`);
    }
    if (!iface) throw new BleTransportError(`BlueZ interface ${interfaceName} is unavailable`);
    return iface;
  }

  async _callBus(method, args, timeoutMs, label, context = null) {
    if (typeof method !== 'function') throw new BleTransportError(`D-Bus method unavailable while ${label}`);
    if (context) this._assertActive(context);
    const pending = Promise.resolve().then(() => {
      if (context) this._assertActive(context);
      return method(...args);
    });
    pending.catch(() => {});
    const remaining = context ? Math.max(1, context.deadlineAt - monotonicNow()) : timeoutMs;
    let result;
    try {
      result = await deadline(pending, Math.min(timeoutMs, remaining), `timed out while ${label}`);
    } catch (error) {
      if (error && error.name === 'DBusError') throw dbusTransportError(error);
      throw error;
    }
    if (context) this._assertActive(context);
    return result;
  }

  async _dropSession() {
    if (this._dropPromise) return this._dropPromise;
    const pending = this._performDropSession();
    this._dropPromise = pending;
    try {
      await pending;
    } finally {
      if (this._dropPromise === pending) this._dropPromise = null;
    }
  }

  async _performDropSession() {
    const bus = this._bus;
    const adapter = this._adapter;
    const device = this._device;
    const notify = this._notifyCharacteristic;
    const connectAttempt = this._connectAttempt;
    const shouldStopDiscovery = this._discoveryActive;
    const shouldStopNotify = this._notifyStarted;
    const shouldDisconnectDevice = this._deviceConnected;

    this._bus = null;
    this._adapter = null;
    this._device = null;
    this._deviceConnected = false;
    this._targetPath = null;
    this._discoveryActive = false;
    this._discovering = false;
    this._waitingForServices = false;
    this._notifyStarted = false;
    this._writeCharacteristic = null;
    this._notifyCharacteristic = null;
    this._notifyPath = null;
    this._writePath = null;
    this._manager = null;
    this._notificationQueue.length = 0;
    this._rejectNotificationWaiter(new BleTransportError('BLE session was closed'));
    if (bus && adapter && shouldStopDiscovery) {
      try { await this._cleanupCall(adapter.StopDiscovery && adapter.StopDiscovery.bind(adapter)); } catch (_) {}
    }
    if (bus && notify && shouldStopNotify) {
      try { await this._cleanupCall(notify.StopNotify && notify.StopNotify.bind(notify)); } catch (_) {}
    }
    if (bus && device && shouldDisconnectDevice) {
      try { await this._cleanupCall(device.Disconnect && device.Disconnect.bind(device)); } catch (_) {}
    }
    if (bus && !shouldDisconnectDevice && connectAttempt) {
      let outcome = connectAttempt.status;
      if (outcome === 'pending') {
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), CONNECT_CLEANUP_SETTLE_MS);
        });
        outcome = await Promise.race([
          connectAttempt.promise.then(() => 'success', () => 'failure'),
          timeout,
        ]);
        clearTimeout(timer);
      }

      if (outcome === 'success') {
        try {
          if (connectAttempt.bus !== bus) throw new BleTransportError('BLE Connect session is no longer available');
          const disconnectMethod = connectAttempt.device.Disconnect
            && connectAttempt.device.Disconnect.bind(connectAttempt.device);
          if (typeof disconnectMethod !== 'function') throw new BleTransportError('BLE Device1.Disconnect method is unavailable');
          await this._cleanupCall(disconnectMethod);
          connectAttempt.cleanupStatus = 'disconnected';
          this._connectOutcomeUncertain = false;
          if (this._connectAttempt === connectAttempt) this._connectAttempt = null;
        } catch (_) {
          connectAttempt.cleanupStatus = 'disconnect-failed';
          this._connectOutcomeUncertain = true;
        }
      } else if (outcome === 'failure') {
        connectAttempt.cleanupStatus = 'failed';
        this._connectOutcomeUncertain = true;
        if (this._connectAttempt === connectAttempt) this._connectAttempt = null;
      } else {
        // Never Disconnect an unresolved or failed attempt. Keep ownership and
        // reject further writes until the promise settles and Device1 is re-read.
        connectAttempt.cleanupStatus = 'unresolved';
        this._connectOutcomeUncertain = true;
      }
    }
    if (bus && this._propertiesMatchRules.length > 0) {
      for (const rule of this._propertiesMatchRules) {
        try {
          const dbus = this._getDbus();
          const message = new dbus.Message({
            destination: 'org.freedesktop.DBus',
            path: '/org/freedesktop/DBus',
            interface: 'org.freedesktop.DBus',
            member: 'RemoveMatch',
            signature: 's',
            body: [rule],
          });
          await this._cleanupCall(bus.call && bus.call.bind(bus), message);
        } catch (_) {}
      }
    }
    this._propertiesMatchRules = [];
    if (bus && this._messageHandler && typeof bus.removeListener === 'function') {
      bus.removeListener('message', this._messageHandler);
    }
    if (bus && typeof bus.on === 'function') bus.on('error', ignoreStaleBusError);
    if (bus && this._busErrorHandler && typeof bus.removeListener === 'function') {
      bus.removeListener('error', this._busErrorHandler);
    }
    this._messageHandler = null;
    this._busErrorHandler = null;
    if (bus && typeof bus.disconnect === 'function') {
      try { bus.disconnect(); } catch (_) {}
    }
    if (this._activeContext) this._ownerReleasePending = true;
    else if (!this._connectOutcomeUncertain
      || (this._closed && (!this._connectAttempt || this._connectAttempt.status !== 'pending'))) {
      this._releaseOwner();
    }
  }

  async _cleanupCall(method, ...args) {
    if (typeof method !== 'function') return;
    const pending = Promise.resolve().then(() => method(...args));
    pending.catch(() => {});
    await deadline(pending, 1000, 'timed out during BLE cleanup');
  }
}

function validateCommand(command, brightnessEnabled) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) {
    throw new TypeError('command must be an object');
  }
  const keys = Object.keys(command);
  if (keys.length !== 1) throw new TypeError('command must contain exactly one supported field');
  if (keys[0] === 'on' && typeof command.on === 'boolean') return { on: command.on };
  if (keys[0] === 'brightness') {
    if (!brightnessEnabled) throw new UnsupportedCommandError('brightness control is disabled for this controller');
    if (!Number.isInteger(command.brightness) || command.brightness < 1 || command.brightness > 100) {
      throw new TypeError('brightness must be an integer in [1, 100]');
    }
    return { brightness: command.brightness };
  }
  throw new TypeError('command must be {on:boolean} or {brightness:1..100}');
}

function createTransport(config, dependencies) {
  return new HelloFairyBleTransport(config, dependencies);
}

module.exports = {
  HelloFairyBleTransport,
  createTransport,
  BleTransportError,
  OperationTimeoutError,
  RequestAbortedError,
  ControllerBusyError,
  UnsupportedCommandError,
  CommandNotVerifiedError,
  deviceNameFrom,
  normalizeAdapter,
  normalizeAddress,
  property,
};
