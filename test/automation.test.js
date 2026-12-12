'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const automation = require('../src/automation');
const { store } = require('../src/automation/store');
const { render } = require('../src/automation/safety');

const ids = { guild: '100000000000000001', actor: '100000000000000002', user: '100000000000000003',
  bot: '100000000000000004', channel: '100000000000000005', other: '100000000000000006', role: '100000000000000007', rule: '100000000000000008' };
const all = () => new PermissionsBitField(P.Administrator);
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path); t.after(() => db.close()); automation.init(db);
  const events = [], values = {};
  const guild = { id: ids.guild, name: 'Example', memberCount: 12, ownerId: '100000000000000099' };
  const member = (id, permissions) => ({ id, guild, user: { id, username: 'Member', bot: false, createdTimestamp: Date.now() - 3600000 },
    permissions, roles: { cache: new Collection(), highest: {position:id===ids.user?1:5,comparePositionTo(other){return this.position-other.position;}} }, kickable: true, async kick(reason) { events.push(['kick', id, reason]); } });
  const actor = member(ids.actor, all()), caller = member(ids.user, new PermissionsBitField([P.ViewChannel, P.SendMessages])), me = member(ids.bot, all());
  me.user.bot = true;
  const members = new Map([[ids.actor, actor], [ids.user, caller], [ids.bot, me]]);
  guild.members = { async fetch(options) { events.push(['fetch-member', options]); const found = members.get(options.user ?? options); if (!found) throw new Error('Unknown member'); return found; }, async fetchMe() { return me; } };
  const page = new Collection();
  const channel = id => ({ id, guildId: guild.id, guild, type: ChannelType.GuildText,
    permissionsFor(who) { return who.id === ids.user ? caller.permissions : all(); },
    async send(payload) { events.push(['send', id, payload]); return { id: 'sent' }; },
    async setRateLimitPerUser(seconds, reason) { events.push(['slowmode', id, seconds, reason]); },
    async bulkDelete(messages, filterOld) { events.push(['purge', id, messages, filterOld]); return new Collection(messages.map(m => [m.id, m])); },
    messages: { async fetch(options) { events.push(['fetch-messages', id, options]); return page; } },
  });
  const current = channel(ids.channel), other = channel(ids.other);
  const channels = new Map([[ids.channel, current], [ids.other, other]]);
  guild.channels = { cache: channels, async fetch(id) { return channels.get(id); } };
  guild.roles = { async fetch(id) { return id === ids.role ? { id, guild } : null; } };
  const rules = new Collection();
  guild.autoModerationRules = {
    async create(options) { events.push(['automod-create', options]); const rule = { id: ids.rule, guild, ...options }; rules.set(rule.id, rule); return rule; },
    async fetch(options) { return options.autoModerationRule ? rules.get(options.autoModerationRule) : rules; },
    async delete(id, reason) { events.push(['automod-delete', id, reason]); rules.delete(id); },
    async edit(id, options) { events.push(['automod-edit', id, options]); Object.assign(rules.get(id), options); },
  };
  const client = { user: me.user, guilds: { cache: new Map([[guild.id, guild]]), async fetch() { return guild; } } };
  const context = { db, client, commands: new Map([['help', {}]]), config: { client: {prefix:'!'}, server: { id: guild.id } } };
  const i = { guild, guildId: guild.id, user: actor.user, member: actor, channel: current, channelId: current.id,
    options: { getSubcommand: () => values.sub ?? 'set', getString: key => values[key] ?? null, getInteger: key => values[key] ?? null,
      getChannel: key => values[key] ?? null, getBoolean: key => values[key] ?? null },
    async deferReply(payload) { this.deferred = true; events.push(['defer', payload]); },
    async editReply(payload) { events.push(['reply', payload]); },
    async reply(payload) { events.push(['reply', payload]); },
  };
  function put(kind, name, data = {}, interval = 0, now = 1000) {
    store(db).put(guild.id, kind, name, actor.id, data, interval, now);
  }
  const message = { id: 'message', guild, guildId: guild.id, author: caller.user, member: caller, channel: current, channelId: current.id,
    content: '', attachments: new Collection(), async delete() { events.push(['delete']); } };
  const response = (data = {}) => ({ channel: null, roles: [], template: 'Hello {user.name}', cooldown: 30000, ...data });
  return { db, events, values, guild, actor, caller, me, members, current, other, channels, context, i, put, page, message, response, rules, client };
}
async function run(f, name) { return automation.commands.find(c => c.data.name === name).execute(f.i, f.context); }
function sent(f) { return f.events.filter(e => e[0] === 'send'); }

