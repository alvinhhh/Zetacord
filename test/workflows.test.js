'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const feature = require('../src/workflows');
const { store } = require('../src/workflows/store');
const { workflow, embed, parse, render, renderEmbed } = require('../src/workflows/schema');
const { dispatch } = require('../src/workflows/runtime');
const id = { guild: '100000000000000001', actor: '100000000000000002', user: '100000000000000003', bot: '100000000000000004', source: '100000000000000005', dest: '100000000000000006', role: '100000000000000007', message: '100000000000000008' };
const all = () => new PermissionsBitField(P.Administrator);
function fixture(t) {
  const db = new DatabaseSync(':memory:'); feature.init(db); t.after(() => db.close());
  const events = [], values = {}, guild = { id: id.guild, name: 'Example', memberCount: 12, ownerId: '100000000000000099' };
  const role = { id: id.role, guild, permissions: new PermissionsBitField(), managed: false, position: 2 };
  const member = (key, permissions, position) => ({ id: key, guild, user: { id: key, username: 'Member', bot: false, createdTimestamp: 0 }, permissions, manageable: true,
    roles: { cache: new Collection(), highest: { position, comparePositionTo(r) { return position - r.position; } }, async add(r) { events.push(['role-add', r]); }, async remove(r) { events.push(['role-remove', r]); } } });
  const actor = member(id.actor, all(), 20), me = member(id.bot, all(), 30), caller = member(id.user, new PermissionsBitField([P.ViewChannel, P.SendMessages]), 1);
  me.user.bot = true;
  const members = new Map([[id.actor, actor], [id.user, caller], [id.bot, me]]);
  guild.members = { async fetch(options) { events.push(['fetch', options.user]); const m = members.get(options.user); if (!m) throw Object.assign(new Error('unknown'), { code: 10007 }); return m; }, async fetchMe() { return me; } };
  guild.roles = { async fetch(key) { return key === id.role ? role : null; } };
  const channel = key => {
    const c = { id: key, guildId: guild.id, guild, type: ChannelType.GuildText, denied: new Set(),
      permissionsFor(m) { return c.denied.has(m.id) ? new PermissionsBitField() : all(); },
      async send(payload) { events.push(['send', key, payload]); const m = { id: id.message, channelId: key, author: me.user, async edit(p) { events.push(['edit', p]); }, async delete() { events.push(['delete']); } }; c.saved = m; return m; },
      messages: { async fetch() { if (!c.saved) throw Object.assign(new Error('unknown'), { code: 10008 }); return c.saved; } } };
    return c;
  };
  const source = channel(id.source), dest = channel(id.dest), channels = new Map([[source.id, source], [dest.id, dest]]);
  guild.channels = { async fetch(key) { return channels.get(key); } };
  const context = { db, client: { user: me.user }, config: { server: { id: guild.id } } };
  const interaction = { guild, guildId: guild.id, user: actor.user, options: { getSubcommand: () => values.sub ?? 'set', getString: key => values[key] ?? null, getChannel: key => values[key], getBoolean: key => values[key] }, async deferReply() { this.deferred = true; }, async editReply(p) { events.push(['reply', p]); } };
  const message = { id: id.message, guild, guildId: guild.id, channel: source, channelId: source.id, author: caller.user, content: 'hello', attachments: new Collection() };
  const rule = (extra = {}) => workflow({ event: 'message', actions: [{ type: 'send', channel: id.dest, text: '@everyone {event} {user.name} {message.content}' }], ...extra });
  const put = spec => store(db).put(guild.id, 'rule', 'test', actor.id, spec);
  const event = (extra = {}) => ({ event: 'message', guild, user: caller.user, channel: source, content: 'hello', messageId: id.message, ...extra });
  const run = key => feature.commands.find(c => c.data.name === key).execute(interaction, context);
  return { db, events, values, guild, role, actor, caller, me, source, dest, context, interaction, message, rule, put, event, run, members };
}
const sends = f => f.events.filter(e => e[0] === 'send');
test('workflow errors identify the affected field without echoing submitted configuration', () => {
  assert.throws(() => workflow({ event: 'message', actions: [{ type: 'send', channel: 'bad', text: 'ok' }] }), /actions\[0\].*channel.*double quotes/);
  assert.throws(() => workflow({ event: 'message', conditions: { roles: [45] }, actions: [] }), /conditions.roles/);
  assert.throws(() => embed({ fields: [{ name: 'ok', value: 'ok' }, { name: 'x', value: '' }] }), /fields\[1\].*Field value/);
  assert.throws(() => parse('{"text":"PRIVATE",}', workflow), error => error.expose && /JSON.*double quotes/.test(error.message) && !error.message.includes('PRIVATE'));
});

