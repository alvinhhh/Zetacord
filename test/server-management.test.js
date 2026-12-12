'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const feature = require('../src/server-management');
const C = require('../src/server-management/common');
const roles = require('../src/server-management/roles');
const feeds = require('../src/server-management/feeds');
const invites = require('../src/server-management/invites');
const activity = require('../src/server-management/activity');

const ids = { guild: '100000000000000001', bot: '100000000000000002', actor: '100000000000000003', user: '100000000000000004', channel: '100000000000000005', staff: '100000000000000006', voice: '100000000000000007', first: '100000000000000011', second: '100000000000000012', required: '100000000000000013', excluded: '100000000000000014', base: '100000000000000015' };
const bits = value => new PermissionsBitField(value);
const publicBits = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.Connect];
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  feature.init(db); feature.init(db);
  const ctx = { db, config: { server: { id: ids.guild }, role: {}, client: {} } };
  const guild = { id: ids.guild, ownerId: '100000000000000099', vanityURLCode: null };
  const roleMap = new Collection();
  function makeRole(id, position = 1, permissions = []) {
    const value = { id, name: id, position, permissions: bits(permissions), managed: false, guild,
      comparePositionTo(other) { return this.position - other.position; } };
    roleMap.set(id, value); return value;
  }
  const everyone = makeRole(ids.guild, 0, publicBits);
  guild.roles = { everyone, fetch: async id => roleMap.get(id) || null, cache: roleMap };
  const memberMap = new Collection();
  function makeMember(id, position = 2, permissions = []) {
    const own = makeRole(`${id.slice(0, -3)}${String(Number(id.slice(-3)) + 200).padStart(3, '0')}`, position);
    const cache = new Collection([[everyone.id, everyone], [own.id, own]]);
    const member = { id, guild, user: { id, bot: id === ids.bot }, joinedTimestamp: 1000000, pending: false, permissions: bits(permissions),
      roles: { cache, get highest() { return [...cache.values()].sort((a, b) => b.position - a.position)[0]; },
        async add(role) { cache.set(role, roleMap.get(role)); }, async remove(role) { cache.delete(role); } } };
    memberMap.set(id, member); return member;
  }
  const bot = makeMember(ids.bot, 100, [P.Administrator]);
  const actor = makeMember(ids.actor, 50, [P.Administrator]);
  const user = makeMember(ids.user, 2);
  guild.members = { me: bot, fetchMe: async () => bot, fetch: async input => { const id = typeof input === 'object' ? input.user : input; if (!memberMap.has(id)) throw Object.assign(new Error('gone'), { code: 10007 }); return memberMap.get(id); } };
  const channelMap = new Collection();
  const sends = [];
  function makeChannel(id, type = ChannelType.GuildText, privateOnly = false) {
    const value = { id, guild, guildId: guild.id, type, nsfw: false, privateOnly, denyUser: false,
      permissionOverwrites: { cache: new Collection() },
      permissionsFor(subject) {
        if (subject.id === everyone.id) return bits(privateOnly || this.privateOnly ? [] : publicBits);
        if (roleMap.has(subject.id)) {
          const overwrite = this.permissionOverwrites.cache.get(subject.id);
          const base = bits(privateOnly || this.privateOnly ? [] : publicBits).bitfield | subject.permissions.bitfield;
          return bits((base | (overwrite?.allow.bitfield || 0n)) & ~(overwrite?.deny.bitfield || 0n));
        }
        if (subject.id === ids.user && this.denyUser) return bits([]);
        return subject.id === ids.user ? bits(publicBits) : bits([P.Administrator]);
      },
      messages: { deleted: [], async delete(id) { this.deleted.push(id); } },
      async send(payload) { const sent = { id: String(200000000000000000n + BigInt(sends.length)), channelId: id, payload, reactions: [], async react(emoji) { this.reactions.push(emoji); }, async delete() {} }; sends.push(sent); return sent; } };
    channelMap.set(id, value); return value;
  }
  const channel = makeChannel(ids.channel), staffChannel = makeChannel(ids.staff, ChannelType.GuildText, true), voice = makeChannel(ids.voice, ChannelType.GuildVoice);
  guild.channels = { fetch: async id => id ? channelMap.get(id) || null : channelMap };
  guild.emojis = { cache: new Collection() };
  guild.voiceStates = { cache: new Collection() };
  let inviteRows = [{ code: 'abc', uses: 0, inviter: { id: ids.actor } }];
  guild.invites = { fetch: async () => new Collection(inviteRows.map(row => [row.code, { ...row }])) };
  function setInvites(rows) { inviteRows = rows; }
  const client = { guilds: { fetch: async id => { assert.equal(id, guild.id); return guild; } } };
  for (const id of [ids.first, ids.second, ids.required, ids.excluded, ids.base]) makeRole(id, 3);
  function interaction(subcommand, values = {}, group = null, member = actor) {
    return { guild, user: member.user, member, deferred: false, replied: false, outputs: [], options: {
      getSubcommand: () => subcommand, getSubcommandGroup: () => group,
      getString: key => values[key] ?? null, getInteger: key => values[key] ?? null, getBoolean: key => values[key] ?? null,
      getRole: key => typeof values[key] === 'string' ? roleMap.get(values[key]) : values[key],
      getChannel: key => typeof values[key] === 'string' ? channelMap.get(values[key]) : values[key],
      getUser: key => typeof values[key] === 'string' ? memberMap.get(values[key]).user : values[key],
    }, async deferReply() { this.deferred = true; }, async editReply(payload) { this.outputs.push(payload); }, async reply(payload) { this.replied = true; this.outputs.push(payload); } };
  }
  function addMenu(name = 'colors', mode = 'many', transport = 'buttons', options = [{ role: ids.first }, { role: ids.second }]) {
    db.prepare('INSERT INTO sm_menus VALUES(?,?,?,?,?,?,?)').run(guild.id, name, channel.id, name, mode, transport, '200000000000000099');
    for (const opt of options) db.prepare('INSERT INTO sm_options VALUES(?,?,?,?,?,?,?,?)').run(guild.id, name, opt.role, opt.role, opt.emoji || null, JSON.stringify(opt.required || []), JSON.stringify(opt.excluded || []), opt.joinable ?? 1);
  }
  return { db, ctx, guild, bot, actor, user, roleMap, memberMap, channelMap, channel, staffChannel, voice, sends, makeMember, makeRole, makeChannel, interaction, addMenu, client, setInvites };
}

