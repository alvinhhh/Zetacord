'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const { commands } = require('../src/moderation');
const { parseDuration, assertTarget, MAX_TIMEOUT } = require('../src/moderation/core');
const { processDueMutes, exclusive, ready } = require('../src/moderation/service');
const { schemas, createStore } = require('../src/moderation/store');

const { DatabaseSync } = require('node:sqlite');
const databases = [];
test.afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const GUILD = '100000000000000001';
const ACTOR = '100000000000000002';
const BOT = '100000000000000003';
const TARGET = '100000000000000004';
const CHANNEL = '100000000000000005';
const ROLE = '100000000000000006';
const OTHER = '100000000000000007';

function role(id, position, guild) {
  return { id, position, guild, permissions: new PermissionsBitField(), managed: false, comparePositionTo(other) { return position - other.position; } };
}
function memoryStore() {
  const records = [], mutes = new Map(), locks = new Map();
  return {
    records, mutes, locks,
    async append(record) { records.push(record); },
    async getMuteExpiry(mute) { return mute.expiryCase; },
    async appendMuteExpiry(mute, row) {
      if (!mute.expiryCase) { await this.append(row); mute.expiryCase = row; }
      return mute.expiryCase;
    },
    async setMuteRecovery(mute, recovery) { mute.recovery = recovery; return true; },
    async history(serverID, userID, page, size) {
      const matching = records.filter(record => record.serverID === serverID && record.userID === userID).reverse();
      return { records: matching.slice((page - 1) * size, page * size), count: matching.length };
    },
    async clearHistory(serverID, userID) {
      let count = 0;
      for (let i = records.length - 1; i >= 0; i--) {
        if (records[i].serverID === serverID && records[i].userID === userID) { records.splice(i, 1); count++; }
      }
      return count;
    },
    async getMute(guildID, userID) { return mutes.get(`${guildID}:${userID}`); },
    async createMute(record) {
      const key = `${record.serverID}:${record.userID}`;
      if (mutes.has(key)) throw Object.assign(new Error(), { code: 11000 });
      mutes.set(key, { ...record, state: 'pending' });
    },
    async activateMute(guildID, userID) { mutes.get(`${guildID}:${userID}`).state = 'active'; },
    async removeMute(guildID, userID) { mutes.delete(`${guildID}:${userID}`); },
    async dueMutes(ids, now) { return [...mutes.values()].filter(record => ids.includes(record.serverID) && record.expiresAt <= now); },
    async getLock(guildID, channelID) { return locks.get(`${guildID}:${channelID}`); },
    async createLock(record) { locks.set(`${record.serverID}:${record.channelID}`, record); },
    async removeLock(guildID, channelID) { locks.delete(`${guildID}:${channelID}`); },
  };
}

function fixture(overrides = {}) {
  const calls = [], guild = { id: GUILD, ownerId: OTHER, available: true };
  const perms = new PermissionsBitField(Object.values(P));
  const makeMember = (id, position) => ({
    id, guild, user: { id, username: `user${position}`, tag: `user${position}` },
    permissions: new PermissionsBitField(perms.bitfield), moderatable: true,
    roles: {
      highest: role(`${id}0`, position, guild), cache: new Map(),
      async add(id) { calls.push(['role-add', id]); this.cache.set(id, {}); },
      async remove(id) { calls.push(['role-remove', id]); this.cache.delete(id); },
    },
    async kick(reason) { calls.push(['kick', reason]); },
    async timeout(duration, reason) {
      calls.push(['timeout', duration, reason]);
      this.communicationDisabledUntilTimestamp = duration ? Date.now() + duration : null;
    },
    async disableCommunicationUntil(until, reason) {
      calls.push(['timeout-until', until, reason]);
      this.communicationDisabledUntilTimestamp = until.getTime();
    },
  });
  const actor = makeMember(ACTOR, 10), bot = makeMember(BOT, 20), target = makeMember(TARGET, 1);
  target.permissions = new PermissionsBitField();
  const mutedRole = role(ROLE, 2, guild);
  const members = new Map([[ACTOR, actor], [BOT, bot], [TARGET, target]]);
  guild.members = {
    async fetch({ user }) {
      if (!members.has(user)) throw Object.assign(new Error(), { code: 10007 });
      return members.get(user);
    },
    async fetchMe() { return bot; },
  };
  guild.roles = { async fetch(id) { return id === ROLE ? mutedRole : null; } };
  guild.bans = {
    async create(id, options) { calls.push(['ban', id, options]); },
    async remove(id, reason) { calls.push(['unban', id, reason]); },
    async fetch(options) { calls.push(['fetch-ban', options]); return { user: { id: options.user, username: 'banned' } }; },
  };
  const overwrites = new Map();
  const channel = {
    id: CHANNEL, guild, name: 'general', type: ChannelType.GuildText,
    permissionsFor(member) { return member.permissions; },
    isTextBased() { return true; },
    async send(message) { calls.push(['log', message]); },
    async bulkDelete(amount, filterOld) { calls.push(['purge', amount, filterOld]); return { size: amount - 1 }; },
    permissionOverwrites: {
      cache: overwrites,
      async edit(id, changes, options) {
        calls.push(['overwrite', id, changes, options]);
        const old = overwrites.get(id) || { allow: new PermissionsBitField(), deny: new PermissionsBitField() };
        for (const [name, value] of Object.entries(changes)) {
          old.allow.remove(P[name]); old.deny.remove(P[name]);
          if (value === true) old.allow.add(P[name]);
          if (value === false) old.deny.add(P[name]);
        }
        overwrites.set(id, old);
      },
    },
  };
  guild.channels = { async fetch(id) { if (!id) return new Map([[CHANNEL, channel]]); if (id !== CHANNEL) throw new Error(); return channel; } };
  const options = { user: target.user, reason: 'Test reason', duration: '30m', amount: 5, 'user-id': TARGET, confirm: true };
  const interaction = {
    guild, user: actor.user, channelId: CHANNEL, deferred: false, replied: false,
    inGuild() { return true; },
    options: Object.fromEntries(['User', 'String', 'Integer', 'Boolean', 'Channel'].map(type => [`get${type}`, name => options[name] ?? null])),
    async deferReply(reply) { this.deferred = true; calls.push(['defer', reply]); },
    async editReply(reply) { this.output = reply; calls.push(['reply', reply]); },
    async reply(reply) { this.replied = true; this.output = reply; calls.push(['reply', reply]); },
  };
  const store = memoryStore();
  const client = { user: bot.user, guilds: { cache: new Map([[GUILD, guild]]) } };
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  require('../src/moderation').init(db);
  let request = 0;
  const context = { db, config: { client: {}, server: {}, channel: {}, role: {}, ...overrides }, moderationStore: store, client };
  return { calls, guild, actor, bot, target, channel, mutedRole, members, options, interaction, store, context, client,
    async run(name) {
      const fixed = Boolean(interaction.id);
      if (!fixed) Object.assign(interaction, {id: String(++request), createdTimestamp: Date.now()});
      try { await commands.find(command => command.data.name === name).execute(interaction, context); }
      finally { if (!fixed) delete interaction.id; }
    } };
}

