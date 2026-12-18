'use strict';

const START = 0xaa;
const STATUS_COMMAND = 0x01;
const POWER_COMMAND = 0x02;
const PRESET_COMMAND = 0x03;

const SERVICE_UUID = '49535343-fe7d-4ae5-8fa9-9fafd205e455';
const WRITE_UUID = '49535343-8841-43f4-a8d4-ecbe34729bb3';
const NOTIFY_UUID = '49535343-1e4d-4bd9-ba61-23c647249616';

class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

function encodeFrame(command, payload = []) {
  if (!Number.isInteger(command) || command < 0 || command > 0xff) {
    throw new RangeError('command must be a byte');
  }
  const body = Buffer.from([START, command, payload.length, ...payload]);
  const checksum = body.reduce((sum, value) => (sum + value) & 0xff, 0);
  return Buffer.concat([body, Buffer.from([checksum])]);
}

function encodeStatusRequest() {
  return encodeFrame(STATUS_COMMAND);
}

function encodePower(on) {
  if (typeof on !== 'boolean') throw new TypeError('on must be a boolean');
  return encodeFrame(POWER_COMMAND, [on ? 0x01 : 0x00]);
}

function encodePreset(scene, brightness) {
  if (!Number.isInteger(scene) || scene < 0 || scene > 0xff) {
    throw new RangeError('scene must be a byte');
  }
  if (!Number.isInteger(brightness) || brightness < 1 || brightness > 100) {
    throw new RangeError('brightness must be an integer in [1, 100]');
  }
  const commandLevel = brightness * 10;
  return encodeFrame(PRESET_COMMAND, [
    0x02,
    scene,
    (commandLevel >> 8) & 0xff,
    commandLevel & 0xff,
  ]);
}

function decodeStatus(input) {
  const frame = Buffer.from(input);
  if (frame.length < 4 || frame[0] !== START) throw new ProtocolError('invalid frame header');
  if (frame[2] !== frame.length - 4) throw new ProtocolError('frame length does not match payload');
  const checksum = frame.subarray(0, -1).reduce((sum, value) => (sum + value) & 0xff, 0);
  if (checksum !== frame[frame.length - 1]) throw new ProtocolError('invalid frame checksum');
  if (frame[1] !== STATUS_COMMAND) throw new ProtocolError('notification is not a status frame');
  if (frame.length < 8) throw new ProtocolError('status frame is too short');

  const power = frame[6];
  const modeCode = frame[7];
  if (power !== 0 && power !== 1) throw new ProtocolError('unknown power value');

  if (modeCode === 0x02) {
    if (frame[2] !== 8 || frame.length !== 12) throw new ProtocolError('invalid preset status length');
    const scene = frame[8];
    const brightness = frame.readUInt16BE(9);
    if (brightness > 100) throw new ProtocolError('preset brightness is out of range');
    return { on: power === 1, mode: 'preset', scene, brightness };
  }

  if (modeCode === 0x01) {
    if (frame[2] !== 11 || frame.length !== 15) throw new ProtocolError('invalid color status length');
    const hue = frame.readUInt16BE(8);
    const saturation = frame.readUInt16BE(10);
    const brightnessRaw = frame.readUInt16BE(12);
    if (hue > 359 || saturation > 1000 || brightnessRaw > 1000) {
      throw new ProtocolError('color status is out of range');
    }
    return { on: power === 1, mode: 'color', scene: null, brightness: null };
  }

  throw new ProtocolError('unknown status mode');
}

module.exports = {
  SERVICE_UUID,
  WRITE_UUID,
  NOTIFY_UUID,
  ProtocolError,
  encodeFrame,
  encodeStatusRequest,
  encodePower,
  encodePreset,
  decodeStatus,
};