function pageButton(f, payload) {
  return { ...f.i, isButton: () => true, customId: payload.components[0].components[1].data.custom_id,
    message: { author: f.me.user, flags: { has: flag => flag === MessageFlags.Ephemeral } },
    async deferUpdate() { f.events.push(['ack']); } };
}

test('automation paging preserves whole rows and rechecks owner, message, guild and current authority', async t => {
  const f = fixture(t); f.values.sub = 'list';
  await run(f, 'timedpost');
  assert.match(f.events.at(-1)[1].content, /timedpost set.*timedpost calendar/);
  for (let j = 0; j < 12; j++) f.put('timedpost', `post-${String(j).padStart(2, '0')}`,
    { channel: ids.channel, template: 'Private template' }, 600000);
  await run(f, 'timedpost');
  const first = f.events.at(-1)[1], click = pageButton(f, first);
  assert.match(first.content, /Page 1\/2/);
  assert.doesNotMatch(first.content, /post-10|Private template/);
  assert.ok(first.components[0].components[0].data.disabled);
  assert.deepEqual(first.allowedMentions.parse, []);
  assert.equal(await automation.component(click, f.context), true);
  const second = f.events.at(-1)[1];
  assert.match(second.content, /Page 2\/2[\s\S]*post-11/);
  assert.ok(second.components[0].components[1].data.disabled);
  for (const override of [{ user: f.caller.user }, { guildId: ids.other }, { message: { author: f.me.user } },
    { message: { ...click.message, author: f.caller.user } }, { customId: 'listing:auto:constructor:' + ids.actor + ':1' }])
    await assert.rejects(automation.component({ ...click, ...override }, f.context), /unavailable/);
  f.actor.permissions = new PermissionsBitField();
  await assert.rejects(automation.component(click, f.context), /permission/);
  assert.equal(f.events.filter(([kind]) => kind === 'reply').length, 3);
});

test('paged tags filter roles again and never reveal names after access is removed', async t => {
  const f = fixture(t); f.values.sub = 'list'; f.i.user = f.caller.user;
  f.caller.roles.cache.set(ids.role, {});
  for (let j = 0; j < 11; j++) f.put('tag', 'secret-' + j, f.response({ roles: [ids.role] }));
  await run(f, 'tag');
  const click = pageButton(f, f.events.at(-1)[1]);
  f.caller.roles.cache.clear();
  await automation.component(click, f.context);
  assert.match(f.events.at(-1)[1].content, /No tags/);
  assert.doesNotMatch(f.events.at(-1)[1].content, /secret/);
  assert.deepEqual(f.events.at(-1)[1].components, []);
});

test('AutoMod names cannot inject formatting and field errors show the option to fix', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'keyword', keywords: 'abc', name: '@everyone **bold** [label](link)', 'exempt-roles': '123' });
  await assert.rejects(run(f, 'automod'), /exempt-roles.*17–20/);
  delete f.values['exempt-roles'];
  await run(f, 'automod'); f.values.sub = 'list'; await run(f, 'automod');
  const payload = f.events.at(-1)[1];
  assert.doesNotMatch(payload.content, /@everyone|\*\*bold\*\*|\[label\]\(link\)/);
  assert.match(payload.content, /automod enable/);
  assert.deepEqual(payload.allowedMentions.parse, []);
});

test('prefix lists reflect the active prefix, disabled state and saved cooldown', async t => {
  const f = fixture(t); f.values.sub = 'list'; f.put('custom', 'team-info', f.response());
  await run(f, 'customcommand'); assert.match(f.events.at(-1)[1].content, /!team-info.*30s cooldown/);
  f.context.config.client.prefix = ''; await run(f, 'customcommand');
  assert.match(f.events.at(-1)[1].content, /prefix off[\s\S]+appearance settings/);
});

test('all automation slash schemas serialize, use unique names and order required options first', () => {
  const names = new Set();
  function options(nodes) {
    let optional = false;
    for (const node of nodes ?? []) {
      if (node.type === 1 || node.type === 2) { options(node.options); continue; }
      if (!node.required) optional = true;
      if (node.required) assert.equal(optional, false, node.name);
    }
  }
  for (const command of automation.commands) {
    const data = command.data.toJSON(); assert.ok(!names.has(data.name)); names.add(data.name); options(data.options);
    assert.equal(data.dm_permission, false);
  }
  assert.equal(names.size, 10);
});