test('all 13 slash definitions serialize with default moderation permissions', () => {
  assert.equal(commands.length, 13);
  assert.equal(new Set(commands.map(command => command.data.name)).size, 13);
  for (const command of commands) {
    const data = command.data.toJSON();
    assert.ok(data.default_member_permissions);
  }
});

test('duration parsing accepts precise units and rejects overflow, junk and timeout limits', () => {
  assert.equal(parseDuration('30m'), 1800000);
  assert.equal(parseDuration('1.5h'), 5400000);
  assert.equal(parseDuration('2W'), 1209600000);
  for (const value of ['0s', '-1m', 'NaN', '30', '1h junk', '999999999999d', '366d', '0.0001s']) {
    assert.throws(() => parseDuration(value));
  }
  assert.throws(() => parseDuration('29d', MAX_TIMEOUT));
  assert.equal(parseDuration('1H 30m'), 5400000);
  assert.equal(parseDuration('1.001s'), 1001);
  assert.equal(parseDuration('1h0.001s'), 3600001);
  assert.equal(parseDuration('1d2h3m4.5s'), 93784500);
  assert.equal(parseDuration('4w', MAX_TIMEOUT), MAX_TIMEOUT);
  for (const input of ['10m 1h', '2m2m', '1.5h 1m', '1h +2s', '4w 1s', '2m junk', '1.0000000000000001s', '']) {
    assert.throws(() => parseDuration(input, MAX_TIMEOUT), /1s to 28d.*1h 30m/);
  }
});

test('target validation rejects self, owner, bot, equal roles and foreign guild members', () => {
  const f = fixture();
  assertTarget(f.guild, f.actor, f.bot, f.target);
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.actor), /yourself/);
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.bot), /this bot/);
  f.guild.ownerId = TARGET;
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.target), /owner/);
  f.guild.ownerId = OTHER;
  f.target.roles.highest = role(TARGET, 10, f.guild);
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.target), /Your highest role/);
  f.guild.ownerId = ACTOR;
  assertTarget(f.guild, f.actor, f.bot, f.target);
  f.target.roles.highest = role(TARGET, 20, f.guild);
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.target), /bot’s highest/);
  f.target.guild = { id: OTHER };
  assert.throws(() => assertTarget(f.guild, f.actor, f.bot, f.target), /this server/);
});

test('rejects DMs and configured foreign guilds before deferring or mutating', async () => {
  const f = fixture({ server: { id: OTHER } });
  await f.run('ban');
  assert.match(f.interaction.output.content, /not enabled/);
  assert.equal(f.calls.some(call => call[0] === 'defer'), false);
  f.interaction.guild = null;
  await f.run('ban');
  assert.match(f.interaction.output.content, /in a server/);
});

test('configured bot owner does not bypass Discord permissions', async () => {
  const f = fixture({ client: { owner: ACTOR } });
  f.actor.permissions = new PermissionsBitField();
  await f.run('ban');
  assert.match(f.interaction.output.content, /do not have permission/);
  assert.equal(f.calls.some(call => call[0] === 'ban'), false);
  assert.deepEqual(f.calls[0], ['defer', { flags: MessageFlags.Ephemeral }]);
});

test('permission and bot hierarchy failures never perform a ban', async () => {
  const f = fixture();
  f.bot.permissions.remove([P.Administrator, P.BanMembers]);
  await f.run('ban');
  assert.equal(f.calls.some(call => call[0] === 'ban'), false);
  assert.equal(f.store.records.length, 0);
  f.bot.permissions.add(P.BanMembers);
  f.target.roles.highest = role(TARGET, 30, f.guild);
  await f.run('ban');
  assert.equal(f.calls.some(call => call[0] === 'ban'), false);
});

