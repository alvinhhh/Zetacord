'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType, AutoModerationActionType: A, MessageFlags } = require('discord.js');
const escalation = require('../src/escalation');
const { handleInteraction } = require('../src/events');
const { ModerationError } = require('../src/moderation/core');

const ids = { guild: '200000000000000001', actor: '200000000000000002', target: '200000000000000003', bot: '200000000000000004',
  feed: '200000000000000005', rule: '200000000000000006', role: '200000000000000007', regular: '200000000000000008' };
function fixture(t, file = ':memory:') {
  const events = []; const c = { db: new DatabaseSync(file), config: { server: { id: ids.guild }, client: { color: '#123456' } } };
  escalation.init(c.db); t.after(() => c.db.close());
  const guild = { id: ids.guild, ownerId: '200000000000000099' };
  const all = new PermissionsBitField(P.Administrator);
  const hierarchy = position => ({ position, comparePositionTo(other) { return position - other.position; } });
  function makeMember(id, position) { return { id, guild, user: { id, username: id }, permissions: all, roles: { highest: hierarchy(position) } }; }
  const actor = makeMember(ids.actor, 80); const bot = makeMember(ids.bot, 90); const target = makeMember(ids.target, 10);
  Object.assign(target, { permissions: new PermissionsBitField(), moderatable: true, kickable: true, bannable: true,
    async timeout(duration, reason) { events.push(['timeout', duration, reason]); }, async kick(reason) { events.push(['kick', reason]); } });
  const members = new Collection([[actor.id, actor], [bot.id, bot], [target.id, target]]);
  const everyone = { id: guild.id, kind: 'role', permissions: new PermissionsBitField() };
  const staff = { id: ids.role, kind: 'role', permissions: new PermissionsBitField(P.ManageGuild) };
  const regular = { id: ids.regular, kind: 'role', permissions: new PermissionsBitField() };
  const roles = new Collection([[everyone.id, everyone], [staff.id, staff], [regular.id, regular]]);
  guild.roles = { async fetch() { events.push(['roles-fetch']); return roles; } };
  guild.members = { async fetch(value) { assert.equal(value.force, true); events.push(['member-fetch', value.user]); return members.get(value.user); },
    async fetchMe(value) { assert.equal(value.force, true); return bot; } };
  const feed = { id: ids.feed, guildId: guild.id, type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Collection() }, permissionsFor(subject) {
      return subject.kind === 'role' && subject.id !== staff.id ? new PermissionsBitField() : all;
    }, async send(payload) { events.push(['feed', payload]); } };
  guild.channels = { async fetch(id) { return id === feed.id ? feed : null; } };
  const native = { id: ids.rule, guild, enabled: true, actions: [{ type: A.SendAlertMessage, metadata: { channelId: feed.id } }] };
  guild.autoModerationRules = { async fetch({ autoModerationRule, force }) {
    assert.equal(force, true);
    return autoModerationRule === native.id ? native : null;
  } };
  guild.bans = { async create(...args) { events.push(['ban', ...args]); } };
  const values = { action: 'warn', 'native-rule': ids.rule, threshold: 2, window: 60, feed };
  const i = { guild, guildId: guild.id, user: actor.user, member: actor,
    options: { getSubcommand: () => values.subcommand, getString: key => values[key] ?? null, getInteger: key => values[key] ?? null, getChannel: key => values[key] ?? null },
    async deferReply(payload) { this.deferred = true; this.ephemeral = !!(payload.flags & MessageFlags.Ephemeral); }, async editReply(payload) { events.push(['reply', payload]); } };
  async function command(action) { values.subcommand = action; return escalation.commands[0].execute(i, c); }
  async function setup(action = 'warn', threshold = 2) {
    if (!c.db.prepare('SELECT 1 FROM escalation_settings').get()) await command('enable');
    Object.assign(values, { action, threshold, duration: action === 'timeout' ? 30 : null }); await command('rule');
  }
  const start = Date.now() + 1000;
  function event(number, extra = {}) { return { guild, ruleId: ids.rule, userId: ids.target,
    action: { type: A.SendAlertMessage, metadata: { channelId: ids.feed } }, alertSystemMessageId: String(400000000000000000n + BigInt(number)),
    content: 'PRIVATE CONTENT SHOULD NOT BE SAVED', matchedContent: 'PRIVATE MATCH', ...extra }; }
  function run(number, delta = number * 1000, extra) { return escalation.execution(event(number, extra), c, start + delta); }
  return { c, guild, actor, bot, target, members, feed, regular, native, values, events, setup, command, run, event, start, file, interaction: i };
}

test('escalation schema provides opt-in, threshold management, decisions and review', () => {
  assert.deepEqual(escalation.commands[0].data.toJSON().options.map(option => option.name), ['enable', 'disable', 'rule', 'rules', 'remove', 'adjudications', 'resolve']);
});

