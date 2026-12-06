'use strict';
const { commands, component } = require('./arena/commands');
const { init, expire } = require('./arena/store');
function tick(client, context, now = Date.now()) { init(context.db); expire(context.db, context.config.server.id, now); }
module.exports = { commands, component, init, tick, ready: tick };