test('workflow lists guide setup, page whole configurations and reject revoked staff', async t => {
  const f = fixture(t); f.values.sub = 'list';
  await f.run('workflow'); assert.match(f.events.at(-1)[1].content, /workflow set/);
  await f.run('managedembed'); assert.match(f.events.at(-1)[1].content, /managedembed create/);
  for (let j = 0; j < 12; j++) store(f.db).put(id.guild, 'rule', `flow${String(j).padStart(2, '0')}`, id.actor, f.rule(), j !== 0);
  await f.run('workflow');
  const list = f.events.at(-1)[1];
  assert.match(list.content, /flow00.*disabled.*30s cooldown\nmessage → send/);
  assert.doesNotMatch(list.content, /@everyone|flow11/);
  const control = { ...f.interaction, isButton: () => true, customId: list.components[0].components[1].data.custom_id,
    message: { author: f.me.user, flags: { has: () => true } }, async deferUpdate() {} };
  await feature.component(control, f.context);
  assert.match(f.events.at(-1)[1].content, /flow11/);
  f.actor.permissions = new PermissionsBitField();
  await assert.rejects(feature.component(control, f.context), /permission/);
});
test('workflow commands serialize with required options first and server permission defaults', () => {
  for (const c of feature.commands) {
    const data = c.data.toJSON(); assert.equal(data.dm_permission, false); assert.equal(data.default_member_permissions, String(P.ManageGuild));
    for (const sub of data.options) { let optional = false; for (const o of sub.options ?? []) { if (!o.required) optional = true; else assert.equal(optional, false); } }
  }
});
test('schema bounds JSON, types, events, action count, fields and arbitrary URL or executable fields', () => {
  for (const spec of [{ event: 'timer', actions: [] }, { event: 'message', actions: [{ type: 'eval', code: 'anything' }] }, { event: 'message', actions: Array(4).fill({ type: 'send', channel: id.dest, text: 'x' }) }]) assert.throws(() => workflow(spec));
  assert.throws(() => parse('{bad', workflow), /JSON/);
  assert.throws(() => parse('x'.repeat(6001), workflow), /6000/);
  assert.throws(() => embed({ title: 'hello', url: 'http://localhost' }), /fields/);
  assert.throws(() => embed({ description: 'x'.repeat(4097) }));
  assert.throws(() => workflow({ event: 'member-leave', conditions: { roles: [id.role] }, actions: [{ type: 'role-add', role: id.role }] }));
});
test('templates substitute once and keep interpolated embed text inside Discord limits', t => {
  const f = fixture(t); f.caller.user.username = '{server}';
  assert.equal(render('{user.name} {unknown} $(whoami)', f.event()), '{server} {unknown} $(whoami)');
  const reply = render('**Message** {message.content}', f.event({ content: '## Fake\n@everyone [test](url) <t:1:R>' }));
  assert.match(reply, /^\*\*Message\*\* \\## Fake/);
  assert.doesNotMatch(reply, /@everyone|\[test\]\(url\)|<t:1:R>/);
  assert.equal(render('{message.content}', f.event({ content: 'abc👩🏽‍🚀' }), 6), 'abc…');
  const spec = embed({ description: '{message.content}'.repeat(200), fields: Array.from({ length: 10 }, () => ({ name: '{server}', value: '{message.content}' })) });
  const rendered = renderEmbed(spec, f.event({ content: 'x'.repeat(1000) }));
  const total = rendered.description.length + rendered.fields.reduce((n, x) => n + x.name.length + x.value.length, 0);
  assert.ok(total <= 6000); assert.ok(rendered.fields.every(x => x.name && x.value));
});
test('rules match combined fresh roles, source channels, text, attachment and account age conditions', async t => {
  const f = fixture(t); f.put(f.rule({ conditions: { roles: [id.role], channels: [id.source], contains: 'HELLO', hasAttachment: false, minimumAccountAgeHours: 1 } }));
  await dispatch(f.event({ hasAttachment: false }), f.context, 3600000); assert.equal(sends(f).length, 0);
  f.caller.roles.cache.set(id.role, f.role);
  assert.equal(await dispatch(f.event({ hasAttachment: false }), f.context, 3600000), false);
  assert.equal(sends(f).length, 1); assert.deepEqual(sends(f)[0][2].allowedMentions, { parse: [], repliedUser: false });
});
test('guild, bot, webhook, revoked operator and source/destination channel checks fail closed', async t => {
  const f = fixture(t); f.put(f.rule());
  await dispatch(f.event({ webhook: 'webhook' }), f.context); f.caller.user.bot = true; await dispatch(f.event(), f.context); f.caller.user.bot = false;
  f.context.config.server.id = 'other'; await dispatch(f.event(), f.context); f.context.config.server.id = id.guild;
  f.actor.permissions = new PermissionsBitField(); await dispatch(f.event(), f.context); f.actor.permissions = all();
  f.source.denied.add(id.actor); await dispatch(f.event(), f.context); f.source.denied.clear();
  f.dest.denied.add(id.bot); await dispatch(f.event(), f.context);
  assert.equal(sends(f).length, 0); assert.match(store(f.db).get(id.guild, 'rule', 'test').last_error, /permission/);
});
test('cooldowns persist and concurrent dispatches cannot duplicate a rule action', async t => {
  const f = fixture(t); f.put(f.rule());
  await Promise.all([dispatch(f.event(), f.context, 1000), dispatch(f.event(), f.context, 1000)]);
  assert.equal(sends(f).length, 1);
  await dispatch(f.event(), f.context, 2000); assert.equal(sends(f).length, 1);
  await dispatch(f.event(), f.context, 32000); assert.equal(sends(f).length, 2);
});
test('edits, deletes, members, reactions and voice changes dispatch matching events', async t => {
  const f = fixture(t);
  const hooks = [
    ['message-edit', () => feature.messageUpdate({ ...f.message, content: 'before' }, f.message, f.context)],
    ['message-delete', () => feature.messageDelete(f.message, f.context)],
    ['member-join', () => feature.memberAdd(f.caller, f.context)],
    ['member-leave', () => feature.memberRemove(f.caller, f.context)],
    ['reaction-add', () => feature.reaction({ message: f.message, emoji: { name: '✅' } }, f.caller.user, f.context)],
    ['reaction-remove', () => feature.reactionRemove({ message: f.message, emoji: { name: '✅' } }, f.caller.user, f.context)],
    ['voice-join', () => feature.voiceStateUpdate({ channelId: null, channel: null }, { guild: f.guild, channelId: id.dest, channel: f.dest, member: f.caller }, f.context)],
    ['voice-leave', () => feature.voiceStateUpdate({ channelId: id.source, channel: f.source, member: f.caller }, { guild: f.guild, channelId: null, channel: null, member: f.caller }, f.context)],
    ['voice-move', () => feature.voiceStateUpdate({ channelId: id.source, channel: f.source, member: f.caller }, { guild: f.guild, channelId: id.dest, channel: f.dest, member: f.caller }, f.context)],
  ];
  for (const [event, hook] of hooks) { f.put(f.rule({ event })); f.db.exec('DELETE FROM workflow_limits'); await hook(); }
  assert.equal(sends(f).length, hooks.length);
  const before = sends(f).length; await feature.voiceStateUpdate({ channelId: id.source }, { channelId: id.source }, f.context); await feature.messageUpdate(f.message, f.message, f.context); assert.equal(sends(f).length, before);
});
test('role actions reject privileged roles, hierarchy changes and privileged targets', async t => {
  const f = fixture(t); f.put(f.rule({ actions: [{ type: 'role-add', role: id.role }] }));
  await dispatch(f.event(), f.context, 1000); assert.equal(f.events.filter(e => e[0] === 'role-add').length, 1);
  f.role.permissions = new PermissionsBitField(P.ManageMessages); await dispatch(f.event(), f.context, 40000);
  f.role.permissions = new PermissionsBitField(); f.role.position = 50; await dispatch(f.event(), f.context, 80000);
  f.role.position = 2; f.caller.permissions = all(); await dispatch(f.event(), f.context, 120000);
  assert.equal(f.events.filter(e => e[0] === 'role-add').length, 1);
});
test('multi-action workflow rechecks permission between actions and stops after a failure', async t => {
  const f = fixture(t); f.put(f.rule({ actions: [{ type: 'send', channel: id.dest, text: 'first' }, { type: 'send', channel: id.dest, text: 'second' }] }));
  const original = f.dest.send; f.dest.send = async p => { const result = await original(p); f.actor.permissions = new PermissionsBitField(); return result; };
  await dispatch(f.event(), f.context); assert.equal(sends(f).length, 1);
  assert.match(store(f.db).get(id.guild, 'rule', 'test').last_error, /permission/);
});
test('changing a workflow during permission fetch prevents stale delivery', async t => {
  const f = fixture(t); f.put(f.rule()); const original = f.guild.members.fetch;
  f.guild.members.fetch = async options => { f.put(f.rule({ actions: [{ type: 'send', channel: id.dest, text: 'replacement' }] })); f.guild.members.fetch = original; return original(options); };
  await dispatch(f.event(), f.context); assert.equal(sends(f).length, 0);
});
test('workflow commands save, show full JSON, disable and remove with fresh permissions', async t => {
  const f = fixture(t); Object.assign(f.values, { name: 'test', json: JSON.stringify(f.rule()) });
  await f.run('workflow'); assert.ok(store(f.db).get(id.guild, 'rule', 'test'));
  f.values.sub = 'show'; await f.run('workflow'); assert.equal(f.events.at(-1)[1].files[0].name, 'workflow.json');
  f.values.sub = 'enable'; f.values.enabled = false; await f.run('workflow'); await feature.message(f.message, f.context); assert.equal(sends(f).length, 0);
  f.values.sub = 'remove'; await f.run('workflow'); assert.equal(store(f.db).get(id.guild, 'rule', 'test'), null);
  f.actor.permissions = new PermissionsBitField(); f.values.sub = 'set'; await assert.rejects(f.run('workflow'), /permission/);
});
test('managed embeds create, edit, refresh and delete only their recorded bot message', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'create', name: 'rules', channel: f.dest, json: JSON.stringify({ title: 'Rules', description: '@everyone {server.count}' }) });
  await f.run('managedembed'); assert.equal(sends(f).length, 1); assert.equal(sends(f)[0][2].embeds[0].description, '@everyone 12'); assert.deepEqual(sends(f)[0][2].allowedMentions.parse, []);
  f.values.sub = 'edit'; f.values.json = JSON.stringify({ title: 'Updated' }); await f.run('managedembed');
  f.values.sub = 'refresh'; await f.run('managedembed'); assert.equal(f.events.filter(e => e[0] === 'edit').length, 2);
  f.dest.saved.author = f.caller.user; await assert.rejects(f.run('managedembed'), /owned/);
  f.dest.saved.author = f.me.user; f.values.sub = 'delete'; await f.run('managedembed'); assert.equal(f.events.filter(e => e[0] === 'delete').length, 1); assert.equal(store(f.db).get(id.guild, 'embed', 'rules'), null);
});
test('managed embed refresh cannot create a duplicate missing message or bypass changed permissions', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'create', name: 'rules', channel: f.dest, json: '{"title":"Rules"}' }); await f.run('managedembed');
  f.values.sub = 'refresh'; f.dest.saved = null; await assert.rejects(f.run('managedembed')); assert.equal(sends(f).length, 1);
  f.values.sub = 'delete'; await f.run('managedembed'); assert.equal(store(f.db).get(id.guild, 'embed', 'rules'), null);
  f.values.sub = 'create'; f.dest.denied.add(id.actor); await assert.rejects(f.run('managedembed'), /permission/); assert.equal(sends(f).length, 1);
});
test('uncertain managed create persists intent and sanitized error, requiring explicit deletion', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'create', name: 'rules', channel: f.dest, json: '{"title":"Rules"}' });
  f.dest.send = async () => { throw Object.assign(new Error('secret-token-request'), { code: 50013 }); };
  await assert.rejects(f.run('managedembed')); const row = store(f.db).get(id.guild, 'embed', 'rules');
  assert.equal(row.spec.messageId, null); assert.equal(row.last_error, 'Discord action failed (50013).');
  await assert.rejects(f.run('managedembed'), /already exists/);
});