test('expected moderation setup errors reach the interaction response while arbitrary errors stay private', async t => {
  const f = fixture(t); await f.command('enable');
  f.native.actions = []; f.values.subcommand = 'rule';
  Object.assign(f.interaction, { commandName: 'escalation', isChatInputCommand: () => true,
    isMessageComponent: () => false, isModalSubmit: () => false, inCachedGuild: () => true });
  const context = { ...f.c, features: [], commands: new Map([['escalation', escalation.commands[0]]]) };
  await handleInteraction(f.interaction, context);
  assert.equal(f.events.at(-1)[1].content, 'The enabled native AutoMod rule must send alerts to the configured private staff feed.');
  assert.equal(new ModerationError('Safe validation message').expose, true);
  assert.equal(new Error('PRIVATE PROVIDER DETAIL').expose, undefined);
  context.commands.set('escalation', { execute: async () => { throw new Error('PRIVATE PROVIDER DETAIL'); } });
  await handleInteraction(f.interaction, context);
  assert.equal(f.events.at(-1)[1].content, 'Zetacord could not finish this action. Check the current state before trying again.');
});

test('only opted-in selected native private-alert events count; raw content is never saved', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.run(1), { ignored: true });
  await f.setup();
  for (const extra of [{ action: { type: A.BlockMessage } }, { alertSystemMessageId: null }, { ruleId: ids.regular },
    { action: { type: A.SendAlertMessage, metadata: { channelId: ids.regular } } }]) assert.deepEqual(await f.run(2, 2000, extra), { ignored: true });
  assert.equal((await f.run(3)).state, 'observed');
  assert.equal(f.c.db.prepare('SELECT COUNT(*) AS n FROM escalation_events').get().n, 1);
  assert.doesNotMatch(JSON.stringify(f.c.db.prepare('SELECT * FROM escalation_decisions').all()), /PRIVATE/);
  assert.doesNotMatch(JSON.stringify(f.events.filter(row => row[0] === 'feed')), /PRIVATE/);
});

test('deduplication persists across actual SQLite reopen and a rolling window expires', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zetacord-escalation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const f = fixture(t, path.join(directory, 'state.sqlite')); await f.setup();
  assert.equal((await f.run(1)).state, 'observed');
  f.c.db.close(); f.c.db = new DatabaseSync(f.file); escalation.init(f.c.db);
  assert.deepEqual(await f.run(1), { duplicate: true });
  assert.equal((await f.run(2)).state, 'succeeded');
  assert.equal((await f.run(3, 70_000)).state, 'observed');
  assert.equal((await f.run(4, 71_000)).state, 'succeeded');
  assert.equal(f.c.db.prepare("SELECT COUNT(*) AS n FROM escalation_decisions WHERE state='succeeded'").get().n, 2);
});

test('message IDs deduplicate multiple native alert IDs and simultaneous delivery executes once', async t => {
  const f = fixture(t); await f.setup('kick', 1);
  const same = { messageId: '500000000000000001' };
  const results = await Promise.all([f.run(1, 1000, same), f.run(2, 1000, same)]);
  assert.equal(results.filter(result => result.duplicate).length, 1);
  assert.equal(f.events.filter(row => row[0] === 'kick').length, 1);
  const intent = f.events.findIndex(row => row[0] === 'feed'); const action = f.events.findIndex(row => row[0] === 'kick');
  assert.ok(intent < action);
});

test('thresholds progress through warning, short timeout and ban with durable outcomes', async t => {
  const f = fixture(t); await f.setup('warn', 2); await f.setup('timeout', 3); await f.setup('ban', 4);
  assert.equal((await f.run(1)).state, 'observed');
  for (const n of [2, 3, 4]) assert.equal((await f.run(n)).state, 'succeeded');
  assert.deepEqual(f.c.db.prepare("SELECT action FROM escalation_decisions WHERE state='succeeded' ORDER BY id").all().map(row => row.action), ['warn', 'timeout', 'ban']);
  assert.equal(f.events.find(row => row[0] === 'timeout')[1], 30_000);
  assert.equal(f.events.find(row => row[0] === 'ban')[2].deleteMessageSeconds, 0);
  assert.equal((await f.run(5)).state, 'observed');
  assert.equal(f.events.filter(row => row[0] === 'ban').length, 1);
});