test('configuration rejects another guild and re-fetches permission rather than trusting interaction data', async t => {
  const f = fixture(t); Object.assign(f.values, { name: 'hello', text: 'hi', channel: f.current, 'interval-minutes': 5 });
  f.context.config.server.id = 'elsewhere'; await assert.rejects(run(f, 'timedpost'), /configured server/);
  f.context.config.server.id = ids.guild; f.i.member = { permissions: all() }; f.actor.permissions = new PermissionsBitField();
  await assert.rejects(run(f, 'timedpost'), /permission/); assert.equal(store(f.db).list(ids.guild, 'timedpost').length, 0);
});

test('timed posts check channel permissions and store due time without posting immediately', async t => {
  const f = fixture(t); Object.assign(f.values, { name: 'hello', text: 'hi', channel: f.other, 'interval-minutes': 5 });
  f.other.permissionsFor = who => who.id === ids.actor ? new PermissionsBitField() : all();
  await assert.rejects(run(f, 'timedpost'), /channel/); assert.equal(sent(f).length, 0);
  f.other.permissionsFor = () => all(); await run(f, 'timedpost');
  const saved = store(f.db).get(ids.guild, 'timedpost', 'hello');
  assert.equal(saved.data.channel, ids.other); assert.equal(saved.interval_ms, 300000); assert.ok(saved.next_ms > Date.now());
  assert.equal(sent(f).length, 0); assert.equal(f.events.find(e => e[0] === 'defer')[1].flags, MessageFlags.Ephemeral);
});

test('slowmode requires both actor and bot channel Manage Channels and supports disabling', async t => {
  const f = fixture(t); Object.assign(f.values, { seconds: 0, channel: f.current });
  f.current.permissionsFor = who => who.id === ids.actor ? new PermissionsBitField(P.ViewChannel) : all();
  await assert.rejects(run(f, 'slowmode'), /channel/);
  f.current.permissionsFor = () => all(); await run(f, 'slowmode');
  assert.deepEqual(f.events.find(e => e[0] === 'slowmode').slice(1, 3), [ids.channel, 0]);
});

test('native AutoMod keyword, preset and mention rules use correct Discord payloads and exemptions', async t => {
  const f = fixture(t);
  Object.assign(f.values, { sub: 'keyword', name: 'Blocked words', keywords: '*bad*, another', allow: 'notbad', 'exempt-roles': ids.role, 'exempt-channels': ids.other });
  await run(f, 'automod');
  const keyword = f.events.find(e => e[0] === 'automod-create')[1];
  assert.equal(keyword.triggerType, 1); assert.equal(keyword.enabled, true);
  assert.deepEqual(keyword.triggerMetadata, { keywordFilter: ['*bad*', 'another'], allowList: ['notbad'] });
  assert.deepEqual(keyword.exemptRoles, [ids.role]); assert.deepEqual(keyword.exemptChannels, [ids.other]); assert.deepEqual(keyword.actions, [{ type: 1 }]);
  f.values.sub = 'preset'; f.values.preset = 'all'; await run(f, 'automod');
  assert.deepEqual(f.events.filter(e => e[0] === 'automod-create').at(-1)[1].triggerMetadata.presets, [1, 2, 3]);
  f.values.sub = 'mentions'; f.values.limit = 5; await run(f, 'automod');
  assert.deepEqual(f.events.filter(e => e[0] === 'automod-create').at(-1)[1].triggerMetadata, { mentionTotalLimit: 5, mentionRaidProtectionEnabled: true });
});

test('native AutoMod combines member feedback with a private staff alert', async t => {
  const f = fixture(t);
  const everyone = { id: f.guild.id, permissions: new PermissionsBitField() };
  f.guild.roles.fetch = async () => new Collection([[everyone.id, everyone]]);
  f.current.permissionOverwrites = { cache: new Collection() };
  Object.assign(f.values, { sub: 'keyword', name: 'Links', keywords: 'blocked.example',
    feedback: 'Use the links channel.', alerts: f.current });
  await assert.rejects(run(f, 'automod'), /hidden from @everyone/);
  assert.equal(f.rules.size, 0);

  f.current.permissionsFor = who => who.id === everyone.id ? new PermissionsBitField() : all();
  await run(f, 'automod');
  assert.deepEqual(f.rules.get(ids.rule).actions, [
    { type: 1, metadata: { customMessage: 'Use the links channel.' } },
    { type: 2, metadata: { channel: f.current.id } },
  ]);
});