test('SQLite restores configurations and claimed cooldowns after reopening', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-workflows-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite'); const first = new DatabaseSync(path);
  const spec = workflow({ event: 'member-join', actions: [{ type: 'send', channel: id.dest, text: 'hello' }] });
  const row = store(first).put(id.guild, 'rule', 'persistent', id.actor, spec);
  assert.equal(store(first).claim(id.guild, [['rule:persistent', 30000]], 1000), true); first.close();
  const reopened = new DatabaseSync(path); t.after(() => reopened.close());
  assert.deepEqual(store(reopened).get(id.guild, 'rule', 'persistent').spec, spec);
  assert.equal(store(reopened).current(row), true);
  assert.equal(store(reopened).claim(id.guild, [['rule:persistent', 30000]], 2000), false);
  assert.equal(store(reopened).claim(id.guild, [['rule:persistent', 30000]], 31000), true);
});
test('server and destination budgets bound floods across independently matching rules', async t => {
  const f = fixture(t); f.put(f.rule({ cooldownSeconds: 5 }));
  store(f.db).put(id.guild, 'rule', 'two', id.actor, f.rule({ cooldownSeconds: 5 }));
  await dispatch(f.event(), f.context, 1000); await dispatch(f.event(), f.context, 2000);
  assert.equal(sends(f).length, 1);
  await dispatch(f.event(), f.context, 6000); assert.equal(sends(f).length, 2);
  assert.equal(store(f.db).get(id.guild, 'rule', 'two').last_error, null);
});
test('partial events cannot match unavailable data, and nonexposed errors omit request text', async t => {
  const f = fixture(t); f.put(f.rule({ event: 'message-delete', conditions: { contains: 'hello' } }));
  await dispatch(f.event({ event: 'message-delete', content: undefined }), f.context, 1000); assert.equal(sends(f).length, 0);
  f.put(f.rule()); f.dest.send = async () => { throw new Error('private-runtime-token'); };
  await dispatch(f.event(), f.context, 2000);
  assert.equal(store(f.db).get(id.guild, 'rule', 'test').last_error, 'Discord action failed (unknown).');
});