test('creator permissions, bot permissions, hierarchy, membership and feed privacy are checked at execution', async t => {
  for (const change of [f => { f.actor.permissions = new PermissionsBitField(); }, f => { f.bot.permissions = new PermissionsBitField(P.ManageGuild); },
    f => { f.target.roles.highest.position = 100; f.actor.roles.highest.comparePositionTo = () => -1; },
    f => { f.members.delete(ids.target); }, f => { const previous = f.feed.permissionsFor; f.feed.permissionsFor = subject => subject === f.regular ? new PermissionsBitField(P.ViewChannel) : previous(subject); },
    f => { f.native.enabled = false; }]) {
    const f = fixture(t); await f.setup('kick', 1); change(f);
    assert.equal((await f.run(1)).state, 'skipped');
    assert.equal(f.events.filter(row => row[0] === 'kick').length, 0);
  }
});

test('private-feed failure and active timeout prevent mutation', async t => {
  const f = fixture(t); await f.setup('timeout', 1);
  f.target.communicationDisabledUntilTimestamp = f.start + 100_000;
  assert.equal((await f.run(1)).state, 'skipped');
  assert.equal(f.events.filter(row => row[0] === 'timeout').length, 0);
  f.target.communicationDisabledUntilTimestamp = null;
  await f.setup('kick', 2); f.feed.send = async () => { throw new Error('Network error'); };
  assert.equal((await f.run(2)).state, 'skipped');
  assert.equal(f.events.filter(row => row[0] === 'kick').length, 0);
  assert.equal(f.c.db.prepare('SELECT audit_state FROM escalation_decisions ORDER BY id DESC LIMIT 1').get().audit_state, 'unavailable');
});

test('permission revocation or disabling during the private intent send prevents the action', async t => {
  for (const change of [f => { f.actor.permissions = new PermissionsBitField(); },
    f => { f.c.db.prepare('UPDATE escalation_settings SET enabled=0').run(); }]) {
    const f = fixture(t); await f.setup('kick', 1); const original = f.feed.send;
    let sent = false;
    f.feed.send = async payload => { await original(payload); if (!sent) { sent = true; change(f); } };
    assert.equal((await f.run(1)).state, 'skipped');
    assert.equal(f.events.filter(row => row[0] === 'kick').length, 0);
  }
});

test('uncertain operations and interrupted reservations are never retried and hold later actions until reviewed', async t => {
  const f = fixture(t); await f.setup('kick', 1); await f.setup('ban', 2);
  f.target.kick = async () => { f.events.push(['kick']); throw new Error('Connection lost after request'); };
  const first = await f.run(1); assert.equal(first.state, 'uncertain');
  assert.deepEqual(await f.run(1), { duplicate: true });
  escalation.init(f.c.db);
  assert.equal((await f.run(2)).state, 'held');
  assert.equal(f.events.filter(row => row[0] === 'kick').length, 1);
  assert.equal(f.events.filter(row => row[0] === 'ban').length, 0);
  f.values.decision = first.decision; f.values.outcome = 'not-applied'; f.values.note = 'Checked membership and audit log.';
  await f.command('resolve');
  assert.equal(f.c.db.prepare('SELECT state FROM escalation_decisions WHERE id=?').get(first.decision).state, 'resolved');
  assert.equal(f.events.filter(row => row[0] === 'kick').length, 1);
  // Simulate a process ending after durable reservation and before recording an outcome.
  f.c.db.prepare("UPDATE escalation_decisions SET state='reserved' WHERE id=?").run(first.decision);
  escalation.init(f.c.db);
  assert.equal(f.c.db.prepare('SELECT state FROM escalation_decisions WHERE id=?').get(first.decision).state, 'uncertain');
  assert.equal((await f.run(3)).state, 'held');
});

test('private alerts are audited without moderation API mutation, and disabled/removed rules preserve history', async t => {
  const f = fixture(t); await f.setup('alert', 1);
  assert.equal((await f.run(1)).state, 'succeeded');
  assert.equal(f.events.filter(row => ['kick', 'ban', 'timeout'].includes(row[0])).length, 0);
  await f.command('rules'); assert.match(f.events.at(-1)[1].embeds[0].toJSON().fields[0].value, /alert/);
  await f.command('adjudications'); assert.match(f.events.at(-1)[1].content, /succeeded/);
  await f.command('remove'); assert.deepEqual(await f.run(2), { ignored: true });
  await f.command('disable'); assert.equal(f.c.db.prepare('SELECT enabled FROM escalation_settings').get().enabled, 0);
  assert.equal(f.c.db.prepare('SELECT COUNT(*) AS n FROM escalation_events').get().n, 1);
});