test('native AutoMod can toggle, replace exemptions, list and remove rules', async t => {
  const f = fixture(t); f.rules.set(ids.rule, { id: ids.rule, name: 'Test', guild: f.guild, enabled: true });
  Object.assign(f.values, { sub: 'enable', id: ids.rule, enabled: false }); await run(f, 'automod');
  assert.equal(f.rules.get(ids.rule).enabled, false);
  f.values.sub = 'exemptions'; await run(f, 'automod'); assert.deepEqual(f.rules.get(ids.rule).exemptRoles, []);
  f.values.sub = 'list'; await run(f, 'automod'); assert.match(f.events.at(-1)[1].content, /disabled/);
  f.values.sub = 'remove'; await run(f, 'automod'); assert.equal(f.rules.size, 0);
});

test('native AutoMod rejects missing bot permission and invalid or foreign exemptions', async t => {
  const f = fixture(t); Object.assign(f.values, { sub: 'keyword', name: 'Bad', keywords: 'a' });
  f.me.permissions = new PermissionsBitField(); await assert.rejects(run(f, 'automod'), /Manage Server/);
  f.me.permissions = all(); f.values['exempt-roles'] = '123'; await assert.rejects(run(f, 'automod'), /IDs/);
  delete f.values['exempt-roles']; f.values['exempt-channels'] = ids.other; f.other.guildId = 'foreign';
  await assert.rejects(run(f, 'automod'), /server/); assert.equal(f.events.filter(e => e[0] === 'automod-create').length, 0);
});

test('autodelete consumes matched messages only in scope and exempts staff, roles, pins and bots', async t => {
  const f = fixture(t); f.put('autodelete', 'links', { channel: ids.channel, filter: 'links', text: '', exemptRoles: [ids.role] });
  f.message.content = 'https://example.com';
  assert.equal(await automation.message(f.message, f.context), true); assert.equal(f.events.filter(e => e[0] === 'delete').length, 1);
  f.message.channelId = ids.other; assert.equal(await automation.message(f.message, f.context), false); f.message.channelId = ids.channel;
  f.message.pinned = true; assert.equal(await automation.message(f.message, f.context), false); f.message.pinned = false;
  f.caller.permissions = all(); assert.equal(await automation.message(f.message, f.context), false); f.caller.permissions = new PermissionsBitField();
  f.caller.roles.cache.set(ids.role, {}); assert.equal(await automation.message(f.message, f.context), false); f.caller.roles.cache.clear();
  f.message.author.bot = true; assert.equal(await automation.message(f.message, f.context), false);
  assert.equal(f.events.filter(e => e[0] === 'delete').length, 1);
});

test('revoking filter creator permissions stops deletions and records a safe failure', async t => {
  const f = fixture(t); f.put('autodelete', 'links', { channel: ids.channel, filter: 'links', exemptRoles: [] });
  f.message.content = 'https://example.com'; f.actor.permissions = new PermissionsBitField();
  assert.equal(await automation.message(f.message, f.context), false); assert.equal(f.events.filter(e => e[0] === 'delete').length, 0);
  assert.match(store(f.db).get(ids.guild, 'autodelete', 'links').last_error, /permission/);
});

test('filters run before autoresponses and arbitrary regex-like triggers are treated literally', async t => {
  const f = fixture(t);
  f.put('autodelete', 'links', { channel: ids.channel, filter: 'contains', text: 'forbidden', exemptRoles: [] });
  f.put('responder', 'hello', f.response({ trigger: 'forbidden', match: 'exact' })); f.message.content = 'forbidden';
  await automation.message(f.message, f.context); assert.equal(sent(f).length, 0);
  f.put('responder', 'literal', f.response({ trigger: '^(a+)+$', match: 'exact' })); f.message.content = 'aaaaa';
  assert.equal(await automation.message(f.message, f.context), false);
  f.message.content = '^(a+)+$'; assert.equal(await automation.message(f.message, f.context), true);
});