test('ban awaits Discord and writes a compatible history record', async () => {
  const f = fixture();
  await f.run('ban');
  assert.match(f.interaction.output.content, /^Banned/);
  assert.equal(f.store.records[0].serverID, GUILD);
  assert.equal(f.store.records[0].userID, TARGET);
  assert.equal(f.store.records[0].type, 'Ban');
  assert.match(f.store.records[0].date, /^\d{2}\/\d{2}\/\d{4}$/);
  assert.equal(f.calls.find(call => call[0] === 'ban')[2].deleteMessageSeconds, 0);
  assert.deepEqual(f.interaction.output.allowedMentions, { parse: [] });
});

test('failed Discord mutation does not write a successful record', async () => {
  const f = fixture();
  f.guild.bans.create = async () => { throw Object.assign(new Error('private API detail'), { code: 50013 }); };
  await f.run('ban');
  assert.match(f.interaction.output.content, /Discord denied/);
  assert.equal(f.store.records.length, 0);
  assert.doesNotMatch(f.interaction.output.content, /private API detail/);
});

test('softban is ordered and reports retained ban if unban fails', async () => {
  const f = fixture();
  await f.run('softban');
  const effects = f.calls.filter(call => ['ban', 'unban'].includes(call[0]));
  assert.deepEqual(effects.map(call => call[0]), ['ban', 'unban']);
  assert.equal(effects[0][2].deleteMessageSeconds, 86400);
  f.guild.bans.remove = async () => { throw new Error(); };
  await f.run('softban');
  assert.match(f.interaction.output.content, /unban failed/);
  assert.equal(f.store.records.at(-1).type, 'Ban');
});

test('unban uses a banned user ID and logs the fetched user', async () => {
  const f = fixture();
  await f.run('unban');
  assert.match(f.interaction.output.content, /^Unbanned/);
  assert.equal(f.store.records[0].userID, TARGET);
  f.options['user-id'] = '../../invalid';
  await f.run('unban');
  assert.match(f.interaction.output.content, /valid user ID/);
});

test('warn requires a successful record and optional logging failures are explicit', async () => {
  const f = fixture({ channel: { logs: OTHER } });
  await f.run('warn');
  assert.equal(f.store.records[0].type, 'Warn');
  assert.match(f.interaction.output.content, /log channel could not/);
  f.store.append = async () => { throw new Error('mongodb://private'); };
  await f.run('warn');
  assert.doesNotMatch(f.interaction.output.content, /Warning recorded|mongodb/);
  assert.match(f.interaction.output.content, /Check \/history before retrying/);
});

test('a missing database blocks actions before Discord mutation', async () => {
  const f = fixture();
  delete f.context.moderationStore;
  await f.run('kick');
  assert.match(f.interaction.output.content, /client.database/);
  assert.equal(f.calls.some(call => call[0] === 'kick'), false);
});

test('mute without a configured role uses a native timeout and persists its deadline first', async () => {
  const f = fixture();
  f.target.disableCommunicationUntil = async until => {
    assert.ok(await f.store.getMute(GUILD, TARGET));
    f.calls.push(['timeout-until', until]);
  };
  await f.run('mute');
  const saved = await f.store.getMute(GUILD, TARGET);
  assert.equal(f.calls.find(call => call[0] === 'timeout-until')[1], saved.expiresAt);
  assert.equal(saved.kind, 'timeout');
  assert.equal(saved.state, 'active');
  assert.ok(saved.expiresAt > Date.now());
  assert.equal(f.store.records[0].type, 'Mute');
});

test('native mute rejects over 28 days, administrators and existing timeouts', async () => {
  const f = fixture();
  f.options.duration = '29d';
  await f.run('mute');
  assert.match(f.interaction.output.content, /28d/);
  f.options.duration = '1h';
  f.target.permissions.add(P.Administrator);
  await f.run('mute');
  assert.match(f.interaction.output.content, /Administrator/);
  f.target.permissions.remove(P.Administrator);
  f.target.moderatable = false;
  await f.run('mute');
  assert.match(f.interaction.output.content, /does not allow/);
  f.target.moderatable = true;
  f.target.communicationDisabledUntilTimestamp = Date.now() + 60000;
  await f.run('mute');
  assert.match(f.interaction.output.content, /already has an active timeout/);
  assert.equal(f.store.mutes.size, 0);
});

test('configured muted role supports legacy role mutes beyond the timeout limit', async () => {
  const f = fixture({ role: { muted: ROLE } });
  f.options.duration = '60d';
  await f.run('mute');
  assert.equal(f.target.roles.cache.has(ROLE), true);
  assert.equal((await f.store.getMute(GUILD, TARGET)).roleID, ROLE);
  assert.equal(f.calls.some(call => call[0] === 'timeout-until'), false);
  await f.run('mute');
  assert.match(f.interaction.output.content, /already has the muted role/);
});

test('invalid, managed and higher muted roles are rejected', async () => {
  const f = fixture({ role: { muted: OTHER } });
  await f.run('mute');
  assert.match(f.interaction.output.content, /Configure a muted role/);
  f.context.config.role.muted = ROLE;
  f.mutedRole.managed = true;
  await f.run('mute');
  assert.match(f.interaction.output.content, /Configure a muted role/);
  f.mutedRole.managed = false;
  f.actor.roles.highest = role(ACTOR, 2, f.guild);
  await f.run('mute');
  assert.match(f.interaction.output.content, /above the muted role/);
  assert.equal(f.store.mutes.size, 0);
});

test('failed mute retains its pending deadline for uncertain Discord outcomes', async () => {
  const f = fixture();
  f.target.disableCommunicationUntil = async () => { throw new Error('network lost'); };
  await f.run('mute');
  assert.match(f.interaction.output.content, /deadline is saved/);
  assert.equal((await f.store.getMute(GUILD, TARGET)).state, 'pending');
  assert.equal(f.store.records.length, 0);
});