test('configuration rejects public feed, native rule without alerts, oversized timeout and missing action permissions', async t => {
  const f = fixture(t); const previous = f.feed.permissionsFor;
  f.feed.permissionsFor = subject => subject.id === ids.guild ? new PermissionsBitField(P.ViewChannel) : previous(subject);
  await assert.rejects(f.command('enable'), /hidden/);
  f.feed.permissionsFor = previous; await f.command('enable'); f.native.actions = [];
  await assert.rejects(f.command('rule'), /send alerts/);
  f.native.actions = [{ type: A.SendAlertMessage, metadata: { channelId: ids.feed } }];
  Object.assign(f.values, { action: 'timeout', duration: 3601 });
  await assert.rejects(f.command('rule'), /valid action/);
  Object.assign(f.values, { action: 'ban', duration: null }); f.actor.permissions = new PermissionsBitField(P.ManageGuild);
  await assert.rejects(f.command('rule'), /action permission/);
});

test('rule setup and listings show monitor status, human durations, creator and revision time', async t => {
  const f = fixture(t);
  await f.command('rules');
  assert.match(f.events.at(-1)[1].embeds[0].toJSON().description, /Disabled.*\n.*escalation enable/);
  f.values.window = 5400;
  await f.setup('timeout', 3);
  assert.match(f.events.at(-1)[1].content, /3 alerts in 1h 30m → Timeout for 30s/);
  await f.command('rules');
  const result = f.events.at(-1)[1];
  const card = result.embeds[0].toJSON();
  assert.deepEqual(result.allowedMentions, { parse: [] });
  assert.ok(card.description.includes(ids.feed));
  assert.ok(card.fields[0].name.includes(ids.rule));
  assert.match(card.fields[0].value, /3 alerts in 1h 30m → Timeout for 30s\nSaved by <@\d+> · <t:\d+:f> \(<t:\d+:R>\)/);
  await f.command('disable');
  await f.setup('warn', 1);
  assert.match(f.events.at(-1)[1].content, /Monitoring is disabled[\s\S]*No DM/);
  await f.command('remove');
  assert.match(f.events.at(-1)[1].content, /1 alert\. Threshold removed/);
});

test('the private audit distinguishes intent, outcome and decision pages without matched content', async t => {
  const f = fixture(t); await f.setup('timeout', 1);
  for (let n = 1; n <= 11; n++) await f.run(n);
  const [intent, result] = f.events.filter(([event]) => event === 'feed').map(([, payload]) => {
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    return payload.embeds[0].toJSON();
  });
  assert.match(intent.title, /#1 · Timeout · Pending checks/);
  assert.match(result.title, /#1 · Timeout · Succeeded/);
  assert.match(intent.description, /1 alert in 1m → Timeout for 30s\n<t:\d+:f> \(<t:\d+:R>\)/);
  await f.command('adjudications');
  const payload = f.events.at(-1)[1];
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  const page = payload.embeds[0].toJSON();
  assert.equal(page.fields.length, 10);
  assert.match(page.footer.text, /Page 1 of 2.*page:2/);
  assert.match(page.fields[0].value, /<t:\d+:f> \(<t:\d+:R>\).*\nRule .*\nStaff feed · delivered/);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  f.values.page = 3;
  await f.command('adjudications');
  assert.match(f.events.at(-1)[1].content, /last page is 2/);
});

test('a review race records one outcome and exposes only a safe review status to the list', async t => {
  const f = fixture(t); await f.setup('kick', 1);
  f.target.kick = async () => { throw new Error('Discord connection'); };
  const first = await f.run(1);
  Object.assign(f.values, { decision: first.decision, outcome: 'not-applied', note: '**Private review** @everyone' });
  const outcomes = await Promise.allSettled([f.command('resolve'), f.command('resolve')]);
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
  const reviews = f.events.filter(([event, payload]) => event === 'feed' && /Reviewed/.test(payload.embeds[0].toJSON().title));
  assert.equal(reviews.length, 1);
  const fields = reviews[0][1].embeds[0].toJSON().fields;
  assert.doesNotMatch(fields.find(field => field.name === 'Details').value, /\*\*Private|@everyone/);
  await f.command('adjudications');
  const decision = f.events.at(-1)[1].embeds[0].toJSON().fields[0];
  assert.match(decision.value, /Not applied.*Reviewed by/);
  assert.doesNotMatch(decision.value, /Private review/);
});

test('a failed review notification reports the saved decision and unavailable staff feed', async t => {
  const f = fixture(t); await f.setup('ban', 1);
  f.guild.bans.create = async () => { throw new Error('Uncertain'); };
  const first = await f.run(1);
  Object.assign(f.values, { decision: first.decision, outcome: 'applied', note: 'Confirmed in Discord' });
  f.feed.send = async () => { throw new Error('Provider detail'); };
  await f.command('resolve');
  assert.match(f.events.at(-1)[1].content, /Applied.*No action was retried.*Review saved.*staff feed/);
  assert.doesNotMatch(f.events.at(-1)[1].content, /Provider detail/);
  assert.equal(f.c.db.prepare('SELECT audit_state FROM escalation_decisions').get().audit_state, 'unavailable');
});