test('commands serialize and schema initialization is repeatable', t => {
  setup(t);
  assert.deepEqual(feature.commands.map(command => command.data.toJSON().name), ['rolemenu', 'rank', 'servermanage']);
});
test('configuration fetches current staff permissions and enforces guild scope', async t => {
  const s = setup(t);
  const interaction = s.interaction('create', { name: 'test', channel: ids.channel, mode: 'many', transport: 'buttons' });
  s.actor.permissions = bits([]);
  await assert.rejects(roles.configure(interaction, s.ctx), /Manage Server/);
  s.ctx.config.server.id = 'other';
  await assert.rejects(roles.configure(interaction, s.ctx), /configured server/);
});
test('role menus configure, publish, invalidate edits and list their state', async t => {
  const s = setup(t);
  await roles.configure(s.interaction('create', { name: 'test', channel: ids.channel, mode: 'single', transport: 'buttons' }), s.ctx);
  await roles.configure(s.interaction('option', { name: 'test', role: ids.first, label: 'First', joinable: true }), s.ctx);
  await roles.configure(s.interaction('publish', { name: 'test' }), s.ctx);
  assert.equal(s.sends[0].payload.components[0].components.length, 2);
  assert.deepEqual(s.sends[0].payload.allowedMentions, { parse: [] });
  assert.match(await roles.configure(s.interaction('list'), s.ctx), /published/);
  await roles.configure(s.interaction('option', { name: 'test', role: ids.first, label: 'Updated' }), s.ctx);
  assert.equal(s.db.prepare('SELECT message FROM sm_menus').get().message, null);
  await assert.rejects(roles.change(s.guild, s.ctx, 'test', ids.user, ids.first, 'add'), /not published/);
});
test('single selection preserves unrelated roles and serializes rapid changes', async t => {
  const s = setup(t); s.addMenu('colors', 'single');
  s.user.roles.cache.set(ids.base, s.roleMap.get(ids.base));
  await Promise.all([roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), roles.change(s.guild, s.ctx, 'colors', ids.user, ids.second, 'add')]);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  assert.equal(s.user.roles.cache.has(ids.second), true);
  assert.equal(s.user.roles.cache.has(ids.base), true);
});
test('pick-many permits independent selections, prerequisites and exclusions are enforced', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'buttons', [{ role: ids.first, required: [ids.required], excluded: [ids.excluded] }, { role: ids.second }]);
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /prerequisite/);
  s.user.roles.cache.set(ids.required, s.roleMap.get(ids.required));
  s.user.roles.cache.set(ids.excluded, s.roleMap.get(ids.excluded));
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /exclusion/);
  s.user.roles.cache.delete(ids.excluded);
  await roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add');
  await roles.change(s.guild, s.ctx, 'colors', ids.user, ids.second, 'add');
  assert.ok(s.user.roles.cache.has(ids.first) && s.user.roles.cache.has(ids.second));
});
test('removing prerequisites of another configured role is blocked', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'buttons', [{ role: ids.first }, { role: ids.second, required: [ids.first] }]);
  s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first)); s.user.roles.cache.set(ids.second, s.roleMap.get(ids.second));
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'remove'), /prerequisite/);
});
test('role safety rechecks privileged, reserved, managed and hierarchy boundaries', async t => {
  const s = setup(t); s.addMenu();
  const target = s.roleMap.get(ids.first);
  target.permissions = bits([P.ManageMessages]);
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /Privileged/);
  target.permissions = bits([]); target.managed = true;
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /cannot manage/);
  target.managed = false; target.position = 101;
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /cannot manage/);
  target.position = 3; s.ctx.config.role.support = ids.first;
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /reserved/);
  s.ctx.config.role.support = null;
  target.position = 51;
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first, s.actor), /below your highest/);
});
test('channel overwrites cannot give moderation or private-channel access through self roles', async t => {
  const s = setup(t);
  s.channel.permissionOverwrites.cache.set(ids.first, { allow: bits([P.ManageMessages]), deny: bits([]) });
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /privileged channel/);
  s.channel.permissionOverwrites.cache.clear();
  s.staffChannel.permissionOverwrites.cache.set(ids.first, { allow: bits([P.ViewChannel]), deny: bits([]) });
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /restricted channels/);
});
test('guild-level permissions cannot unlock otherwise restricted channels', async t => {
  const s = setup(t);
  s.roleMap.get(ids.first).permissions = bits([P.ViewChannel]);
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /restricted channels/);
});
test('self-role overwrites cannot override another role access restriction', async t => {
  const s = setup(t);
  s.channel.permissionOverwrites.cache.set(ids.first, { allow: bits([P.ViewChannel]), deny: bits([]) });
  s.channel.permissionOverwrites.cache.set(ids.excluded, { allow: bits([]), deny: bits([P.ViewChannel]) });
  await assert.rejects(C.safeRole(s.guild, s.ctx, ids.first), /restricted channel access/);
});
test('administrators can remove an orphaned menu without access to its deleted channel', async t => {
  const s = setup(t); s.addMenu(); s.channelMap.delete(ids.channel);
  assert.match(await roles.configure(s.interaction('remove', { name: 'colors' }), s.ctx), /Menu removed/);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_options').get().n, 0);
});
test('stale controls, inaccessible channels, screening and high members are rejected', async t => {
  const s = setup(t); s.addMenu();
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add', { message: 'old', channel: ids.channel, transport: 'buttons' }), /replaced/);
  s.channel.denyUser = true;
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /access/);
  s.channel.denyUser = false; s.user.pending = true;
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /screening/);
  s.user.pending = false; s.makeRole(ids.base, 101); s.user.roles.cache.set(ids.base, s.roleMap.get(ids.base));
  await assert.rejects(roles.change(s.guild, s.ctx, 'colors', ids.user, ids.first, 'add'), /cannot manage that member/);
});
test('button controls are bound to their published message and reply ephemerally', async t => {
  const s = setup(t); s.addMenu();
  const interaction = s.interaction('', {}, null, s.user);
  interaction.customId = `sm:role:colors:${ids.first}`;
  interaction.message = { id: '200000000000000099', channelId: ids.channel };
  assert.equal(await feature.component(interaction, s.ctx), true);
  assert.ok(s.user.roles.cache.has(ids.first));
  assert.ok(interaction.deferred);
  assert.equal(await feature.component({ customId: 'other' }, s.ctx), false);
});
test('reaction add/remove and joinable ranks share menu policy', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'reactions', [{ role: ids.first, emoji: '🌟' }]);
  const reaction = { message: { guild: s.guild, id: '200000000000000099', channelId: ids.channel }, emoji: { name: '🌟' } };
  await feature.reaction(reaction, s.user.user, s.ctx);
  assert.ok(s.user.roles.cache.has(ids.first));
  await feature.reactionRemove(reaction, s.user.user, s.ctx);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  await roles.rank(s.interaction('join', { role: ids.first }, null, s.user), s.ctx);
  assert.ok(s.user.roles.cache.has(ids.first));
  s.db.prepare('UPDATE sm_options SET joinable=0').run();
  await assert.rejects(roles.rank(s.interaction('join', { role: ids.first }, null, s.user), s.ctx), /not a joinable/);
});

