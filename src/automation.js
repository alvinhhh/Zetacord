'use strict';

const { commands, component } = require('./automation/commands');
const { init } = require('./automation/store');
const { message, filterMessage, textCommand, memberAdd, memberRemove, tick } = require('./automation/runtime');

module.exports = { failClosed: ['filterMessage', 'memberAdd'], commands, init, message, filterMessage, textCommand, memberAdd, memberRemove, tick, component };