test('templates interpolate once, cap input/output and never evaluate code or ping members', async t => {
  const f = fixture(t);
  const content = render('{user.name} {args} {arg1} {server.count} {unknown} $(touch /tmp/unsafe)',
    { guild: f.guild, user: { id: ids.user, username: '{server}' }, args: '{user} one' });
  assert.equal(content, '{server} {user} one {user} 12 {unknown} $(touch /tmp/unsafe)');
  assert.equal(render('x'.repeat(3000), { guild: f.guild }).length, 2000);
  const escaped = render('**Reply** {arg1} {args}', { guild: f.guild, args: '@everyone [test](url) <t:1:R>' });
  assert.match(escaped, /^\*\*Reply\*\*/);
  assert.doesNotMatch(escaped, /@everyone|\[test\]\(url\)|<t:1:R>/);
  assert.equal(render('{args}', { guild: f.guild, args: 'a'.repeat(499) + '💡' }), 'a'.repeat(499) + '…');
  f.put('custom', 'hello', f.response({ template: '@everyone {user} {args}' })); f.message.content = '!hello $(whoami)';
  assert.equal(await automation.message(f.message, f.context), true);
  assert.deepEqual(sent(f)[0][2].allowedMentions, { parse: [], repliedUser: false }); assert.match(sent(f)[0][2].content, /\$\(whoami\)/);
});

test('response restrictions use caller roles and channel permissions at runtime', async t => {
  const f = fixture(t); f.put('custom', 'hello', f.response({ roles: [ids.role], channel: ids.channel })); f.message.content = '!hello';
  assert.equal(await automation.message(f.message, f.context), false);
  f.caller.roles.cache.set(ids.role, {}); f.caller.permissions = new PermissionsBitField(P.ViewChannel);
  assert.equal(await automation.message(f.message, f.context), false);
  f.caller.permissions = new PermissionsBitField([P.ViewChannel, P.SendMessages]);
  assert.equal(await automation.message(f.message, f.context), true);
  assert.equal(await automation.message(f.message, f.context), false); assert.equal(sent(f).length, 1);
});

test('at most one responder runs per message and channel cooldown bounds floods across rules', async t => {
  const f = fixture(t);
  for (const name of ['one', 'two']) f.put('responder', name, f.response({ trigger: 'hello', match: 'contains' }));
  f.message.content = 'HELLO world'; assert.equal(await automation.message(f.message, f.context), true);
  assert.equal(await automation.message(f.message, f.context), false); assert.equal(sent(f).length, 1);
});

test('custom commands cannot replace built-in commands or legacy aliases', async t => {
  const f = fixture(t); Object.assign(f.values, { name: 'help', text: 'Fake help' });
  await assert.rejects(run(f, 'customcommand'), /reserved/); f.values.name = 'eval'; await assert.rejects(run(f, 'customcommand'), /reserved/);
});

test('tag use and list enforce roles and ordinary members cannot configure tags', async t => {
  const f = fixture(t); f.put('tag', 'secret', f.response({ roles: [ids.role] })); f.i.user = f.caller.user;
  f.values.sub = 'list'; await run(f, 'tag'); assert.match(f.events.at(-1)[1].content, /No tags/);
  f.values.sub = 'use'; f.values.name = 'secret'; await run(f, 'tag'); assert.equal(sent(f).length, 0);
  f.values.sub = 'set'; f.values.text = 'new'; await assert.rejects(run(f, 'tag'), /permission/);
  f.caller.roles.cache.set(ids.role, {}); f.values.sub = 'use'; await run(f, 'tag'); assert.equal(sent(f).length, 1);
});

test('schedules and cooldowns survive closing and reopening SQLite, skip catch-up floods', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-automation-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const original = new DatabaseSync(path); automation.init(original);
  store(original).put(ids.guild, 'timedpost', 'hello', ids.actor, { channel: ids.channel, template: '{server}' }, 300000, 0);
  store(original).cooldown(ids.guild, 'persist', 1000, 60000); original.close();
  const f = fixture(t, path); assert.equal(store(f.db).cooldown(ids.guild, 'persist', 2000, 60000), false);
  await automation.tick(f.client, f.context, 36000000); await automation.tick(f.client, f.context, 36000000);
  assert.equal(sent(f).length, 1); assert.equal(store(f.db).get(ids.guild, 'timedpost', 'hello').next_ms, 36300000);
});