test('irrelevant events make zero role lookups, but each matching event checks fresh roles', async t => {
  const f = fixture(t);
  f.put(f.rule({ conditions: { roles: [id.role], contains: 'HeLLo', hasAttachment: false } }));
  for (let n = 0; n < 100; n++)
    await dispatch(f.event({ content: 'Ordinary conversation', hasAttachment: false }), f.context, 1000 + n);
  await dispatch(f.event({ hasAttachment: true }), f.context, 2000);
  assert.deepEqual(f.events, []);
  await dispatch(f.event({ hasAttachment: false }), f.context, 3000);
  assert.equal(sends(f).length, 0);
  assert.deepEqual(f.events, [['fetch', id.user]]);
  f.caller.roles.cache.set(id.role, f.role);
  await dispatch(f.event({ hasAttachment: false }), f.context, 4000);
  assert.equal(sends(f).length, 1);
  f.caller.roles.cache.clear();
  await dispatch(f.event({ hasAttachment: false }), f.context, 40000);
  assert.equal(sends(f).length, 1);
});

test('cached rules track changes to event, enablement and removal', async t => {
  const f = fixture(t);
  f.put(f.rule({ event: 'message-edit' }));
  await dispatch(f.event(), f.context, 1);
  f.put(f.rule());
  await dispatch(f.event(), f.context, 40000);
  assert.equal(sends(f).length, 1);
  f.db.exec('UPDATE server_workflows SET enabled=0');
  await dispatch(f.event(), f.context, 80000);
  f.db.exec('DELETE FROM server_workflows');
  await dispatch(f.event(), f.context, 120000);
  assert.equal(sends(f).length, 1);
});
