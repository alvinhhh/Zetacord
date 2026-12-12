'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, MessageFlags } = require('discord.js');
const feature = require('../src/macros');
const { validate, parse } = require('../src/macros/schema');
const { get, put, remove } = require('../src/macros/store');
const { execute } = require('../src/macros/engine');
const ids = { guild: '100000000000000001', actor: '100000000000000002', a: '100000000000000003', b: '100000000000000004', role: '100000000000000005', channel: '100000000000000006' };
let sequence = 0;
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path); feature.init(db); let closed = false; t.after(() => { if (!closed) db.close(); });
  const events = [], values = {}, now = Date.now();
  const guild = { id: ids.guild, name: 'Example', memberCount: 7 };
  const members = new Map([ids.actor, ids.a, ids.b].map(id => [id, { id, guild, user: { id, username: id === ids.a ? 'Alpha' : 'Beta', bot: false }, permissions: new PermissionsBitField(id === ids.actor ? P.Administrator : [P.ViewChannel, P.SendMessages]), roles: { cache: new Collection() } }]));
  guild.members = { async fetch({ user }) { const m = members.get(user); if (!m) throw Object.assign(new Error('unknown'), { code: 10007 }); return m; } };
  const channel = { id: ids.channel, guildId: guild.id, denied: new Set(), permissionsFor(m) { return this.denied.has(m.id) ? new PermissionsBitField() : m.permissions; } };
  guild.channels = { async fetch() { return channel; } }; guild.roles = { async fetch(id) { return id === ids.role ? { id } : null; } };
  const context = { db, config: { server: { id: guild.id } } };
  const unique = () => String(300000000000000000n + BigInt(sequence++));
  const invocation = (user = ids.a, argumentsText = '', time = now) => ({ id: unique(), createdTimestamp: time, guild, user: members.get(user).user, arguments: argumentsText });
  const save = (name, spec) => { put(db, guild.id, name, ids.actor, validate(spec)); return get(db, guild.id, name); };
  const run = (name, user = ids.a, args = '', time = now) => execute(db, get(db, guild.id, name), invocation(user, args, time), time);
  const interaction = { id: unique(), createdTimestamp: now, guild, guildId: guild.id, channelId: channel.id, user: members.get(ids.a).user,
    options: { getSubcommand: () => values.sub ?? 'run', getString: key => values[key] ?? null },
    async deferReply(p) { this.deferred = true; events.push(['defer', p]); }, async editReply(p) { events.push(['reply', p]); } };
  return { db, events, values, now, guild, members, channel, context, interaction, invocation, save, run, command: () => { interaction.id = unique(); interaction.createdTimestamp = Date.now(); return feature.commands[0].execute(interaction, context); }, close: () => { db.close(); closed = true; } };
}
const counter = (scope = 'member') => ({ steps: [{ increment: { scope, key: 'visits' } }, { say: `{var.${scope}.visits}` }] });
function variables(db) { return db.prepare('SELECT * FROM macro_variables ORDER BY guild,macro,scope,subject,key').all(); }
test('macro setup errors identify the step and required operand count', () => {
  assert.throws(() => validate({ steps: [{ say: 'ok' }, { say: { math: 'round', values: [1, 2] } }] }), /steps\[1\].*round.*one item.*values/);
  assert.throws(() => parse('{"secret": "PRIVATE",}'), error => /JSON.*double quotes/.test(error.message) && !error.message.includes('PRIVATE'));
});
test('macro listings and rejections reflect a personal relative cooldown without leaking restricted macros', async t => {
  const f = fixture(t); f.values.sub = 'list'; await f.command();
  assert.match(f.events.at(-1)[1].content, /macro set/);
  f.save('fresh', { ...counter(), cooldownSeconds: 3600 });
  f.save('restricted', { ...counter(), roles: [ids.role] });
  Object.assign(f.values, { sub: 'run', name: 'fresh' }); await f.command();
  const timer = f.db.prepare('SELECT next_ms FROM macro_cooldowns WHERE user=?').get(ids.a);
  const stamp = `<t:${Math.ceil(timer.next_ms / 1000)}:R>`;
  await assert.rejects(f.command(), error => error.message.includes(stamp));
  f.values.sub = 'list'; await f.command();
  assert.ok(f.events.at(-1)[1].content.includes(stamp));
  assert.doesNotMatch(f.events.at(-1)[1].content, /restricted/);
  f.interaction.user = f.members.get(ids.b).user; await f.command();
  assert.doesNotMatch(f.events.at(-1)[1].content, /<t:|restricted/);
  assert.match(f.events.at(-1)[1].content, /3,600s cooldown/);
});
test('macro slash schema supports ordinary invocation and Manage Server authoring subcommands', () => {
  const schema = feature.commands[0].data.toJSON(); assert.equal(schema.dm_permission, false); assert.equal(schema.default_member_permissions, undefined);
  assert.deepEqual(schema.options.map(s => s.name), ['run', 'list', 'set', 'show', 'remove']);
});
test('member variables cannot be addressed through another user, macro or guild', t => {
  const f = fixture(t); f.save('one', counter()); f.save('two', counter());
  assert.equal(f.run('one'), '1'); assert.equal(f.run('one', ids.b), '1'); assert.equal(f.run('two'), '1'); assert.equal(f.run('one', ids.a, '', f.now + 6000), '2');
  const rows = variables(f.db); assert.equal(rows.length, 3); assert.ok(rows.every(r => r.subject === ids.a || r.subject === ids.b));
  const row = get(f.db, ids.guild, 'one'); assert.throws(() => execute(f.db, row, { ...f.invocation(), guild: { id: 'other' } }), /another server/);
  assert.throws(() => validate({ steps: [{ say: { get: { scope: 'member', key: 'visits', user: ids.b } } }] }), /fields/);
  assert.throws(() => validate({ steps: [{ say: { get: { scope: 'rule', key: 'visits', macro: 'one' } } }] }), /fields/);
});
test('shared rule counters are visible within one macro without reading member state', t => {
  const f = fixture(t); f.save('one', { steps: [{ increment: { scope: 'rule', key: 'total' } }, { say: '{var.rule.total}/{var.member.total}' }] });
  assert.equal(f.run('one'), '1/'); assert.equal(f.run('one', ids.b), '2/'); assert.equal(variables(f.db)[0].subject, '');
});
test('arguments, numeric conversion, math, comparisons and conditionals evaluate declaratively', t => {
  const f = fixture(t); f.save('sum', { steps: [
    { set: { scope: 'member', key: 'sum', value: { math: 'add', values: [{ number: { arg: 1 } }, { number: { arg: 2 } }] } } },
    { if: { condition: { compare: 'gte', values: [{ get: { scope: 'member', key: 'sum' } }, 10] }, then: [{ say: 'Large: {var.member.sum}' }], else: [{ say: 'Small: {var.member.sum}' }] } },
  ] }); assert.equal(f.run('sum', ids.a, '7 5'), 'Large: 12'); assert.equal(f.run('sum', ids.b, '1 2'), 'Small: 3');
  assert.throws(() => f.run('sum', ids.a, '$(whoami) 1', f.now + 6000), /decimal/);
});
test('substituted values never become new template instructions or executable code', t => {
  const f = fixture(t); f.save('literal', { steps: [{ set: { scope: 'member', key: 'saved', value: { arg: 1 } } }, { say: '{user.name}|{args}|{var.member.saved}|{unknown}|$(touch /tmp/macro-unsafe)' }] });
  f.members.get(ids.a).user.username = '{server}'; const result = f.run('literal', ids.a, '{user.id}');
  assert.equal(result, '{server}|{user.id}|{user.id}|{unknown}|$(touch /tmp/macro-unsafe)');
});
test('duplicate interaction IDs return the original result without counter increments or choose rerolls', t => {
  const f = fixture(t); f.save('once', { steps: [{ increment: { scope: 'member', key: 'uses' } }, { say: { choose: ['red', 'blue', 'green'] } }, { say: '{var.member.uses}' }] });
  const row = get(f.db, ids.guild, 'once'), i = f.invocation(); const first = execute(f.db, row, i, f.now);
  assert.equal(execute(f.db, row, i, f.now + 1000), first); assert.equal(variables(f.db)[0].value, '1');
  assert.throws(() => execute(f.db, row, { ...i, user: f.members.get(ids.b).user }, f.now + 1000), /another member/);
});
test('restart preserves both member variables and exact-once invocation receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-macros-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = fixture(t, path); first.save('count', counter()); const i = first.invocation(), row = get(first.db, ids.guild, 'count'); assert.equal(execute(first.db, row, i, first.now), '1'); first.close();
  const second = fixture(t, path); assert.equal(execute(second.db, get(second.db, ids.guild, 'count'), i, first.now + 1000), '1');
  assert.equal(variables(second.db)[0].value, '1'); assert.equal(second.run('count', ids.a, '', first.now + 6000), '2');
});
test('expired invocations, malformed argument limits and stale revisions fail without state changes', t => {
  const f = fixture(t), row = f.save('count', counter());
  assert.throws(() => execute(f.db, row, { ...f.invocation(), createdTimestamp: f.now - 900001 }, f.now), /expired/);
  assert.throws(() => f.run('count', ids.a, 'x '.repeat(21)), /20 arguments/); assert.throws(() => f.run('count', ids.a, 'x'.repeat(101)), /100 characters/);
  f.save('count', counter()); assert.throws(() => execute(f.db, row, f.invocation(), f.now), /changed/); assert.equal(variables(f.db).length, 0);
});
test('overflow, division by zero and oversized output roll back every variable update', t => {
  const f = fixture(t);
  for (const [name, value] of [['overflow', { math: 'mul', values: [1e9, 2] }], ['zero', { math: 'div', values: [2, 0] }]]) {
    f.save(name, { steps: [{ increment: { scope: 'rule', key: 'writes' } }, { say: value }] }); assert.throws(() => f.run(name));
  }
  f.save('large', { steps: [{ increment: { scope: 'member', key: 'writes' } }, { say: 'x'.repeat(1000) }, { say: 'y'.repeat(1000) }] }); assert.throws(() => f.run('large'), /2000/);
  assert.equal(variables(f.db).length, 0); assert.equal(f.db.prepare('SELECT count(*) AS n FROM macro_runs').get().n, 0);
});
test('schema rejects shell, URL fetch, loops, target-member lookup and excessive nesting', () => {
  for (const step of [{ exec: 'ls' }, { fetch: 'http://localhost' }, { loop: [1] }, { say: { get: { scope: ids.b, key: 'secret' } } }]) assert.throws(() => validate({ steps: [step] }));
  assert.throws(() => parse('x'.repeat(6001)), /6000/); assert.throws(() => parse('{invalid'), /JSON/);
  assert.throws(() => validate({ steps: Array.from({ length: 31 }, () => ({ say: 'x' })) }), /30/);
  let value = 1; for (let n = 0; n < 10; n++) value = { not: value }; assert.throws(() => validate({ steps: [{ say: value }] }), /nesting/);
});
test('variable quotas are enforced atomically across an entire invocation', t => {
  const f = fixture(t); for (let n = 0; n < 20; n++) f.db.prepare('INSERT INTO macro_variables VALUES(?,?,?,?,?,?)').run(ids.guild, 'full', 'member', ids.a, `key${n}`, '0');
  f.save('full', { steps: [{ increment: { scope: 'member', key: 'key0' } }, { set: { scope: 'member', key: 'extra', value: 1 } }, { say: 'done' }] });
  assert.throws(() => f.run('full'), /storage limit/); assert.equal(f.db.prepare('SELECT value FROM macro_variables WHERE key=?').get('key0').value, '0');
});
test('private slash replies suppress all mentions and restricted macro names stay hidden', async t => {
  const f = fixture(t); f.save('ping', { steps: [{ say: '@everyone <@100000000000000003> <@&100000000000000005>' }] }); f.values.name = 'ping'; await f.command();
  assert.deepEqual(f.events[0][1], { flags: MessageFlags.Ephemeral }); assert.deepEqual(f.events.at(-1)[1].allowedMentions, { parse: [], repliedUser: false });
  f.save('restricted', { roles: [ids.role], steps: [{ say: 'secret' }] }); f.values.sub = 'list'; await f.command(); assert.doesNotMatch(f.events.at(-1)[1].content, /restricted/);
  f.values.sub = 'run'; f.values.name = 'restricted'; await assert.rejects(f.command(), /unavailable/); f.members.get(ids.a).roles.cache.set(ids.role, {}); await f.command(); assert.equal(f.events.at(-1)[1].content, 'secret');
});
test('authoring, showing and removal require fresh Manage Server, and creator revocation stops runs', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'set', name: 'count', json: JSON.stringify(counter()) }); await assert.rejects(f.command(), /permission/);
  f.interaction.user = f.members.get(ids.actor).user; await f.command(); f.values.sub = 'show'; await f.command(); assert.equal(f.events.at(-1)[1].files[0].name, 'macro.json');
  f.values.sub = 'run'; f.interaction.user = f.members.get(ids.a).user; f.members.get(ids.actor).permissions = new PermissionsBitField(); await assert.rejects(f.command(), /permission/);
  f.members.get(ids.actor).permissions = new PermissionsBitField(P.Administrator); await f.command(); assert.equal(variables(f.db).length, 1);
  f.interaction.user = f.members.get(ids.actor).user; f.values.sub = 'remove'; await f.command(); assert.equal(get(f.db, ids.guild, 'count'), null); assert.equal(variables(f.db).length, 0);
});
test('per-member cooldowns do not cross macros or members, while receipt replay is exempt', t => {
  const f = fixture(t); f.save('a', counter()); f.save('b', counter()); const i = f.invocation(), row = get(f.db, ids.guild, 'a');
  assert.equal(execute(f.db, row, i, f.now), '1'); assert.equal(execute(f.db, row, i, f.now + 100), '1'); assert.throws(() => f.run('a'), /cooldown/);
  assert.equal(f.run('a', ids.b), '1'); assert.equal(f.run('b'), '1');
});
test('deleting a macro removes old member values before the same name is reused', t => {
  const f = fixture(t); f.save('same', counter()); assert.equal(f.run('same'), '1'); remove(f.db, ids.guild, 'same'); f.save('same', counter()); assert.equal(f.run('same', ids.a, '', f.now + 6000), '1');
});
test('variables are isolated even when another guild uses the same macro name and user ID', t => {
  const f = fixture(t); f.save('same', counter('rule')); assert.equal(f.run('same'), '1'); const other = '100000000000000099';
  put(f.db, other, 'same', ids.actor, validate(counter('rule'))); const row = get(f.db, other, 'same'); const i = { ...f.invocation(), guild: { ...f.guild, id: other } };
  assert.equal(execute(f.db, row, i, f.now), '1'); assert.equal(variables(f.db).length, 2);
});