test('manual unmute removes legacy role mutes even without a saved deadline', async () => {
  const f = fixture({ role: { muted: ROLE } });
  f.target.roles.cache.set(ROLE, {});
  await f.run('unmute');
  assert.equal(f.target.roles.cache.has(ROLE), false);
  assert.equal(f.store.records[0].type, 'Unmute');
});

test('manual unmute removes saved role after config changes, and cancels expiry', async () => {
  const f = fixture({ role: { muted: ROLE } });
  await f.run('mute');
  f.context.config.role.muted = '';
  await f.run('unmute');
  assert.equal(f.target.roles.cache.has(ROLE), false);
  assert.equal(f.store.mutes.size, 0);
  await processDueMutes(f.client, f.context, f.store, new Date(Date.now() + 3600000));
  assert.equal(f.store.records.filter(record => record.type === 'Unmute').length, 1);
});

test('native unmute clears Discord timeout and persistent deadline', async () => {
  const f = fixture();
  await f.run('mute');
  await f.run('unmute');
  assert.ok(f.calls.some(call => call[0] === 'timeout' && call[1] === null));
  assert.equal(f.store.mutes.size, 0);
});

test('startup sweep restores overdue role mutes and records automatic unmute', async () => {
  const f = fixture();
  f.target.roles.cache.set(ROLE, {});
  await f.store.createMute({ serverID: GUILD, userID: TARGET, userName: 'legacy', roleID: ROLE, kind: 'role', expiresAt: new Date(0) });
  await processDueMutes(f.client, f.context, f.store);
  assert.equal(f.target.roles.cache.has(ROLE), false);
  assert.equal(f.store.mutes.size, 0);
  assert.equal(f.store.records[0].type, 'Unmute');
  assert.equal(f.store.records[0].moderatorID, BOT);
});

test('expiry never removes another guild’s role or extends into a later mute', async () => {
  const f = fixture();
  const future = { serverID: GUILD, userID: TARGET, kind: 'role', roleID: ROLE, expiresAt: new Date(Date.now() + 60000) };
  await f.store.createMute(future);
  f.store.dueMutes = async () => [future, { ...future, serverID: OTHER, expiresAt: new Date(0) }];
  await processDueMutes(f.client, f.context, f.store);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.mutes.size, 1);
});

test('expiry retries permission failures and continues other due members', async t => {
  const f = fixture();
  const secondID = '100000000000000009';
  f.target.roles.cache.set(ROLE, {});
  f.target.roles.remove = async () => { throw Object.assign(new Error(), { code: 50013 }); };
  await f.store.createMute({ serverID: GUILD, userID: TARGET, kind: 'role', roleID: ROLE, expiresAt: new Date(0) });
  await f.store.createMute({ serverID: GUILD, userID: secondID, kind: 'timeout', expiresAt: new Date(0) });
  t.mock.method(console, 'error', () => {});
  await processDueMutes(f.client, f.context, f.store);
  assert.ok(await f.store.getMute(GUILD, TARGET));
  assert.equal(await f.store.getMute(GUILD, secondID), undefined);
});

test('expiry does not clear a later native timeout set outside the bot', async () => {
  const f = fixture();
  f.target.communicationDisabledUntilTimestamp = Date.now() + 86400000;
  await f.store.createMute({ serverID: GUILD, userID: TARGET, kind: 'timeout', expiresAt: new Date(0) });
  await processDueMutes(f.client, f.context, f.store);
  assert.equal(f.calls.some(call => call[0] === 'timeout'), false);
  assert.equal(f.store.records[0].type, 'Mute expired');
  assert.match(f.store.records[0].reason, /remains active/);
});

test('ready is idempotent and handles missing database configuration', async () => {
  const f = fixture();
  const handle = await ready(f.client, f.context);
  assert.equal(await ready(f.client, f.context), handle);
  handle.stop();
  delete f.context.moderationStore;
  assert.equal(await ready(f.client, f.context), undefined);
});

test('purge bounds deletion and reports actual count after filtering old messages', async () => {
  const f = fixture();
  await f.run('purge');
  assert.deepEqual(f.calls.find(call => call[0] === 'purge'), ['purge', 5, true]);
  assert.match(f.interaction.output.content, /Deleted 4 messages/);
  f.options.amount = 101;
  await f.run('purge');
  assert.match(f.interaction.output.content, /1 to 100/);
});

test('channel moderation rejects foreign channels and missing channel permissions', async () => {
  const f = fixture();
  f.channel.guild = { id: OTHER };
  await f.run('lock');
  assert.match(f.interaction.output.content, /this server/);
  f.channel.guild = f.guild;
  f.channel.permissionsFor = () => new PermissionsBitField();
  await f.run('purge');
  assert.match(f.interaction.output.content, /cannot view/);
  assert.equal(f.calls.some(call => ['purge', 'overwrite'].includes(call[0])), false);
});

test('lock preserves unrelated overwrites and unlock restores previous tri-state permissions', async () => {
  const f = fixture();
  f.channel.permissionOverwrites.cache.set(GUILD, {
    allow: new PermissionsBitField([P.SendMessages, P.AttachFiles]), deny: new PermissionsBitField([P.CreatePublicThreads]),
  });
  await f.run('lock');
  const locked = f.channel.permissionOverwrites.cache.get(GUILD);
  assert.equal(locked.deny.has(P.SendMessages), true);
  assert.equal(locked.allow.has(P.AttachFiles), true);
  await f.run('unlock');
  assert.equal(locked.allow.has(P.SendMessages), true);
  assert.equal(locked.deny.has(P.CreatePublicThreads), true);
  assert.equal(locked.allow.has(P.SendMessagesInThreads) || locked.deny.has(P.SendMessagesInThreads), false);
  assert.equal(locked.allow.has(P.AttachFiles), true);
  assert.equal(f.store.locks.size, 0);
});

