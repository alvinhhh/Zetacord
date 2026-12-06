'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const administration = require('../src/administration');
const { selfRole } = require('../src/administration/common');

const ids = { guild: '100000000000000001', actor: '100000000000000002', user: '100000000000000003', bot: '100000000000000004',
  channel: '100000000000000005', log: '100000000000000006', role: '100000000000000007', old: '100000000000000008' };
function fixture() {
  const events = [];
  const all = new PermissionsBitField(P.Administrator);
  const guild = { id: ids.guild, ownerId: '100000000000000099', name: 'Test server' };
  const role = (id, position, permissions = 0n) => ({ id, position, guild, managed: false, permissions: new PermissionsBitField(permissions),
    comparePositionTo(other) { return this.position - other.position; } });
  const selected = role(ids.role, 5);
  const previous = role(ids.old, 20);
  const unrelated = role('100000000000000009', 1);
  const memberRole = role('100000000000000010', 2);
  const roles = new Collection([selected, previous, unrelated, memberRole].map(value => [value.id, value]));
  function makeMember(id, position, permissions) {
    const cache = new Collection();
    return { id, user: { id, tag: `User${id}`, username: 'Member' }, permissions, roles: { highest: role(`highest-${id}`, position), cache,
      async add(value) { for (const id of Array.isArray(value) ? value : [value]) { events.push(['add', id]); cache.set(id, roles.get(id)); } },
      async remove(value) { for (const id of Array.isArray(value) ? value : [value]) { events.push(['remove', id]); cache.delete(id); } } },
    async send(payload) { events.push(['dm', payload]); } };
  }
  const actor = makeMember(ids.actor, 50, new PermissionsBitField([P.ManageRoles, P.ManageMessages]));
  const target = makeMember(ids.user, 25, new PermissionsBitField());
  target.roles.cache.set(previous.id, previous); target.roles.cache.set(unrelated.id, unrelated);
  const bot = makeMember(ids.bot, 100, all);
  const members = new Collection([[actor.id, actor], [target.id, target], [bot.id, bot]]);
  guild.roles = { fetch: async id => roles.get(id) };
  guild.members = { me: bot, fetch: async id => members.get(id) };
  const posted = { react: async emoji => events.push(['reaction', emoji]) };
  const makeChannel = id => ({ id, guildId: guild.id, guild, type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Collection() },
    permissionsFor: () => all, messages: { fetch: async () => posted },
    send: async payload => { events.push(['send', payload]); return posted; } });
  const current = makeChannel(ids.channel);
  const log = makeChannel(ids.log);
  const channels = new Collection([[current.id, current], [log.id, log]]);
  guild.channels = { fetch: async id => id ? channels.get(id) : channels };
  guild.fetchOwner = async () => target;
  const options = {};
  const interaction = { guild, guildId: guild.id, user: actor.user, member: actor, channel: current, channelId: current.id,
    options: { getString: key => options[key] ?? null, getUser: key => options[key] ?? null, getRole: key => options[key] ?? null,
      getChannel: key => options[key] ?? null },
    async deferReply(payload) { this.deferred = true; events.push(['defer', payload]); },
    async reply(payload) { this.replied = true; events.push(['reply', payload]); },
    async editReply(payload) { events.push(['reply', payload]); } };
  const context = { client: { user: bot.user }, commands: new Map(), config: { client: { color: '#xxxxxx', owner: '100000000000000098' }, server: { id: guild.id },
    channel: { logs: log.id, movement: log.id, changelog: log.id, notification: current.id, timezone: current.id, verification: current.id },
    role: { notify1: selected.id, member: memberRole.id, support: '100000000000000090', eu: selected.id, na: previous.id, au: unrelated.id } } };
  return { events, guild, roles, role, selected, previous, unrelated, actor, target, bot, current, log, channels, interaction, context, options };
}
async function run(name, f) { return administration.commands.find(command => command.data.name === name).execute(f.interaction, f.context); }

test('administration slash schemas serialize and retain the original command features', () => {
  const names = administration.commands.map(command => command.data.toJSON().name);
  assert.equal(new Set(names).size, 16);
  for (const name of ['admin', 'message', 'description', 'embed', 'image', 'directmessage', 'grant', 'revoke', 'movement',
    'changelog', 'reaction', 'polls', 'update', 'notificationembed', 'regionembed', 'verificationembed']) assert.ok(names.includes(name));
});

test('commands require the configured guild and original permission', async () => {
  const f = fixture(); f.options.text = 'Test'; f.actor.permissions = new PermissionsBitField();
  await assert.rejects(run('message', f), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator); f.context.config.server.id = 'elsewhere';
  await assert.rejects(run('message', f), /configured server/);
  assert.deepEqual(f.events, []);
});

test('publishing checks the selected channel and responds privately without mentions', async () => {
  const f = fixture(); f.options.text = '@everyone hello'; f.options.channel = f.log;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField();
  await assert.rejects(run('message', f), /cannot post/);
  f.log.permissionsFor = () => new PermissionsBitField(P.Administrator);
  await run('message', f);
  assert.deepEqual(f.events.find(event => event[0] === 'send')[1].allowedMentions, { parse: [] });
  assert.equal(f.events.find(event => event[0] === 'defer')[1].flags, MessageFlags.Ephemeral);
  assert.match(f.events.at(-1)[1].content, /Posted/);
});

test('channel-level Manage Messages is required, and foreign channels are refused', async () => {
  const f = fixture(); f.options.text = 'Test'; f.options.channel = f.log;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField([P.ViewChannel, P.SendMessages]);
  await assert.rejects(run('message', f), /required permission/);
  f.log.guildId = 'another';
  await assert.rejects(run('message', f), /this server/);
});