function menuButton(s, role = ids.first, clear = false, message) {
  const interaction = s.interaction('', {}, null, s.user);
  interaction.customId = clear ? 'sm:clear:colors' : `sm:role:colors:${role}`;
  interaction.message = { id: message || s.db.prepare('SELECT message FROM sm_menus WHERE name=?').get('colors').message, channelId: ids.channel };
  return interaction;
}
function menuReaction(s, emoji = '🌟', message) {
  return { message: { guild: s.guild, id: message || s.db.prepare('SELECT message FROM sm_menus WHERE name=?').get('colors').message, channelId: ids.channel }, emoji: { name: emoji } };
}
test('menu modes and pick-many limits serialize on the existing create and publish routes', async t => {
  const s = setup(t); const definition = feature.commands[0].data.toJSON();
  const create = definition.options.find(option => option.name === 'create');
  assert.deepEqual(create.options.find(option => option.name === 'mode').choices.map(choice => choice.value), ['single', 'many', 'sticky', 'remove-only']);
  assert.ok(definition.options.find(option => option.name === 'publish').options.some(option => option.name === 'max-selections'));
  await roles.configure(s.interaction('create', { name: 'colors', channel: ids.channel, mode: 'many', transport: 'buttons', 'max-selections': 1 }), s.ctx);
  assert.equal(s.db.prepare('SELECT max_selections FROM sm_menu_limits').get().max_selections, 1);
  feature.init(s.db);
  assert.equal(s.db.prepare('SELECT max_selections FROM sm_menu_limits').get().max_selections, 1);
  for (const value of [0, 21, 1.5]) await assert.rejects(roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': value }), s.ctx), /maximum/);
  await assert.rejects(roles.configure(s.interaction('create', { name: 'sticky', channel: ids.channel, mode: 'sticky', transport: 'buttons', 'max-selections': 1 }), s.ctx), /pick-many/);
});
test('existing menu rows and default pick-many behavior survive adding the limits table', async t => {
  const s = setup(t); s.addMenu();
  const previous = { ...s.db.prepare('SELECT * FROM sm_menus').get() };
  s.db.exec('DROP TABLE sm_menu_limits'); feature.init(s.db);
  assert.deepEqual({ ...s.db.prepare('SELECT * FROM sm_menus').get() }, previous);
  await feature.component(menuButton(s, ids.first), s.ctx);
  await feature.component(menuButton(s, ids.second), s.ctx);
  assert.ok(s.user.roles.cache.has(ids.first) && s.user.roles.cache.has(ids.second));
  assert.match(await roles.configure(s.interaction('list'), s.ctx), /max 20/);
});
test('sticky buttons only grant, omit clear and cannot be bypassed through rank leave or crafted clear', async t => {
  const s = setup(t); s.addMenu('colors', 'sticky');
  s.user.roles.cache.set(ids.base, s.roleMap.get(ids.base));
  await roles.configure(s.interaction('publish', { name: 'colors' }), s.ctx);
  assert.equal(s.sends.at(-1).payload.components.flatMap(row => row.toJSON().components).some(button => button.custom_id.startsWith('sm:clear:')), false);
  await Promise.all([feature.component(menuButton(s), s.ctx), feature.component(menuButton(s), s.ctx)]);
  assert.ok(s.user.roles.cache.has(ids.first));
  const clear = menuButton(s, null, true); await feature.component(clear, s.ctx);
  assert.match(clear.outputs.at(-1).content, /only grants/);
  assert.ok(s.user.roles.cache.has(ids.first));
  await assert.rejects(roles.rank(s.interaction('leave', { role: ids.first }, null, s.user), s.ctx), /only grants/);
  await roles.rank(s.interaction('join', { role: ids.second }, null, s.user), s.ctx);
  assert.ok(s.user.roles.cache.has(ids.second) && s.user.roles.cache.has(ids.base));
});
test('remove-only buttons and ranks relinquish roles without ever granting an unheld option', async t => {
  const s = setup(t); s.addMenu('colors', 'remove-only');
  s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first)); s.user.roles.cache.set(ids.base, s.roleMap.get(ids.base));
  await feature.component(menuButton(s), s.ctx); assert.equal(s.user.roles.cache.has(ids.first), false);
  await feature.component(menuButton(s), s.ctx); assert.equal(s.user.roles.cache.has(ids.first), false);
  await assert.rejects(roles.rank(s.interaction('join', { role: ids.second }, null, s.user), s.ctx), /only removes/);
  s.user.roles.cache.set(ids.second, s.roleMap.get(ids.second));
  await roles.rank(s.interaction('leave', { role: ids.second }, null, s.user), s.ctx);
  assert.equal(s.user.roles.cache.has(ids.second), false);
  s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first)); s.user.roles.cache.set(ids.second, s.roleMap.get(ids.second));
  await feature.component(menuButton(s, null, true), s.ctx);
  assert.ok(!s.user.roles.cache.has(ids.first) && !s.user.roles.cache.has(ids.second) && s.user.roles.cache.has(ids.base));
});
test('sticky and remove-only reaction add/remove events retain their one-way behavior', async t => {
  for (const mode of ['sticky', 'remove-only']) {
    const s = setup(t); s.addMenu('colors', mode, 'reactions', [{ role: ids.first, emoji: '🌟' }]);
    if (mode === 'remove-only') s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first));
    const reaction = menuReaction(s);
    await feature.reaction(reaction, s.user.user, s.ctx);
    assert.equal(s.user.roles.cache.has(ids.first), mode === 'sticky');
    await feature.reactionRemove(reaction, s.user.user, s.ctx);
    assert.equal(s.user.roles.cache.has(ids.first), mode === 'sticky');
    await feature.reaction(reaction, s.user.user, s.ctx);
    assert.equal(s.user.roles.cache.has(ids.first), mode === 'sticky');
    if (mode === 'remove-only') {
      s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first));
      await feature.reactionRemove(reaction, s.user.user, s.ctx);
      assert.ok(s.user.roles.cache.has(ids.first));
    }
  }
});
test('pick-many cap serializes actual button selections and is shared with ranks and clear', async t => {
  const s = setup(t); s.addMenu();
  await roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 1 }), s.ctx);
  assert.match(s.sends.at(-1).payload.embeds[0].description, /up to 1/);
  const first = menuButton(s), second = menuButton(s, ids.second);
  await Promise.all([feature.component(first, s.ctx), feature.component(second, s.ctx)]);
  assert.equal([ids.first, ids.second].filter(id => s.user.roles.cache.has(id)).length, 1);
  assert.ok([first, second].some(interaction => /at most 1/.test(interaction.outputs.at(-1).content)));
  await feature.component(menuButton(s, null, true), s.ctx);
  await roles.rank(s.interaction('join', { role: ids.second }, null, s.user), s.ctx);
  await assert.rejects(roles.rank(s.interaction('join', { role: ids.first }, null, s.user), s.ctx), /at most 1/);
});
test('pick-many cap rejects reaction over-selection and permits selecting again after relinquishing', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'reactions', [{ role: ids.first, emoji: '🌟' }, { role: ids.second, emoji: '🌙' }]);
  await roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 1 }), s.ctx);
  await Promise.all([feature.reaction(menuReaction(s), s.user.user, s.ctx), feature.reaction(menuReaction(s, '🌙'), s.user.user, s.ctx)]);
  assert.ok(s.user.roles.cache.has(ids.first) && !s.user.roles.cache.has(ids.second));
  await feature.reactionRemove(menuReaction(s), s.user.user, s.ctx);
  await feature.reaction(menuReaction(s, '🌙'), s.user.user, s.ctx);
  assert.ok(!s.user.roles.cache.has(ids.first) && s.user.roles.cache.has(ids.second));
});
test('replaced reaction menus and reactions already in flight cannot apply a new cap policy', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'reactions', [{ role: ids.first, emoji: '🌟' }]);
  const stale = menuReaction(s); const original = s.guild.members.fetch; let replaced = false;
  s.guild.members.fetch = async value => {
    const member = await original(value);
    if (member.id === ids.user && !replaced) {
      replaced = true;
      await roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 1 }), s.ctx);
    }
    return member;
  };
  assert.equal(await feature.reaction(stale, s.user.user, s.ctx), true);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  assert.equal(await feature.reaction(stale, s.user.user, s.ctx), false);
  await feature.reaction(menuReaction(s), s.user.user, s.ctx);
  assert.ok(s.user.roles.cache.has(ids.first));
});
test('cap publication rejects stale and in-flight controls and unauthorized cap edits', async t => {
  const s = setup(t); s.addMenu(); const stale = menuButton(s);
  const original = s.guild.members.fetch; let replaced = false;
  s.guild.members.fetch = async value => {
    const member = await original(value);
    if (member.id === ids.user && !replaced) {
      replaced = true;
      await roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 1 }), s.ctx);
    }
    return member;
  };
  await feature.component(stale, s.ctx);
  assert.match(stale.outputs.at(-1).content, /changed/);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  const reactionStale = menuButton(s, ids.first, false, '200000000000000099');
  await feature.component(reactionStale, s.ctx); assert.match(reactionStale.outputs.at(-1).content, /replaced/);
  s.actor.permissions = bits([]);
  await assert.rejects(roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 2 }), s.ctx), /Manage Server/);
  assert.equal(s.db.prepare('SELECT max_selections FROM sm_menu_limits').get().max_selections, 1);
});
test('lowering a cap retains existing roles, while new modes preserve role safety and prerequisites', async t => {
  const s = setup(t); s.addMenu('colors', 'many', 'buttons', [{ role: ids.first }, { role: ids.second }, { role: ids.required }]);
  s.user.roles.cache.set(ids.first, s.roleMap.get(ids.first)); s.user.roles.cache.set(ids.second, s.roleMap.get(ids.second));
  await roles.configure(s.interaction('publish', { name: 'colors', 'max-selections': 1 }), s.ctx);
  assert.ok(s.user.roles.cache.has(ids.first) && s.user.roles.cache.has(ids.second));
  const rejected = menuButton(s, ids.required); await feature.component(rejected, s.ctx); assert.match(rejected.outputs.at(-1).content, /at most/);
  await feature.component(menuButton(s), s.ctx); assert.equal(s.user.roles.cache.has(ids.first), false);

  const sticky = setup(t); sticky.addMenu('colors', 'sticky'); sticky.roleMap.get(ids.first).permissions = bits([P.ManageMessages]);
  const unsafe = menuButton(sticky); await feature.component(unsafe, sticky.ctx);
  assert.match(unsafe.outputs.at(-1).content, /Privileged/); assert.equal(sticky.user.roles.cache.has(ids.first), false);
  const drop = setup(t); drop.addMenu('colors', 'remove-only', 'buttons', [{ role: ids.first }, { role: ids.second, required: [ids.first] }]);
  drop.user.roles.cache.set(ids.first, drop.roleMap.get(ids.first)); drop.user.roles.cache.set(ids.second, drop.roleMap.get(ids.second));
  const required = menuButton(drop); await feature.component(required, drop.ctx);
  assert.match(required.outputs.at(-1).content, /prerequisite/); assert.ok(drop.user.roles.cache.has(ids.first));
});
test('delayed autoroles use durable jobs and respect due time', async t => {
  const s = setup(t);
  await roles.autorole(s.interaction('set', { role: ids.first, seconds: 60 }), s.ctx);
  roles.memberAdd(s.user, s.ctx, 1000000);
  assert.equal(s.db.prepare('SELECT due FROM sm_rolejobs').get().due, 1060000);
  await roles.tick(s.client, { ...s.ctx }, 1059999);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  await roles.tick(s.client, { ...s.ctx }, 1060000);
  assert.ok(s.user.roles.cache.has(ids.first));
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_rolejobs').get().n, 0);
});
test('autoroles defer screening and cancel on leave, configuration changes or rejoin', async t => {
  const s = setup(t);
  await roles.autorole(s.interaction('set', { role: ids.first, seconds: 1 }), s.ctx);
  roles.memberAdd(s.user, s.ctx, 1000000); s.user.pending = true;
  await roles.tick(s.client, s.ctx, 1001000);
  assert.equal(s.db.prepare('SELECT attempts FROM sm_rolejobs').get().attempts, 1);
  roles.memberRemove(s.user, s.ctx);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_rolejobs').get().n, 0);
  s.user.pending = false; roles.memberAdd(s.user, s.ctx, 1000000); s.user.joinedTimestamp = 2000000;
  await roles.tick(s.client, s.ctx, 2001000);
  assert.equal(s.user.roles.cache.has(ids.first), false);
  roles.memberAdd(s.user, s.ctx, 2001000);
  await roles.autorole(s.interaction('remove', { role: ids.first }), s.ctx);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_rolejobs').get().n, 0);
});
test('autoroles never grant a role that became privileged after scheduling', async t => {
  const s = setup(t);
  await roles.autorole(s.interaction('set', { role: ids.first, seconds: 1 }), s.ctx);
  roles.memberAdd(s.user, s.ctx, 1000000);
  s.roleMap.get(ids.first).permissions = bits([P.Administrator]);
  await roles.tick(s.client, s.ctx, 1001000);
  assert.equal(s.user.roles.cache.has(ids.first), false);
});
test('autoroles recheck join identity after asynchronous role safety requests', async t => {
  const s = setup(t);
  await roles.autorole(s.interaction('set', { role: ids.first, seconds: 1 }), s.ctx);
  roles.memberAdd(s.user, s.ctx, 1000000);
  const fetch = s.guild.channels.fetch;
  s.guild.channels.fetch = async (...args) => { s.user.joinedTimestamp++; return fetch(...args); };
  await roles.tick(s.client, s.ctx, 1001000);
  assert.equal(s.user.roles.cache.has(ids.first), false);
});
test('feeds require a private destination and recheck it before delivery', async t => {
  const s = setup(t);
  await assert.rejects(feeds.configure(s.interaction('set', { channel: ids.channel }), s.ctx), /private staff/);
  await feeds.configure(s.interaction('set', { channel: ids.staff }), s.ctx);
  feeds.memberRemove(s.user, s.ctx);
  s.staffChannel.privateOnly = false;
  // Replace closure flag too: real Discord permissions are fetched each delivery.
  s.staffChannel.permissionsFor = subject => bits(subject.id === s.guild.id ? publicBits : [P.Administrator]);
  await feeds.tick(s.client, s.ctx, Date.now() + 1);
  assert.equal(s.sends.length, 0);
  assert.equal(s.db.prepare('SELECT attempts FROM sm_feed_queue').get().attempts, 1);
});
test('event feed delivers metadata only, suppresses mentions and excludes private message events', async t => {
  const s = setup(t);
  await feeds.configure(s.interaction('set', { channel: ids.staff }), s.ctx);
  feeds.auditLogEntryCreate({ id: '300000000000000001', action: 25, executorId: ids.actor, targetId: ids.user, reason: 'SECRET', changes: [{ new: 'SECRET' }] }, s.guild, s.ctx);
  await feeds.messageDelete({ guild: s.guild, id: '400000000000000001', channelId: ids.staff, content: 'SECRET' }, s.ctx);
  await feeds.tick(s.client, s.ctx, Date.now() + 1);
  assert.equal(s.sends.length, 1);
  assert.doesNotMatch(s.sends[0].payload.content, /SECRET/);
  assert.deepEqual(s.sends[0].payload.allowedMentions, { parse: [] });
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_feed_queue').get().n, 0);
});
test('invite attribution uses one observed increment and does not reprocess duplicate joins', async t => {
  const s = setup(t); await invites.ready(s.guild, s.ctx, 100);
  s.setInvites([{ code: 'abc', uses: 1, inviter: { id: ids.actor } }]);
  const result = await invites.memberAdd(s.user, s.ctx, 200);
  assert.equal(result.status, 'attributed'); assert.equal(result.inviter, ids.actor);
  s.setInvites([{ code: 'abc', uses: 2, inviter: { id: ids.actor } }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 300)).status, 'attributed');
  assert.equal(s.db.prepare('SELECT uses FROM sm_invites').get().uses, 1);
});
test('invite bulk increments, deleted invites and new unobserved invites remain ambiguous', async t => {
  const s = setup(t); await invites.ready(s.guild, s.ctx, 100);
  s.setInvites([{ code: 'abc', uses: 2, inviter: { id: ids.actor } }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 200)).status, 'ambiguous');
  s.user.joinedTimestamp++; s.setInvites([]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 300)).reason, 'deleted_or_expired_invite');
  s.user.joinedTimestamp++; s.setInvites([{ code: 'new', uses: 1 }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 400)).status, 'ambiguous');
});
test('simultaneous joins and lagging counters do not produce confident attribution', async t => {
  const s = setup(t); await invites.ready(s.guild, s.ctx, 100);
  const another = s.makeMember('100000000000000050');
  s.setInvites([{ code: 'abc', uses: 1, inviter: { id: ids.actor } }]);
  const results = await Promise.all([invites.memberAdd(s.user, s.ctx, 200), invites.memberAdd(another, s.ctx, 200)]);
  assert.equal(results[0].reason, 'concurrent_joins');
  assert.equal(results[1].status, 'unknown');
  s.user.joinedTimestamp++; s.setInvites([{ code: 'abc', uses: 2 }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 300)).reason, 'baseline_unavailable');
});
test('gateway suspension invalidates in-flight invite snapshots and voice baselines', async t => {
  const s = setup(t); await feature.ready(s.client, s.ctx, 100);
  let complete, started;
  const waiting = new Promise(resolve => { started = resolve; });
  s.guild.invites.fetch = () => { started(); return new Promise(resolve => { complete = resolve; }); };
  const result = invites.memberAdd(s.user, s.ctx, 200);
  await waiting;
  feature.suspend(s.ctx);
  complete(new Collection([['abc', { code: 'abc', uses: 1 }]]));
  assert.equal((await result).status, 'unknown');
  assert.equal(s.db.prepare('SELECT healthy FROM sm_invite_state').get().healthy, 0);
  const state = { id: ids.user, guild: s.guild, channelId: ids.voice, member: s.user };
  await activity.voiceStateUpdate({}, state, s.ctx, 300);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_voice_sessions').get().n, 0);
});
test('invite startup and access failures rebaseline instead of claiming attribution', async t => {
  const s = setup(t);
  s.setInvites([{ code: 'abc', uses: 10 }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 100)).reason, 'baseline_unavailable');
  const fetch = s.guild.invites.fetch; s.guild.invites.fetch = async () => { throw new Error('unavailable'); };
  s.user.joinedTimestamp++;
  assert.equal((await invites.memberAdd(s.user, s.ctx, 200)).reason, 'snapshot_unavailable');
  s.guild.invites.fetch = fetch; s.user.joinedTimestamp++;
  assert.equal((await invites.memberAdd(s.user, s.ctx, 300)).reason, 'baseline_unavailable');
  // A new connection represents a process restart, even with persisted snapshots.
  const restarted = { ...s.ctx, db: new DatabaseSync(':memory:') }; t.after(() => restarted.db.close()); feature.init(restarted.db);
  s.db.prepare('SELECT * FROM sm_invites').all().forEach(row => restarted.db.prepare('INSERT INTO sm_invites VALUES(?,?,?,?)').run(row.guild, row.code, row.uses, row.inviter));
  restarted.db.prepare('INSERT INTO sm_invite_state VALUES(?,1,1)').run(ids.guild);
  assert.equal((await invites.memberAdd(s.user, restarted, 400)).status, 'unknown');
});
test('vanity increments have no invented inviter and inviteCreate observes fresh codes', async t => {
  const s = setup(t); let uses = 2;
  s.guild.vanityURLCode = 'server'; s.guild.fetchVanityData = async () => ({ uses });
  await invites.ready(s.guild, s.ctx, 100); uses++;
  assert.equal((await invites.memberAdd(s.user, s.ctx, 200)).status, 'vanity');
  await invites.inviteCreate({ guild: s.guild, code: 'new', uses: 0, inviter: { id: ids.actor } }, s.ctx);
  s.user.joinedTimestamp++; s.setInvites([{ code: 'abc', uses: 0 }, { code: 'new', uses: 1, inviter: { id: ids.actor } }]);
  assert.equal((await invites.memberAdd(s.user, s.ctx, 300)).status, 'attributed');
});
test('activity is public-only, deduplicated and scoped, with no stored message bodies', async t => {
  const s = setup(t);
  const message = { guild: s.guild, author: s.user.user, channelId: ids.channel, id: '500000000000000001', content: 'SECRET' };
  const now = Date.parse('2026-12-06T12:00:00Z');
  await activity.message(message, s.ctx, now); await activity.message(message, s.ctx, now);
  await activity.message({ ...message, channelId: ids.staff, id: 'private' }, s.ctx, now);
  await activity.message({ ...message, author: s.bot.user, id: 'bot' }, s.ctx, now);
  await activity.message({ ...message, webhookId: 'webhook', id: 'webhook' }, s.ctx, now);
  s.channel.type = ChannelType.PublicThread;
  await activity.message({ ...message, id: 'thread' }, s.ctx, now);
  assert.equal(s.db.prepare('SELECT value FROM sm_totals WHERE metric=?').get('messages').value, 1);
  assert.deepEqual(activity.series(s.ctx, ids.guild, 'messages', 7, now).map(row => ({ ...row })), [{ day: '2026-12-06', value: 1 }]);
});
test('voice accounting splits UTC days and discards downtime after a fresh ready baseline', async t => {
  const s = setup(t);
  const start = Date.parse('2026-12-05T23:59:00Z');
  const state = { id: ids.user, guild: s.guild, channelId: ids.voice, member: s.user };
  s.guild.voiceStates.cache.set(ids.user, state);
  await activity.ready(s.guild, s.ctx, start);
  await activity.tick(s.client, s.ctx, start + 120000);
  assert.deepEqual(activity.series(s.ctx, ids.guild, 'voice_minutes', 2, start + 120000).map(row => row.value), [1, 1]);
  await activity.ready(s.guild, s.ctx, start + 3600000);
  await activity.tick(s.client, s.ctx, start + 3660000);
  assert.equal(s.db.prepare('SELECT value FROM sm_totals WHERE metric=?').get('voice_minutes').value, 3);
});
test('voice transition to private channels and channel privacy changes stop accounting', async t => {
  const s = setup(t); const now = Date.parse('2026-12-06T00:00:00Z');
  const state = { id: ids.user, guild: s.guild, channelId: ids.voice, member: s.user };
  s.guild.voiceStates.cache.set(ids.user, state); await activity.ready(s.guild, s.ctx, now);
  s.voice.permissionOverwrites.cache.set('private', { allow: bits([]), deny: bits([P.Connect]) });
  await activity.voiceStateUpdate(state, { ...state, channelId: null }, s.ctx, now + 60000);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_totals').get().n, 0);
});
test('milestones announce once, recheck public permissions and retain server totals past series retention', async t => {
  const s = setup(t); const now = Date.parse('2026-12-06T00:00:00Z');
  await activity.configure(s.interaction('set', { metric: 'messages', threshold: 2, channel: ids.channel }), s.ctx);
  activity.record(s.ctx, ids.guild, 'messages', 2, now - 100 * 86400000);
  await activity.tick(s.client, s.ctx, now);
  await activity.tick(s.client, s.ctx, now + 60000);
  assert.equal(s.sends.length, 1);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_series').get().n, 0);
  assert.equal(s.db.prepare('SELECT value FROM sm_totals').get().value, 2);
  await activity.configure(s.interaction('set', { metric: 'messages', threshold: 3, channel: ids.channel }), s.ctx);
  activity.record(s.ctx, ids.guild, 'messages', 1, now);
  s.channel.nsfw = true;
  await activity.tick(s.client, s.ctx, now + 120000);
  assert.equal(s.sends.length, 1);
});
test('foreign guild events never enter durable state', async t => {
  const s = setup(t); const foreign = { ...s.guild, id: 'other' }; const member = { ...s.user, guild: foreign };
  await feature.memberAdd(member, s.ctx); feature.memberRemove(member, s.ctx);
  await feature.message({ guild: foreign, author: s.user.user }, s.ctx);
  feeds.auditLogEntryCreate({ id: '300000000000000001', action: 1 }, foreign, s.ctx);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_totals').get().n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM sm_invite_results').get().n, 0);
});

