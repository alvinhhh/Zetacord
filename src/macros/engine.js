'use strict';
const { randomInt } = require('node:crypto');
const { fail } = require('../automation/safety');
const { relative } = require('../engagement/display');
const { scalar, validate } = require('./schema');
const { atomic, get, cleanup } = require('./store');
function execute(db, row, invocation, now = Date.now()) {
  if (invocation.guild.id !== row.guild) fail('The macro belongs to another server.');
  if (typeof invocation.user?.id !== 'string' || !/^\d{17,20}$/.test(invocation.user.id)) fail('Invalid invoking member.');
  if (typeof invocation.id !== 'string' || !/^\d{17,20}$/.test(invocation.id) || !Number.isFinite(invocation.createdTimestamp) || invocation.createdTimestamp < now - 900000 || invocation.createdTimestamp > now + 5000) fail('This macro invocation has expired. Run the command again.');
  const spec = validate(row.spec);
  const argsText = invocation.arguments ?? '';
  if (typeof argsText !== 'string' || argsText.length > 500) fail('Arguments must fit within 500 characters.');
  const args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
  if (args.length > 20 || args.some(arg => arg.length > 100)) fail('Use at most 20 arguments, up to 100 characters each.');
  return atomic(db, () => {
    cleanup(db, now);
    const current = get(db, row.guild, row.name);
    if (current?.revision !== row.revision) fail('The macro changed. Run it again.');
    const receipt = db.prepare('SELECT * FROM macro_runs WHERE guild=? AND interaction=?').get(row.guild, invocation.id);
    if (receipt) { if (receipt.user !== invocation.user.id || receipt.macro !== row.name) fail('This invocation belongs to another member or macro.'); return receipt.output; }
    const cooldown = db.prepare('SELECT next_ms FROM macro_cooldowns WHERE guild=? AND macro=? AND user=?').get(row.guild, row.name, invocation.user.id);
    if (cooldown?.next_ms > now) fail(`This macro is on cooldown. Try again ${relative(cooldown.next_ms)}.`);
    const runs = db.prepare('SELECT count(*) AS n, MIN(expires) AS earliest FROM macro_runs WHERE guild=?').get(row.guild);
    if (runs.n >= 10000) fail(`The server has reached its daily macro invocation limit. The next slot opens ${relative(runs.earliest)}.`);
    if (db.prepare('SELECT count(*) AS n FROM macro_cooldowns WHERE guild=?').get(row.guild).n >= 5000) fail('The server has too many active macro cooldowns.');
    const changed = new Map(); let remaining = 250, output = '';
    const consume = () => { if (--remaining < 0) fail('Macro execution limit exceeded.'); };
    const subject = scope => scope === 'member' ? invocation.user.id : '';
    const address = (scope, key) => `${scope}:${key}`;
    function read(scope, key, fallback = 0) {
      const cached = changed.get(address(scope, key)); if (cached) return cached.value;
      const found = db.prepare('SELECT value FROM macro_variables WHERE guild=? AND macro=? AND scope=? AND subject=? AND key=?').get(row.guild, row.name, scope, subject(scope), key);
      return found ? JSON.parse(found.value) : fallback;
    }
    function write(scope, key, value) { scalar(value); if (typeof value === 'string' && value.length > 500) fail('Stored variable text exceeds 500 characters.'); changed.set(address(scope, key), { scope, key, value }); }
    function number(value) { if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) fail('Math requires finite numbers within -1000000000 to 1000000000.'); return value; }
    function template(value) {
      return value.replace(/\{(arg(?:[1-9]|1[0-9]|20)|args|user\.(?:id|name)|server(?:\.count)?|var\.(?:rule|member)\.[a-z][a-z0-9_]{0,31})\}/g, (token, name) => {
        consume();
        if (name === 'args') return argsText;
        if (name.startsWith('arg')) return args[Number(name.slice(3)) - 1] ?? '';
        if (name === 'user.id') return invocation.user.id;
        if (name === 'user.name') return invocation.user.username ?? '';
        if (name === 'server') return invocation.guild.name;
        if (name === 'server.count') return String(invocation.guild.memberCount ?? '');
        const [, scope, key] = name.split('.'); return String(read(scope, key, '') ?? '');
      });
    }
    function expression(value) {
      consume();
      if (typeof value === 'string') return template(value);
      if (value === null || typeof value !== 'object') return value;
      if (Object.hasOwn(value, 'arg')) return args[value.arg - 1] ?? '';
      if (value.args) return argsText;
      if (value.user) return value.user === 'id' ? invocation.user.id : invocation.user.username ?? '';
      if (value.server) return value.server === 'name' ? invocation.guild.name : invocation.guild.memberCount ?? 0;
      if (value.get) return read(value.get.scope, value.get.key, value.get.default);
      if (Object.hasOwn(value, 'number')) { const v = expression(value.number); if (typeof v !== 'number' && (typeof v !== 'string' || !/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(v))) fail('Enter a plain decimal number.'); return number(Number(v)); }
      if (value.choose) return expression(value.choose[randomInt(value.choose.length)]);
      if (value.all) return value.all.every(v => Boolean(expression(v)));
      if (value.any) return value.any.some(v => Boolean(expression(v)));
      if (Object.hasOwn(value, 'not')) return !expression(value.not);
      const values = value.values.map(expression);
      if (value.compare) {
        const [a, b] = values;
        if (value.compare === 'eq') return a === b;
        if (value.compare === 'neq') return a !== b;
        if (value.compare === 'contains') { if (typeof a !== 'string' || typeof b !== 'string') fail('Contains requires text operands.'); return a.includes(b); }
        number(a); number(b);
        return { lt: a < b, lte: a <= b, gt: a > b, gte: a >= b }[value.compare];
      }
      const operands = values.map(number); let result;
      switch (value.math) {
        case 'add': result = operands.reduce((a, b) => a + b); break;
        case 'sub': result = operands.reduce((a, b) => a - b); break;
        case 'mul': result = operands.reduce((a, b) => a * b); break;
        case 'div': if (operands.slice(1).some(v => v === 0)) fail('Division by zero is unavailable.'); result = operands.reduce((a, b) => a / b); break;
        case 'min': result = Math.min(...operands); break;
        case 'max': result = Math.max(...operands); break;
        case 'round': result = Math.round(operands[0]); break;
        case 'abs': result = Math.abs(operands[0]); break;
        default: fail('Unsupported arithmetic operation.');
      }
      return number(result);
    }
    function steps(list) {
      for (const step of list) {
        consume();
        if (Object.hasOwn(step, 'say')) { const value = expression(step.say); output += (output ? '\n' : '') + String(value ?? ''); if (output.length > 2000) fail('Macro output exceeds 2000 characters. No variables were changed.'); }
        else if (step.if) steps(expression(step.if.condition) ? step.if.then : step.if.else);
        else {
          const update = step.set ?? step.increment;
          const value = step.set ? expression(update.value) : number(number(read(update.scope, update.key, 0)) + number(expression(update.by)));
          write(update.scope, update.key, value);
        }
      }
    }
    steps(spec.steps); if (!output.trim()) output = 'Macro completed.';
    for (const entry of changed.values()) {
      const exists = db.prepare('SELECT 1 FROM macro_variables WHERE guild=? AND macro=? AND scope=? AND subject=? AND key=?').get(row.guild, row.name, entry.scope, subject(entry.scope), entry.key);
      if (!exists) {
        if (db.prepare('SELECT count(*) AS n FROM macro_variables WHERE guild=?').get(row.guild).n >= 2000 || db.prepare('SELECT count(*) AS n FROM macro_variables WHERE guild=? AND macro=?').get(row.guild, row.name).n >= 500 || db.prepare('SELECT count(*) AS n FROM macro_variables WHERE guild=? AND macro=? AND scope=? AND subject=?').get(row.guild, row.name, entry.scope, subject(entry.scope)).n >= 20) fail('The macro variable storage limit was reached.');
      }
      db.prepare('INSERT INTO macro_variables VALUES(?,?,?,?,?,?) ON CONFLICT(guild,macro,scope,subject,key) DO UPDATE SET value=excluded.value').run(row.guild, row.name, entry.scope, subject(entry.scope), entry.key, JSON.stringify(entry.value));
    }
    db.prepare('INSERT INTO macro_cooldowns VALUES(?,?,?,?) ON CONFLICT(guild,macro,user) DO UPDATE SET next_ms=excluded.next_ms').run(row.guild, row.name, invocation.user.id, now + spec.cooldownSeconds * 1000);
    db.prepare('INSERT INTO macro_runs VALUES(?,?,?,?,?,?)').run(row.guild, invocation.id, invocation.user.id, row.name, output, now + 86400000);
    return output;
  });
}
module.exports = { execute };