test('failed scheduled jobs advance once, record sanitized errors and do not block other jobs', async t => {
  const f = fixture(t); f.put('timedpost', 'a', { channel: ids.channel, template: 'bad' }, 300000, 0);
  f.put('timedpost', 'b', { channel: ids.other, template: 'good' }, 300000, 0);
  f.current.send = async () => { throw Object.assign(new Error('secret-token-in-request'), { code: 50013 }); };
  await automation.tick(f.client, f.context, 300000); await automation.tick(f.client, f.context, 300000);
  assert.equal(sent(f).length, 1); assert.equal(sent(f)[0][1], ids.other);
  assert.equal(store(f.db).get(ids.guild, 'timedpost', 'a').last_error, 'Discord action failed (50013).');
});

test('scheduled jobs recheck creator guild and channel permissions and bot permissions', async t => {
  const f = fixture(t); f.put('timedpost', 'post', { channel: ids.channel, template: 'hi' }, 300000, 0);
  f.actor.permissions = new PermissionsBitField(); await automation.tick(f.client, f.context, 300000); assert.equal(sent(f).length, 0);
  f.actor.permissions = all(); f.current.permissionsFor = () => new PermissionsBitField();
  await automation.tick(f.client, f.context, 600000); assert.equal(sent(f).length, 0);
});

test('overlapping tick calls cannot duplicate delivery', async t => {
  const f = fixture(t); f.put('timedpost', 'post', { channel: ids.channel, template: 'hi' }, 300000, 0);
  await Promise.all([automation.tick(f.client, f.context, 300000), automation.tick(f.client, f.context, 300000)]);
  assert.equal(sent(f).length, 1);
});

test('a scheduler pass processes at most twenty due jobs', async t => {
  const f = fixture(t);
  for (let index = 0; index < 25; index++) f.put('timedpost', `post${index}`, { channel: ids.channel, template: 'hi' }, 300000, 0);
  await automation.tick(f.client, f.context, 300000); assert.equal(sent(f).length, 20);
  await automation.tick(f.client, f.context, 300000); assert.equal(sent(f).length, 25);
});

test('removing and recreating a job during permission fetch invalidates the old delivery', async t => {
  const f = fixture(t); f.put('timedpost', 'post', { channel: ids.channel, template: 'old' }, 300000, 0);
  const original = f.guild.members.fetch;
  f.guild.members.fetch = async options => {
    store(f.db).remove(ids.guild, 'timedpost', 'post'); f.put('timedpost', 'post', { channel: ids.channel, template: 'new' }, 300000, 300000);
    f.guild.members.fetch = original; return original(options);
  };
  await automation.tick(f.client, f.context, 300000); assert.equal(sent(f).length, 0);
});

test('purge fetches one page, preserves pins, recent and old messages, and filters exact scope', async t => {
  const f = fixture(t), now = 20 * 86400000;
  f.put('autopurge', 'cleanup', { channel: ids.channel, minimumAge: 60000, filter: 'contains', text: 'delete' }, 300000, 0);
  const item = (id, age, content = 'delete', pinned = false) => ({ id, content, createdTimestamp: now - age, pinned, attachments: new Collection() });
  for (const m of [item('yes', 120000), item('recent', 100), item('pinned', 120000, 'delete', true), item('old', 15 * 86400000), item('other', 120000, 'keep')]) f.page.set(m.id, m);
  await automation.tick(f.client, f.context, now);
  const purges = f.events.filter(e => e[0] === 'purge'); assert.equal(purges.length, 1); assert.deepEqual(purges[0][2].map(m => m.id), ['yes']);
  assert.equal(f.events.filter(e => e[0] === 'fetch-messages').length, 1); assert.equal(purges[0][1], ids.channel);
});

test('join policy alerts, enforces age kicks and leaves older or privileged members alone', async t => {
  const f = fixture(t); f.put('joinpolicy', 'age', { minimumAge: 86400000, action: 'alert', channel: ids.channel });
  assert.equal(await automation.memberAdd(f.caller, f.context), false); assert.match(sent(f)[0][2].content, /alert/);
  f.put('joinpolicy', 'age', { minimumAge: 86400000, action: 'kick', channel: ids.channel });
  assert.equal(await automation.memberAdd(f.caller, f.context), true); assert.equal(f.events.filter(e => e[0] === 'kick').length, 1);
  f.caller.user.createdTimestamp = Date.now() - 2 * 86400000; assert.equal(await automation.memberAdd(f.caller, f.context), false);
  f.caller.user.createdTimestamp = Date.now(); f.caller.permissions = all(); assert.equal(await automation.memberAdd(f.caller, f.context), false);
  assert.equal(f.events.filter(e => e[0] === 'kick').length, 1);
});

