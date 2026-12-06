'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const moderation = require('../src/moderation');
const { processDueMutes } = require('../src/moderation/service');

const GUILD = '200000000000000001', USER = '200000000000000002', ROLE = '200000000000000003';
let request = 0;
function fixture(t, { legacy = false } = {}) {
  const db = new DatabaseSync(':memory:');
  moderation.init(db);
  t.after(() => db.close());
  const guild = { id: GUILD, ownerId: 'owner', available: true };
  const ranked = position => ({ position, comparePositionTo(other) { return position - other.position; } });
  const role = { ...ranked(4), id: ROLE, guild, managed: false, permissions: new PermissionsBitField() };
  const actor = { id: 'actor', guild, permissions: new PermissionsBitField([P.ModerateMembers]), roles: { highest: ranked(10) } };
  const bot = { id: 'bot', guild, permissions: new PermissionsBitField([P.ManageRoles, P.ModerateMembers]), roles: { highest: ranked(20) } };
  const calls = [];
  const user = { id: USER, username: 'member' };
  const member = { id: USER, user, guild, moderatable: true,
    communicationDisabledUntilTimestamp: Date.now() + 60_000,
    roles: { highest: ranked(4), cache: new Map([[ROLE, role]]),
      async remove(id) { calls.push('role'); this.cache.delete(id); } },
    async timeout() { calls.push('timeout'); this.communicationDisabledUntilTimestamp = null; } };
  guild.roles = { async fetch(id) { return id ? role : new Map([[ROLE, role]]); } };
  guild.channels = { async fetch() { return new Map(); } };
  guild.members = { async fetch({ user: id }) { return id === actor.id ? actor : member; }, async fetchMe() { return bot; } };
  let mute = legacy ? null : { serverID: GUILD, userID: USER, userName: 'member', kind: 'role', roleID: ROLE,
    state: 'active', expiresAt: new Date(0), createdAt: new Date(1) };
  const records = [];
  const store = {
    records,
    async getMute() { return mute; },
    async createMute(record) { mute = { ...record, state: 'pending' }; },
    async setMuteRecovery(current, recovery) { assert.equal(current, mute); mute.recovery = { ...recovery }; },
    async removeMute() { mute = null; },
    async append(record) { records.push(record); },
    async dueMutes() { return mute ? [mute] : []; },
    async getMuteExpiry(current) { return current.expiryCase; },
    async appendMuteExpiry(current, record) {
      if (!current.expiryCase) { current.expiryCase = record; records.push(record); }
      return current.expiryCase;
    },
  };
  const client = { user: { id: 'bot', username: 'bot' }, guilds: { cache: new Map([[GUILD, guild]]) } };
  const context = { db, client, moderationStore: store, config: { server: {}, role: { muted: ROLE }, channel: {} } };
  async function run() {
    const interaction = { guild, user: { id: actor.id, username: 'moderator' }, id: `unmute-${++request}`,
      createdTimestamp: Date.now(), inGuild: () => true,
      options: { getUser: () => user, getString: () => 'Requested unmute' },
      async deferReply() { this.deferred = true; }, async editReply(payload) { this.output = payload; } };
    await moderation.commands.find(command => command.data.name === 'unmute').execute(interaction, context);
    return interaction.output.content;
  }
  return { guild, role, actor, bot, member, store, records, calls, context, client, run,
    sweep: () => processDueMutes(client, context, store) };
}

test('unmute removes a confirmed active grant even after it becomes privileged or reserved', async t => {
  const f = fixture(t);
  f.role.permissions.add(P.Administrator);
  f.context.config.role.support = [ROLE];
  f.context.config.role.muted = 'replacement';
  assert.match(await f.run(), /Unmuted/);
  assert.deepEqual(f.calls, ['role', 'timeout']);
  assert.equal(await f.store.getMute(), null);
  assert.equal(f.records[0].type, 'Unmute');
});

test('a role removal followed by timeout failure is audited and retries only the unresolved timeout', async t => {
  const f = fixture(t), expected = f.member.communicationDisabledUntilTimestamp;
  f.member.timeout = async () => { f.calls.push('timeout-failed'); throw Object.assign(new Error(), { code: 50013 }); };
  assert.match(await f.run(), /Unmute incomplete/);
  assert.deepEqual(f.calls, ['role', 'timeout-failed']);
  const current = await f.store.getMute();
  assert.equal(current.recovery.roleID, undefined);
  assert.equal(new Date(current.recovery.timeoutUntil).getTime(), expected);
  assert.equal(f.records[0].type, 'Unmute incomplete');
  assert.match(f.records[0].reason, /Removed role/);
  f.member.roles.cache.set(ROLE, f.role);
  f.member.communicationDisabledUntilTimestamp = expected + 60_000;
  assert.match(await f.run(), /different Discord timeout remains active/);
  assert.deepEqual(f.calls, ['role', 'timeout-failed']);
  assert.ok(f.member.roles.cache.has(ROLE));
  assert.equal(await f.store.getMute(), null);
  assert.match(f.records[1].reason, /different Discord timeout remains active/);
});

test('a failed role removal does not prevent timeout removal and retains only the role operation', async t => {
  const f = fixture(t);
  f.member.roles.remove = async () => { f.calls.push('role-failed'); throw Object.assign(new Error(), { code: 50013 }); };
  assert.match(await f.run(), /Unmute incomplete/);
  assert.deepEqual(f.calls, ['role-failed', 'timeout']);
  assert.deepEqual((await f.store.getMute()).recovery, { roleID: ROLE });
  assert.match(f.records[0].reason, /Removed timeout/);
});

test('a timeout preflight failure does not prevent an authorized role removal', async t => {
  const f = fixture(t);
  f.bot.permissions.remove(P.ModerateMembers);
  assert.match(await f.run(), /Unmute incomplete/);
  assert.deepEqual(f.calls, ['role']);
  assert.equal((await f.store.getMute()).recovery.roleID, undefined);
  assert.ok((await f.store.getMute()).recovery.timeoutUntil);
  assert.match(f.records[0].reason, /needs Moderate Members/);
});

test('a denied legacy role cannot gain automatic removal authority through an immediate recovery cursor', async t => {
  t.mock.method(console, 'error', () => {});
  for (const deny of [
    f => f.role.permissions.add(P.Administrator),
    f => f.bot.permissions.remove(P.ManageRoles),
  ]) {
    const f = fixture(t, { legacy: true });
    deny(f);
    assert.match(await f.run(), /Unmute incomplete/);
    assert.deepEqual(f.calls, ['timeout']);
    assert.deepEqual((await f.store.getMute()).recovery, { roleID: ROLE, roleBlocked: true });
    f.bot.permissions.add(P.ManageRoles);
    await f.sweep();
    assert.deepEqual(f.calls, ['timeout']);
    assert.ok(f.member.roles.cache.has(ROLE));
    assert.ok(await f.store.getMute());
  }
});

test('active ownership never bypasses the issuing moderator or bot role hierarchy', async t => {
  for (const deny of [f => { f.actor.roles.highest = { position: 2, comparePositionTo: other => 2 - other.position }; },
    f => { f.bot.roles.highest = { position: 2, comparePositionTo: other => 2 - other.position }; }]) {
    const f = fixture(t);
    f.role.permissions.add(P.Administrator);
    deny(f);
    assert.match(await f.run(), /highest role/);
    assert.deepEqual(f.calls, []);
    assert.equal(f.records.length, 0);
  }
});