test('boolean expressions and explicit null defaults preserve their value types', t => {
  const f = fixture(t); f.save('logic', { steps: [{ if: { condition: { all: [{ not: false }, { any: [false, true] }, { compare: 'eq', values: [{ get: { scope: 'member', key: 'missing', default: null } }, null] }] }, then: [{ say: { math: 'round', values: [{ math: 'div', values: [7, 2] }] } }], else: [{ say: 'wrong' }] } }] });
  assert.equal(f.run('logic'), '4');
});
test('runtime operation limits and stored text bounds roll back pending changes', t => {
  const f = fixture(t); f.save('budget', { steps: [{ increment: { scope: 'member', key: 'attempts' } }, ...Array.from({ length: 3 }, () => ({ say: '{args}'.repeat(100) }))] });
  assert.throws(() => f.run('budget'), /execution limit/); assert.equal(variables(f.db).length, 0);
  f.save('text', { steps: [{ set: { scope: 'member', key: 'text', value: 'x'.repeat(501) } }, { say: 'done' }] }); assert.throws(() => f.run('text'), /500 characters/); assert.equal(variables(f.db).length, 0);
});
test('role revocation during the author permission check prevents variable mutation', async t => {
  const f = fixture(t); f.save('private', { roles: [ids.role], ...counter() }); f.values.name = 'private'; f.members.get(ids.a).roles.cache.set(ids.role, {});
  const original = f.guild.members.fetch; f.guild.members.fetch = async options => { if (options.user === ids.actor) f.members.get(ids.a).roles.cache.clear(); return original(options); };
  await assert.rejects(f.command(), /unavailable/); assert.equal(variables(f.db).length, 0);
});