test('join policy requires Kick Members at configuration and runtime and honors kick hierarchy', async t => {
  const f = fixture(t); Object.assign(f.values, { action: 'kick', 'minimum-age-hours': 24, channel: f.current });
  f.actor.permissions = new PermissionsBitField(P.ManageGuild); await assert.rejects(run(f, 'joinpolicy'), /permission/);
  f.actor.permissions = all(); await run(f, 'joinpolicy'); f.caller.kickable = false;
  assert.equal(await automation.memberAdd(f.caller, f.context), false); assert.equal(f.events.filter(e => e[0] === 'kick').length, 0);
  assert.match(store(f.db).get(ids.guild, 'joinpolicy', 'age').last_error, /hierarchy/);
  f.caller.kickable = true; f.actor.permissions = new PermissionsBitField(P.ManageGuild);
  await automation.memberAdd(f.caller, f.context); assert.equal(f.events.filter(e => e[0] === 'kick').length, 0);
});

test('join policy bounds log spam while continuing kicks during the cooldown', async t => {
  const f = fixture(t); f.put('joinpolicy', 'age', { minimumAge: 86400000, action: 'kick', channel: ids.channel });
  assert.equal(await automation.memberAdd(f.caller, f.context), true);
  assert.equal(await automation.memberAdd(f.caller, f.context), true);
  assert.equal(f.events.filter(e => e[0] === 'kick').length, 2); assert.equal(sent(f).length, 1);
});

test('join and leave announcements use configured templates without mentions or bot loops', async t => {
  const f = fixture(t); f.put('announcement', 'join', { channel: ids.channel, template: 'Welcome {user.name} to {server}' });
  f.put('announcement', 'leave', { channel: ids.other, template: '{user.id} left' });
  await automation.memberAdd(f.caller, f.context); await automation.memberRemove(f.caller, f.context);
  assert.equal(sent(f).length, 2); assert.equal(sent(f)[0][2].content, 'Welcome Member to Example');
  assert.deepEqual(sent(f)[1][2].allowedMentions.parse, []);
  f.caller.user.bot = true; await automation.memberAdd(f.caller, f.context); assert.equal(sent(f).length, 2);
});

test('rule count and invalid literal filters are bounded', async t => {
  const f = fixture(t);
  for (let index = 0; index < 100; index++) f.put('tag', `tag${index}`, f.response());
  assert.throws(() => f.put('tag', 'over-limit', f.response()), /100/);
  f.put('tag', 'tag1', f.response({ template: 'updated' })); assert.equal(store(f.db).list(ids.guild, 'tag').length, 100);
  Object.assign(f.values, { name: 'clean', channel: f.current, filter: 'contains' });
  await assert.rejects(run(f, 'autodelete'), /requires text/);
});

test('an age-rule owner cannot kick a member above their own role',async t=>{
  const f=fixture(t);
  f.put('joinpolicy','age',{minimumAge:48*3600000,action:'kick',channel:f.current.id});
  f.caller.roles.highest.position=8;
  f.me.roles.highest.position=20;
  assert.equal(await automation.memberAdd(f.caller,f.context),false);
  assert.ok(!f.events.some(e=>e[0]==='kick'));
});

test('message plans follow direct configuration changes, savepoints and channel moves', async t => {
  const f = fixture(t);
  f.message.content = 'example';
  const run = () => automation.filterMessage(f.message, f.context);
  f.put('autodelete', 'test', { channel: ids.other, filter: 'all', exemptRoles: [] });
  assert.equal(await run(), false);
  f.db.exec('SAVEPOINT edit');
  f.put('autodelete', 'test', { channel: ids.channel, filter: 'all', exemptRoles: [] });
  assert.equal(await run(), true);
  f.db.exec('ROLLBACK TO edit; RELEASE edit');
  assert.equal(await run(), false);
  f.put('responder', 'helpdesk', f.response({ trigger: 'EXAMPLE', match: 'contains' }));
  assert.equal(await automation.textCommand(f.message, f.context), true);
  f.db.exec('DELETE FROM automation_rules; DELETE FROM automation_cooldowns');
  assert.equal(await automation.textCommand(f.message, f.context), false);
  assert.equal(f.events.filter(event => event[0] === 'send').length, 1);
});