test('unlock handles legacy locks by restoring inheritance without granting access', async () => {
  const f = fixture();
  await f.run('unlock');
  const changes = f.calls.find(call => call[0] === 'overwrite')[2];
  assert.deepEqual(changes, { SendMessages: null });
  assert.match(f.interaction.output.content, /inherit/);
});

test('history reads legacy records, bounds embeds and paginates beyond 25 cases', async () => {
  const f = fixture();
  for (let i = 0; i < 31; i++) f.store.records.push({ serverID: GUILD, userID: TARGET, type: 'Warn', mod: 'old mod', date: '12/01/2020', reason: 'x'.repeat(5000) });
  f.options.page = 6;
  await f.run('history');
  const embed = f.interaction.output.embeds[0].toJSON();
  assert.equal(embed.fields.length, 5);
  assert.match(embed.footer.text, /6 of 7/);
  assert.ok(embed.fields.every(field => field.value.length <= 1000));
  assert.match(embed.fields[0].value, /12\/01\/2020/);
  assert.doesNotMatch(embed.fields[0].value, /<t:/);
  assert.match(embed.footer.text, /Next .*page:7/);
  f.options.page = 8;
  await f.run('history');
  assert.match(f.interaction.output.content, /page 7 for the last page/);
});

test('the outbox, staff log, private receipt and history use the same case, even after retry', async () => {
  const f = fixture({ channel: { logs: CHANNEL } });
  const everyone = role(GUILD, 0, f.guild);
  f.guild.roles.fetch = async () => new Map([[GUILD, everyone]]);
  f.target.user.tag = f.target.user.username = '**target** <@123>\n# fake';
  f.actor.user.tag = '[mod](https://example.com)';
  f.options.reason = '**reason**\n> fake\n@everyone <t:123:f> ```';
  const append = f.store.append;
  f.store.append = async () => { throw new Error('private'); };
  await f.run('kick');
  const id = f.context.db.prepare('SELECT id FROM moderation_case_outbox').get().id;
  assert.ok(f.interaction.output.content.includes(id));
  assert.match(f.interaction.output.content, /saved locally/);
  const payload = f.calls.find(([event]) => event === 'log')[1];
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  const log = payload.embeds[0].toJSON();
  assert.equal(log.title, `Kick · Case ${id}`);
  assert.match(log.fields.find(field => field.name === 'Recorded').value, /<t:\d+:f> \(<t:\d+:R>\)/);
  f.store.append = append;
  await require('../src/moderation').tick(f.client, f.context, Date.now() + 86400000);
  assert.equal(f.store.records[0].reason, f.options.reason);
  await f.run('history');
  const history = f.interaction.output.embeds[0].toJSON();
  assert.equal(history.fields[0].name, log.title);
  assert.match(history.fields[0].value, /<t:\d+:f> \(<t:\d+:R>\)/);
  assert.match(history.footer.text, /1 record$/);
  for (const card of [log, history]) {
    const rendered = [card.description, ...card.fields.map(field => field.value)].join('\n');
    assert.doesNotMatch(rendered, /\*\*target|\*\*reason|\[mod\]\(|<@123>|@everyone|<t:123:f>|```|\n> fake/);
    assert.ok(rendered.includes('\\*\\*reason\\*\\*'));
  }
});

test('warnings and mutes give usable case IDs, precise times and explicit delivery status', async () => {
  const f = fixture();
  await f.run('warn');
  assert.match(f.interaction.output.content, /No DM sent\.[\s\S]*Case `[a-f\d]{24}`/);
  assert.ok(f.interaction.output.content.includes(f.store.records[0]._id));
  f.options.duration = '1h30m';
  await f.run('mute');
  const expiry = Math.floor(f.target.communicationDisabledUntilTimestamp / 1000);
  assert.ok(f.interaction.output.content.includes(`<t:${expiry}:f> (<t:${expiry}:R>)`));
  assert.match(f.interaction.output.content, /1h 30m.*Discord timeout/);
  const log = require('../src/moderation/service').logEmbed(f.store.records[1]).toJSON();
  assert.equal(log.fields.find(field => field.name === 'Duration').value, '1h 30m');
  await f.run('history');
  assert.match(f.interaction.output.embeds[0].toJSON().fields[0].value, /1h 30m/);
});

test('previews and ban details keep the selected ID visible and untrusted text literal', async () => {
  const f = fixture();
  f.options.preview = true;
  f.target.user.tag = '||fake||\n@everyone';
  f.options.reason = '[mask](https://example.com)\n# heading';
  f.guild.bans.fetch = async () => ({ user: f.target.user, reason: f.options.reason });
  for (const name of ['softban', 'baninfo']) {
    await f.run(name);
    const { content, allowedMentions } = f.interaction.output;
    assert.ok(content.includes(TARGET));
    assert.doesNotMatch(content, /\|\|fake|@everyone|\[mask\]\(|\n# /);
    assert.deepEqual(allowedMentions, { parse: [] });
    if (name === 'softban') assert.match(content, /No changes made[\s\S]*24 hours[\s\S]*without preview/);
  }
  assert.equal(f.store.records.length, 0);
});

test('permission failures identify the required permission without bypassing hierarchy', async () => {
  const f = fixture();
  f.bot.permissions = new PermissionsBitField();
  await f.run('ban');
  assert.match(f.interaction.output.content, /bot needs Ban Members/);
  f.bot.permissions.add(P.ViewChannel);
  await f.run('purge');
  assert.match(f.interaction.output.content, /Manage Messages.*overrides/);
  assert.equal(f.store.records.length, 0);
});

test('clearhistory needs confirmation, scopes to guild and retains active punishments', async () => {
  const f = fixture();
  await f.store.createMute({ serverID: GUILD, userID: TARGET, kind: 'timeout', expiresAt: new Date(Date.now() + 60000) });
  f.store.records.push({ serverID: GUILD, userID: TARGET }, { serverID: OTHER, userID: TARGET });
  f.options.confirm = false;
  await f.run('clearhistory');
  assert.equal(f.store.records.length, 2);
  f.options.confirm = true;
  await f.run('clearhistory');
  assert.equal(f.store.records.length, 1);
  assert.equal(f.store.records[0].serverID, OTHER);
  assert.equal(f.store.mutes.size, 1);
});

test('database schemas reuse logs and never TTL-delete punishment deadlines', () => {
  const mongoose = require('mongoose');
  const definitions = schemas(mongoose);
  assert.equal(definitions.log.options.collection, 'logs');
  assert.equal(definitions.log.path('date').instance, 'String');
  assert.equal(definitions.punishment.options.collection, 'moderation_punishments');
  assert.ok(definitions.punishment.indexes().every(([, options]) => !('expireAfterSeconds' in options)));
});

test('store queries always scope history, punishment and locks by guild', async () => {
  const calls = [];
  const query = { sort() { return this; }, skip() { return this; }, limit() { return this; }, lean() { return this; }, async exec() { return []; } };
  const model = Object.fromEntries(['find', 'countDocuments', 'deleteMany', 'findOne', 'updateOne', 'deleteOne'].map(method => [method, (...args) => { calls.push([method, ...args]); return query; }]));
  const store = createStore({ models: {}, model() { return model; } }, require('mongoose'));
  await store.history(GUILD, TARGET, 1, 5);
  await store.clearHistory(GUILD, TARGET);
  await store.getMute(GUILD, TARGET);
  await store.activateMute(GUILD, TARGET);
  await store.removeMute(GUILD, TARGET);
  await store.getLock(GUILD, CHANNEL);
  await store.removeLock(GUILD, CHANNEL);
  for (const [, filter] of calls) assert.equal(filter.serverID, GUILD);
});

test('concurrent operations for the same target execute serially', async () => {
  const seen = [];
  await Promise.all([
    exclusive('test-target', async () => { seen.push(1); await Promise.resolve(); seen.push(2); }),
    exclusive('test-target', async () => { seen.push(3); }),
  ]);
  assert.deepEqual(seen, [1, 2, 3]);
});

test('baninfo reads fresh Discord ban data privately and requires both ban permissions', async () => {
  const f = fixture();
  f.guild.bans.fetch = async options => {
    assert.deepEqual(options, { user: TARGET, force: true, cache: false });
    return { user: f.target.user, reason: 'Review completed' };
  };
  await f.run('baninfo');
  assert.match(f.interaction.output.content, /Review completed/);
  assert.equal(f.calls[0][1].flags, MessageFlags.Ephemeral);
  for (const member of [f.actor, f.bot]) {
    const before = member.permissions;
    member.permissions = new PermissionsBitField();
    await f.run('baninfo');
    assert.doesNotMatch(f.interaction.output.content, /Review completed/);
    member.permissions = before;
  }
  assert.equal(f.store.records.length, 0);
});

test('ban, softban and kick previews preserve state and respect target hierarchy', async () => {
  for (const name of ['ban', 'softban', 'kick']) {
    const f = fixture();
    f.options.preview = true;
    await f.run(name);
    assert.match(f.interaction.output.content, /Preview/);
    assert.equal(f.store.records.length, 0);
    assert.equal(f.calls.some(([action]) => ['ban', 'unban', 'kick', 'log'].includes(action)), false);
    f.guild.ownerId = TARGET;
    await f.run(name);
    assert.match(f.interaction.output.content, /owner/);
  }
});

test('redelivery and old interactions cannot repeat a moderation mutation', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const moderation = require('../src/moderation');
  const f = fixture(), db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  moderation.init(db);
  f.context.db = db;
  f.interaction.id = 'request';
  f.interaction.createdTimestamp = Date.now();
  await Promise.all([f.run('purge'), f.run('purge')]);
  assert.equal(f.calls.filter(([action]) => action === 'purge').length, 1);
  await moderation.tick(f.client, f.context, Date.now() + 86_400_001);
  f.interaction.createdTimestamp -= 16 * 60_000;
  await f.run('purge');
  assert.match(f.interaction.output.content, /expired/);
  assert.equal(f.calls.filter(([action]) => action === 'purge').length, 1);
});

test('moderation rechecks permissions after waiting for another action on the target', async () => {
  const f = fixture();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const blocker = exclusive(`member:${GUILD}:${TARGET}`, () => gate);
  const queued = f.run('ban');
  await new Promise(resolve => setImmediate(resolve));
  f.actor.permissions = new PermissionsBitField();
  release();
  await Promise.all([queued, blocker]);
  assert.match(f.interaction.output.content, /permission/);
  assert.equal(f.calls.some(([type]) => type === 'ban'), false);
});

test('known Discord mute refusals clear the pending deadline; ambiguous timeouts keep it', async () => {
  for (const [error, expected] of [[{status: 403}, 0], [{code: 50013}, 0], [{status: 502}, 1]]) {
    const f = fixture();
    f.target.disableCommunicationUntil = async () => { throw error; };
    await f.run('mute');
    assert.equal(f.store.mutes.size, expected);
    assert.equal(f.store.records.length, 0);
  }
});

test('failed private delivery after a ban retries the receipt without repeating the ban', async () => {
  const f = fixture();
  f.interaction.editReply = async () => { throw Error('reply unavailable'); };
  f.interaction.followUp = async p => { f.interaction.output = p; };
  await f.run('ban');
  assert.match(f.interaction.output.content, /^Banned/);
  assert.equal(f.interaction.output.flags, MessageFlags.Ephemeral);
  assert.equal(f.calls.filter(([kind]) => kind === 'ban').length, 1);
  assert.equal(f.store.records.length, 1);
});

test('a configured mute role cannot grant moderation privileges through a role or a channel', async () => {
  for (const channelOverride of [false, true]) {
    const f = fixture({role: {muted: ROLE}});
    if (channelOverride) f.channel.permissionOverwrites.cache.set(ROLE, {
      allow: new PermissionsBitField(P.ManageMessages), deny: new PermissionsBitField(),
    });
    else f.mutedRole.permissions = new PermissionsBitField(P.Administrator);
    await f.run('mute');
    assert.match(f.interaction.output.content, /moderation|administrative/i);
    assert.match(f.interaction.output.content, channelOverride ? /Manage Messages override/ : /Remove Administrator/);
    assert.equal(f.store.mutes.size, 0);
    assert.equal(f.calls.some(([name]) => name === 'role-add'), false);
  }
});

test('unlock preserves permission bits another moderator changed after locking', async () => {
  const f = fixture();
  await f.run('lock');
  const overwrite = f.channel.permissionOverwrites.cache.get(GUILD);
  overwrite.deny.remove(P.CreatePublicThreads);
  overwrite.allow.add(P.CreatePublicThreads);
  await f.run('unlock');
  assert.equal(overwrite.allow.has(P.CreatePublicThreads), true);
  assert.ok(!Object.hasOwn(f.calls.filter(([kind]) => kind === 'overwrite').at(-1)[2], 'CreatePublicThreads'));
  assert.equal(f.store.locks.size, 0);
});

test('a confirmed lock refusal releases the snapshot and an uncertain outcome retains it', async () => {
  for (const [error, size] of [[{code:50013},0], [Error('connection interrupted'),1]]) {
    const f = fixture();
    f.channel.permissionOverwrites.edit = async () => { throw error; };
    await f.run('lock');
    assert.equal(f.store.locks.size, size);
    assert.equal(f.store.records.length, 0);
  }
});

test('a moderation mute cannot assign the server support or subscription role', async () => {
  const f = fixture({role:{muted:ROLE,support:ROLE}});
  await f.run('mute');
  assert.match(f.interaction.output.content, /separate muted role/);
  assert.equal(f.calls.some(([name]) => name === 'role-add'), false);
  delete f.context.config.role.support;
  f.context.config.integrations = {memberships:{paid:ROLE}};
  await f.run('mute');
  assert.match(f.interaction.output.content, /separate muted role/);
  assert.equal(f.calls.some(([name]) => name === 'role-add'), false);
});

test('unmute after a configuration change removes only the role in the saved punishment', async () => {
  const f = fixture({ role:{muted:ROLE} });
  await f.run('mute');
  f.context.config.role.muted = OTHER;
  f.target.roles.cache.set(OTHER, {});
  await f.run('unmute');
  assert.equal(f.target.roles.cache.has(ROLE), false);
  assert.equal(f.target.roles.cache.has(OTHER), true);
  assert.equal(f.store.mutes.size, 0);
});

test('a process exit between Discord accepting a purge and storing its case cannot repeat the purge', async t => {
  const { spawnSync } = require('node:child_process');
  const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
  const { join } = require('node:path');
  const { tmpdir } = require('node:os');
  const { DatabaseSync } = require('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-purge-restart-'));
  t.after(() => rmSync(dir, {force:true,recursive:true}));
  const file = join(dir,'state.sqlite'), effects = join(dir,'accepted');
  const when = Date.now();
  const worker = `
    const { DatabaseSync } = require('node:sqlite');
    const { appendFileSync } = require('node:fs');
    const { ChannelType, PermissionsBitField, PermissionFlagsBits:P } = require('discord.js');
    const moderation = require(process.argv[1]);
    const [file,effects,guildId,actorId,channelId,time] = process.argv.slice(2);
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL');
    moderation.init(db);
    const bot = {permissions:new PermissionsBitField(P.Administrator)};
    const guild = {id:guildId,roles:{fetch:async()=>{}},members:{fetch:async()=>bot,fetchMe:async()=>bot}};
    guild.channels = {fetch:async()=>({guild,type:ChannelType.GuildText,permissionsFor:m=>m.permissions,
      bulkDelete:async()=>{appendFileSync(effects,'purged');process.exit(19);}})};
    const interaction = {id:'restart-request',createdTimestamp:Number(time),guild,channelId,user:{id:actorId},inGuild:()=>true,
      deferReply:async()=>{},options:{getChannel:()=>null,getInteger:()=>5,getString:()=>'Reason'}};
    moderation.commands.find(c=>c.data.name==='purge').execute(interaction,{db,config:{server:{id:guildId}},moderationStore:{}});
  `;
  const result = spawnSync(process.execPath, ['-e',worker,require.resolve('../src/moderation'),file,effects,GUILD,ACTOR,CHANNEL,String(when)], {encoding:'utf8'});
  assert.equal(result.status, 19, result.stderr);
  assert.equal(readFileSync(effects,'utf8'), 'purged');
  const f = fixture();
  f.context.db = new DatabaseSync(file);
  t.after(() => f.context.db.close());
  require('../src/moderation').init(f.context.db);
  Object.assign(f.interaction,{id:'restart-request',createdTimestamp:when});
  await f.run('purge');
  assert.match(f.interaction.output.content, /already received/);
  assert.equal(f.calls.filter(([action]) => action === 'purge').length, 0);
});

test('mutating slash commands fail closed without working request storage', async () => {
  const f = fixture();
  for (const db of [undefined, new DatabaseSync(':memory:')]) {
    f.context.db = db;
    if (db) databases.push(db);
    await f.run('purge');
    assert.match(f.interaction.output.content, /request storage is unavailable/);
    assert.equal(f.calls.filter(([action]) => action === 'purge').length, 0);
  }
  await f.run('baninfo');
  assert.match(f.interaction.output.content, /Banned user/);
});

test('a clear-history receipt is durable, scoped, visible to staff, and contains no erased reasons', async t => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-clear-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const f = fixture(), file = join(dir, 'state.sqlite');
  f.context.db = new DatabaseSync(file);
  require('../src/moderation').init(f.context.db);
  f.store.records.push({serverID:GUILD,userID:TARGET,reason:'sensitive case text'});
  await f.run('clearhistory');
  f.context.db.close();
  f.context.db = new DatabaseSync(file);
  t.after(() => f.context.db.close());
  await f.run('history');
  assert.match(f.interaction.output.content, /1 removed/);
  assert.ok(f.interaction.output.content.includes(ACTOR));
  assert.doesNotMatch(f.interaction.output.content, /sensitive case text/);
  const row = f.context.db.prepare('SELECT * FROM moderation_history_clears').get();
  assert.equal(row.guild,GUILD);
  assert.equal(row.member,TARGET);
  assert.ok(!JSON.stringify(row).includes('sensitive case text'));
  f.options.user = {id:OTHER, username:'Other'};
  await f.run('history');
  assert.doesNotMatch(f.interaction.output.content, /history clear/);
});

test('history clear fails before deletion if its audit cannot be saved, and preserves uncertain outcomes', async () => {
  const f = fixture();
  f.context.db.exec('DROP TABLE moderation_history_clears');
  let deletes = 0;
  f.store.clearHistory = async () => { deletes++; throw Error('connection lost'); };
  await f.run('clearhistory');
  assert.equal(deletes,0);
  require('../src/moderation').init(f.context.db);
  await f.run('clearhistory');
  assert.equal(deletes,1);
  await f.run('history');
  assert.match(f.interaction.output.content, /outcome unconfirmed/);
});

test('channel actions record a channel subject and never add a case against the moderator', async () => {
  const f = fixture();
  for (const name of ['purge','lock','unlock']) await f.run(name);
  assert.equal(f.store.records.length,3);
  for (const row of f.store.records) {
    assert.equal(row.channelID,CHANNEL);
    assert.equal(row.channelName,'general');
    assert.equal(row.moderatorID,ACTOR);
    assert.equal(row.userID,undefined);
    const embed = require('../src/moderation/service').logEmbed(row).toJSON();
    assert.equal(embed.fields[0].name,'Target channel');
    assert.ok(embed.fields[0].value.includes(CHANNEL));
  }
  assert.equal((await f.store.history(GUILD,ACTOR,1,5)).count,0);
});

test('a queued case prevents history deletion until it can be drained, then stays cleared', async () => {
  const f = fixture({server:{id:GUILD}});
  const append = f.store.append;
  f.store.append = async () => { throw Error('temporary write failure'); };
  await f.run('ban');
  assert.equal(f.calls.filter(([name]) => name === 'ban').length,1);
  assert.equal(f.store.records.length,0);
  let deletes = 0;
  const clear = f.store.clearHistory;
  f.store.clearHistory = async (...args) => { deletes++; return clear(...args); };
  await f.run('clearhistory');
  assert.equal(deletes,0);
  f.store.append = append;
  await f.run('clearhistory');
  assert.equal(deletes,1);
  const row = f.context.db.prepare('SELECT removed FROM moderation_history_clears').get();
  assert.equal(row.removed,1);
  await require('../src/moderation').tick(f.client, f.context, Date.now() + 86_400_000);
  assert.equal(f.store.records.length,0);
});

test('losing Administrator while queued cases drain prevents history deletion', async () => {
  const f = fixture({server:{id:GUILD}});
  const append = f.store.append;
  f.store.append = async () => { throw Error('write unavailable'); };
  await f.run('ban');
  f.store.append = async record => {
    await append(record);
    f.actor.permissions = new PermissionsBitField();
  };
  await f.run('clearhistory');
  assert.match(f.interaction.output.content, /Administrator/);
  assert.equal(f.store.records.length,1);
  assert.equal(f.context.db.prepare('SELECT COUNT(*) AS n FROM moderation_history_clears').get().n,0);
});

test('clearing an already recorded expiry completes cleanup so the case cannot reappear', async () => {
  const f = fixture();
  const expired = {serverID:GUILD, userID:TARGET, type:'Unmute', reason:'Expired'};
  await f.store.createMute({serverID:GUILD,userID:TARGET,kind:'timeout',expiresAt:new Date(0),
    expiryLogID:'saved-case',expiryCase:expired});
  f.store.records.push(expired);
  await f.run('clearhistory');
  assert.equal(f.store.mutes.size,0);
  assert.equal(f.store.records.length,0);
  await processDueMutes(f.client,f.context,f.store);
  assert.equal(f.store.records.length,0);
});
