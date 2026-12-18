'use strict';

const { HelloFairyPlatform } = require('./lib/platform');

const PLUGIN_NAME = 'homebridge-hello-fairy';
const PLATFORM_NAME = 'HelloFairy';

function register(api) {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, HelloFairyPlatform, true);
}

module.exports = register;
module.exports.HelloFairyPlatform = HelloFairyPlatform;