test('grant and revoke modify only the selected role and record the actor', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  await run('grant', f);
  assert.ok(f.target.roles.cache.has(f.selected.id));
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
  assert.equal(f.events.filter(event => event[0] === 'send').length, 1);
  await run('revoke', f);
  assert.equal(f.target.roles.cache.has(f.selected.id), false);
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
});

test('role commands enforce bot and actor hierarchy, managed roles, and target hierarchy', async () => {
  for (const modify of [f => { f.selected.managed = true; }, f => { f.selected.position = 101; },
    f => { f.selected.position = 51; }, f => { f.target.roles.highest.position = 51; },
    f => { f.target.id = f.guild.ownerId; }]) {
    const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected; modify(f);
    await assert.rejects(run('grant', f), /manage|below/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

test('Manage Roles cannot grant permissions the actor does not possess', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  f.selected.permissions = new PermissionsBitField(P.BanMembers);
  await assert.rejects(run('grant', f), /permissions that you do not have/);
});

test('configured role logs can be read-only for role operators', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField(P.ViewChannel);
  await run('grant', f);
  assert.ok(f.target.roles.cache.has(f.selected.id));
});

test('demotion replaces the chosen staff role while preserving other roles', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { action: 'demote', user: f.target.user, role: f.selected });
  await assert.rejects(run('movement', f), /previous staff role/);
  f.options.previous = f.previous;
  await run('movement', f);
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
  assert.ok(f.target.roles.cache.has(f.selected.id));
  assert.equal(f.target.roles.cache.has(f.previous.id), false);
});

test('image embeds use HTTPS references without server-side downloads', async () => {
  const f = fixture(); Object.assign(f.options, { text: 'Image', url: 'file:///etc/passwd' });
  await assert.rejects(run('image', f), /HTTPS/);
  f.options.url = 'https://example.com/test.png';
  await run('image', f);
  assert.equal(f.events.find(event => event[0] === 'send')[1].embeds[0].toJSON().image.url, f.options.url);
});

test('admin messaging and update announcements remain bot-owner only', async () => {
  for (const name of ['admin', 'update']) {
    const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
    await assert.rejects(run(name, f), /configured bot owner/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

test('missing changelog configuration does not fall back to the invocation channel', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator); delete f.context.config.channel.changelog;
  Object.assign(f.options, { type: 'fix', text: 'Fixed' });
  await assert.rejects(run('changelog', f), /not configured/);
  assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
});

test('polls post two to four correctly numbered native reaction choices', async () => {
  const f = fixture(); Object.assign(f.options, { question: 'Question', option1: 'A', option2: 'B', option3: 'C', option4: 'D' });
  await run('polls', f);
  assert.deepEqual(f.events.filter(event => event[0] === 'reaction').map(event => event[1]), ['1️⃣', '2️⃣', '3️⃣', '4️⃣']);
});

test('self-service roles refuse privileged, support, and privileged channel-overwrite roles', async () => {
  for (const modify of [f => { f.selected.permissions = new PermissionsBitField(P.Administrator); },
    f => { f.context.config.role.support = f.selected.id; }, f => {
      f.current.permissionOverwrites.cache.set(f.selected.id, { allow: new PermissionsBitField(P.ManageMessages) });
    }]) {
    const f = fixture(); modify(f);
    await assert.rejects(selfRole(f.guild, f.context, 'notify1'), /self-service|Privileged|privileged/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

function button(f, kind, key) {
  f.interaction.customId = `zeta:roles:${kind}:${key}`;
  f.interaction.message = { author: f.bot.user };
}

test('persistent notification buttons toggle only configured roles on the clicking member', async () => {
  const f = fixture(); button(f, 'notification', 'notify1');
  assert.equal(await administration.component(f.interaction, f.context), true);
  assert.ok(f.actor.roles.cache.has(f.selected.id));
  await administration.component(f.interaction, f.context);
  assert.equal(f.actor.roles.cache.has(f.selected.id), false);
  assert.equal(f.target.roles.cache.has(f.selected.id), false);
});

test('region selection removes other region roles and verification is idempotent', async () => {
  const f = fixture(); f.actor.roles.cache.set(f.previous.id, f.previous); button(f, 'region', 'eu');
  await administration.component(f.interaction, f.context);
  assert.ok(f.actor.roles.cache.has(f.selected.id));
  assert.equal(f.actor.roles.cache.has(f.previous.id), false);
  button(f, 'verification', 'member');
  await administration.component(f.interaction, f.context);
  await administration.component(f.interaction, f.context);
  assert.ok(f.actor.roles.cache.has(f.context.config.role.member));
});

test('role controls reject wrong channels, forged roles and non-bot messages', async () => {
  const f = fixture(); button(f, 'notification', 'arbitrary-role');
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  button(f, 'notification', 'notify1'); f.interaction.channelId = f.log.id;
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  f.interaction.channelId = f.current.id; f.interaction.message.author = f.target.user;
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  f.interaction.customId = 'other:button';
  assert.equal(await administration.component(f.interaction, f.context), false);
});

test('legacy notification reactions work only on bot panels and remove the reaction before toggling', async () => {
  const f = fixture();
  const reaction = { message: { guild: f.guild, channel: f.current, author: f.bot.user, embeds: [{ title: 'Reaction Roles' }] },
    emoji: { name: '1️⃣' }, users: { remove: async id => f.events.push(['reaction-remove', id]) } };
  assert.equal(await administration.reaction(reaction, f.actor.user, f.context), true);
  assert.deepEqual(f.events.slice(0, 2), [['reaction-remove', f.actor.id], ['add', f.selected.id]]);
  reaction.message.author = f.target.user;
  assert.equal(await administration.reaction(reaction, f.actor.user, f.context), false);
});