test('role menu setup gives publication steps, usable buttons and specific private results', async t => {
  const s = setup(t);
  assert.match(await roles.configure(s.interaction('list'), s.ctx), /\/rolemenu create/);
  const create = await roles.configure(s.interaction('create', {
    name: 'colors', title: 'Pick a color', channel: ids.channel, mode: 'single', transport: 'buttons',
  }), s.ctx);
  assert.match(create, /draft.*<#\d+>.*One role.*\n.*\/rolemenu option.*\/rolemenu publish/);
  for (const [role, emoji] of [[ids.first, '🌟'], [ids.second, '🌙']]) {
    const option = await roles.configure(s.interaction('option', {
      name: 'colors', role, label: 'Blue\n`@everyone`', emoji, joinable: true,
    }), s.ctx);
    assert.match(option, /Saved <@&\d+>.*\/rolemenu publish/);
  }
  assert.match(await roles.configure(s.interaction('list'), s.ctx), /draft\nOne role · buttons · 2 options/);
  const published = await roles.configure(s.interaction('publish', { name: 'colors' }), s.ctx);
  assert.ok(published.includes(`https://discord.com/channels/${ids.guild}/${ids.channel}/${s.sends[0].id}`));
  const { embeds, components, allowedMentions } = s.sends[0].payload;
  assert.deepEqual(allowedMentions, { parse: [] });
  assert.match(embeds[0].description, /replaces your previous role/);
  assert.match(embeds[0].description, /`Blue ’@everyone’`/);
  assert.match(embeds[0].footer.text, /same role/);
  const buttons = components[0].toJSON().components;
  assert.equal(buttons[0].emoji.name, '🌟');
  assert.equal(buttons.at(-1).label, 'Clear menu roles');
  assert.notEqual(buttons[0].style, buttons.at(-1).style);
  const first = menuButton(s), second = menuButton(s, ids.second);
  await feature.component(first, s.ctx);
  await feature.component(second, s.ctx);
  assert.equal(first.outputs[0].content, `Added <@&${ids.first}>.`);
  assert.equal(second.outputs[0].content, `Added <@&${ids.second}>.\nRemoved <@&${ids.first}>.`);
  assert.deepEqual(second.outputs[0].allowedMentions, { parse: [] });
  assert.match(await roles.rank(s.interaction('join', { role: ids.second }, null, s.user), s.ctx), /already have/);
  assert.match(await roles.rank(s.interaction('leave', { role: ids.first }, null, s.user), s.ctx), /don’t have/);
  const clear = menuButton(s, null, true);
  await feature.component(clear, s.ctx);
  await feature.component(clear, s.ctx);
  assert.match(clear.outputs.at(-1).content, /no roles from this menu/);
  await roles.configure(s.interaction('remove-option', { name: 'colors', role: ids.first }), s.ctx);
  assert.match(await roles.configure(s.interaction('remove-option', { name: 'colors', role: ids.second }), s.ctx), /Add another role/);
});

test('maximum role menu sizes, Unicode labels and reaction instructions serialize without clipping', async t => {
  const s = setup(t);
  const choices = Array.from({ length: 20 }, (_, n) => ({ role: String(300000000000000000n + BigInt(n)) }));
  for (const choice of choices) s.makeRole(choice.role);
  s.addMenu('colors', 'many', 'buttons', choices);
  s.db.prepare('UPDATE sm_options SET label=?').run('A'.repeat(79) + '🙂');
  await roles.configure(s.interaction('publish', { name: 'colors' }), s.ctx);
  const message = s.sends[0].payload;
  assert.equal(message.components.length, 5);
  assert.ok(message.embeds[0].description.length < 4096);
  for (const row of message.components) for (const button of row.toJSON().components) {
    assert.ok(button.label.isWellFormed() && button.label.length <= 80);
  }
  for (let i = 1; i < 20; i++) s.addMenu(String(i).padStart(30, 'm'), 'many', 'reactions', []);
  const list = await roles.configure(s.interaction('list'), s.ctx);
  const view = list.embeds[0].description;
  assert.ok(view.length <= 4096);
  assert.equal(view.match(/published/g).length, 20);
  s.db.prepare("UPDATE sm_menus SET transport='reactions',mode='sticky' WHERE name='colors'").run();
  s.db.prepare("DELETE FROM sm_options WHERE role<>?").run(choices[0].role);
  s.db.prepare("UPDATE sm_options SET emoji='🌟'").run();
  await roles.configure(s.interaction('publish', { name: 'colors' }), s.ctx);
  const reaction = s.sends.at(-1);
  assert.match(reaction.payload.embeds[0].description, /Add roles only/);
  assert.match(reaction.payload.embeds[0].footer.text, /React/);
  assert.deepEqual(reaction.reactions, ['🌟']);
});

test('rank pages retain all published choices, respect reader and guild boundaries and refresh after changes', async t => {
  const s = setup(t);
  const command = feature.commands.find(c => c.data.name === 'rank');
  const rank = s.interaction('list', {}, null, s.user);
  await command.execute(rank, s.ctx);
  assert.match(rank.outputs[0].content, /Ask staff/);
  for (let i = 0; i < 3; i++) {
    s.addMenu('m'.repeat(29) + i, ['many', 'sticky', 'remove-only'][i], 'buttons',
      Array.from({ length: 20 }, (_, j) => ({ role: String(300000000000000000n + BigInt(20 * i + j)) })));
  }
  s.db.prepare('UPDATE sm_options SET label=?').run('a'.repeat(80));
  await command.execute(rank, s.ctx);
  let result = rank.outputs.at(-1);
  assert.match(result.content, /Ranks · 60.*Page 1\/6/);
  const first = result.components[0].toJSON().components;
  assert.equal(first[0].disabled, true);
  const seen = new Set();
  const select = { guild: s.guild, user: s.user.user, message: { flags: { has: flag => flag === 64 } },
    update: p => { result = p; } };
  for (let page = 1; page <= 6; page++) {
    assert.ok(result.content.length <= 2000);
    assert.deepEqual(result.allowedMentions, { parse: [] });
    assert.match(result.content, page <= 2 ? /Join or leave/ : page <= 4 ? /Join only/ : /Leave only/);
    for (const match of result.content.matchAll(/<@&(\d+)>/g)) seen.add(match[1]);
    const next = result.components[0].toJSON().components[1];
    if (page < 6) await feature.component({ ...select, customId: next.custom_id }, s.ctx);
    else assert.equal(next.disabled, true);
  }
  assert.equal(seen.size, 60);
  const impostor = { ...s.interaction('list'), customId: first[1].custom_id };
  await feature.component(impostor, s.ctx);
  assert.match(impostor.outputs[0].content, /own list/);
  assert.equal(impostor.outputs[0].flags, 64);
  assert.equal(await feature.component({ ...select, guild: { id: 'other' }, customId: first[1].custom_id }, s.ctx), false);
  s.db.prepare('UPDATE sm_menus SET message=NULL').run();
  await feature.component({ ...select, customId: first[1].custom_id }, s.ctx);
  assert.match(result.content, /No ranks/);
  assert.deepEqual(result.components, []);
});

test('autoroles report human-readable delays, pending counts and exact cancellation results', async t => {
  const s = setup(t);
  assert.match(await roles.autorole(s.interaction('list'), s.ctx), /\/servermanage autorole set/);
  const saved = await roles.autorole(s.interaction('set', { role: ids.first, seconds: 90061 }), s.ctx);
  assert.match(saved, /<@&\d+> after 1d 1h 1m 1s/);
  roles.memberAdd(s.user, s.ctx, 1000000);
  assert.match(await roles.autorole(s.interaction('list'), s.ctx), /1d 1h 1m 1s after joining · 1 queued/);
  assert.match(await roles.autorole(s.interaction('remove', { role: ids.first }), s.ctx), /Canceled 1 queued assignment\./);
});

test('staff reports explain invite uncertainty and keep codes and raw reasons out of the feed', async t => {
  const s = setup(t), query = s.interaction('invites', { member: ids.user });
  assert.match(await invites.report(query, s.ctx), /30 days/);
  const saved = await feeds.configure(s.interaction('set', { channel: ids.staff, events: 'member, role, member' }), s.ctx);
  assert.match(saved, /<#\d+>.*\nmember · role\n/);
  const states = [
    ['attributed', 'single_increment'], ['unknown', 'baseline_unavailable'], ['ambiguous', 'concurrent_joins'],
    ['vanity', 'vanity_increment'], ['unknown', 'snapshot_unavailable'],
  ];
  for (const [index, [status, reason]] of states.entries()) {
    s.db.prepare('INSERT INTO sm_invite_results VALUES(?,?,?,?,?,?,?,?)')
      .run(ids.guild, ids.user, 1700000000000 + index * 1000, status, 'SECRET-CODE', status === 'attributed' ? ids.actor : null, reason, 1700000000000);
  }
  const summary = await invites.report(query, s.ctx);
  assert.match(summary, /Likely match.*<@\d+>/);
  assert.match(summary, /Ambiguous.*Several members/);
  assert.match(summary, /custom invite/);
  assert.match(summary, /<t:1700000004:f> · <t:1700000004:R>/);
  assert.doesNotMatch(summary, /SECRET|increment|unavailable_/);
  feeds.memberAdd(s.user, s.ctx, { status: 'ambiguous', reason: 'concurrent_joins', code: 'SECRET-CODE' });
  const roles = offset => ({ cache: new Map(Array.from({ length: 150 }, (_, i) => [String(10000000000000000000n + BigInt(i + offset)), true])) });
  feeds.memberUpdate({ roles: roles(0) }, { ...s.user, roles: roles(300) }, s.ctx);
  await feeds.serverEvent('roleUpdate', s.roleMap.get(ids.first), s.ctx);
  await feeds.tick(s.client, s.ctx, Date.now() + 10);
  assert.equal(s.sends.length, 3);
  assert.match(s.sends[0].payload.content, /Several members/);
  assert.match(s.sends[1].payload.content, /Added.*\+120 more\nRemoved.*\+120 more/);
  assert.match(s.sends[2].payload.content, /Role updated/);
  for (const { payload } of s.sends) {
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.ok(payload.content.length <= 2000);
    assert.match(payload.content, /<t:\d+:R> · Event #/);
    assert.doesNotMatch(payload.content, /SECRET|concurrent_joins/);
  }
  feeds.memberRemove(s.user, s.ctx);
  assert.match(await feeds.configure(s.interaction('off'), s.ctx), /Discarded 1 queued event\./);
});

test('activity reports distinguish UTC period totals, lifetime totals, fractional peaks and empty periods', async t => {
  const s = setup(t), now = Date.parse('2026-12-06T12:00:00Z');
  const args = { metric: 'voice_minutes', days: 1 };
  const query = s.interaction('activity', args);
  assert.match(await activity.report(query, s.ctx, now), /Voice minutes · 1 UTC day\*\*.*\n.*\nNo recorded activity.*public voice/);
  activity.record(s.ctx, ids.guild, 'voice_minutes', 10, now - 86400000);
  activity.record(s.ctx, ids.guild, 'voice_minutes', 0.25, now);
  const text = await activity.report(query, s.ctx, now);
  assert.match(text, /0\.25 in this period · 10\.25 recorded overall/);
  assert.match(text, /`2026-12-06` · 0\.25/);
  args.format = 'chart';
  const chart = await activity.report(query, s.ctx, now);
  assert.match(chart.content, /10\.25 recorded overall/);
  assert.match(chart.files[0].description, /Daily peak 0\.25\./);
  assert.equal(chart.files[0].attachment.readUInt32BE(16), 800);
  const milestone = { metric: 'messages', channel: ids.channel, threshold: 1 };
  assert.match(await activity.configure(s.interaction('set', milestone), s.ctx), /1 message\*\* · <#\d+>/);
  activity.record(s.ctx, ids.guild, 'messages', 1, now);
  await activity.tick(s.client, s.ctx, now);
  assert.match(s.sends[0].payload.content, /1 message recorded/);
  assert.deepEqual(s.sends[0].payload.allowedMentions, { parse: [] });
  assert.match(await activity.configure(s.interaction('set', milestone), s.ctx), /Already announced/);
  assert.match(await activity.configure(s.interaction('remove', milestone), s.ctx), /Removed/);
  assert.match(await activity.configure(s.interaction('remove', milestone), s.ctx), /No milestone/);
});

test('menu status links only to channels that still pass current public visibility checks', async t => {
  const s = setup(t);
  s.addMenu();
  const command = s.interaction('list');
  assert.ok((await roles.configure(command, s.ctx)).includes(`<#${ids.channel}>`));
  s.channel.privateOnly = true;
  const restricted = await roles.configure(command, s.ctx);
  assert.match(restricted, /Check channel access/);
  assert.ok(!restricted.includes(ids.channel));
  s.guild.channels.fetch = async () => { throw new Error('unavailable'); };
  assert.match(await roles.configure(command, s.ctx), /Check channel access/);
  s.actor.permissions = bits([]);
  await assert.rejects(roles.configure(command, s.ctx), /Manage Server/);
});
