const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, MessageFlags, PermissionFlagsBits: P, PermissionsBitField, ChannelType } = require('discord.js');
const general = require('../src/general');
const reports = require('../src/reports');
const { handleInteraction, audit, welcome } = require('../src/events');
const { loadConfig, requireSettings } = require('../src/config');

const config = loadConfig({}, '/nonexistent-zetacord/config.json');
config.server.id = '123456789123456789';
const guild = { id: config.server.id, name: 'Test server', memberCount: 12 };
const context = { commands: new Map(), features: [], config };

function interaction(overrides = {}) {
  const replies = [];
  return {
    guild, guildId: guild.id, member: {}, user: { id: '10', tag: 'Tester' }, replies,
    inCachedGuild: () => true, isChatInputCommand: () => true,
    options: { getUser: () => null, getString: () => 'An example report' },
    reply: async payload => replies.push(payload),
    deferReply: async payload => replies.push(payload),
    editReply: async payload => replies.push(payload),
    ...overrides,
  };
}

test('the slash member count is private and its prefix shortcut is public', async () => {
  const command = general.commands.find(c => c.data.name === 'membercount');
  const i = interaction({ commandName: 'membercount' });
  await handleInteraction(i, { ...context, commands: new Map([['membercount', command]]) });
  assert.deepEqual(i.replies, [{ flags: MessageFlags.Ephemeral, content: '12 members' }]);
  let post;
  await general.handleMessage({
    member: {}, author: {}, guild, content: '!mc', channel: { send: async payload => { post = payload; } },
  }, { ...context, client: { user: { id: '123' } } });
  assert.deepEqual(post, { content: '12 members' });
});

test('an interaction from another server never reaches a command', async () => {
  const i = interaction({ commandName: 'membercount', guildId: 'other' });
  await handleInteraction(i, { ...context, commands: new Map([['membercount', { execute: assert.fail }]]) });
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(i.replies[0].content, /configured server/);
});

test('suggestions go to the review channel with votes and a private receipt', async () => {
  const posts = [];
  const votes = [];
  const channel = { isSendable: () => true, send: async p => { posts.push(p); return { react: e => votes.push(e) }; } };
  const i = interaction({ guild: { ...guild, channels: { cache: new Map([['pending', channel]]) } } });
  const command = reports.commands.find(c => c.data.name === 'suggest');
  await command.execute(i, { config: { ...config, channel: { pending_suggestions: 'pending' } } });
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(i.replies[1], /submitted/);
  assert.equal(posts[0].embeds[0].toJSON().description, 'An example report');
  assert.equal(posts[0].components[0].toJSON().components.length, 2);
  assert.deepEqual(votes, ['👍', '👎']);
});

test('review controls check the reviewer and ignore repeated decisions', async () => {
  const result = [];
  const origin = { title: 'Suggestion from Tester', description: 'Test', fields: [{ name: 'Status', value: 'Pending' }] };
  let removed = false;
  const fresh = { channelId: 'pending', embeds: [origin], delete() { removed = true; }, edit(payload) { this.embeds = [payload.embeds[0].toJSON()]; } };
  const channel = { id: 'accepted', isSendable: () => true, send: p => { result.push(p); return { url: 'https://discord.com/' }; } };
  const actor = { id: 'reviewer', user: { tag: 'Staff' }, permissions: { has: () => false } };
  const i = interaction({
    customId: 'report:suggest:accept', member: actor,
    message: { id: '10', author: { id: 'bot' }, client: { user: { id: 'bot' } }, channelId: 'pending',
      fetch: async () => fresh, guild: { channels: { cache: new Collection([['accepted', channel]]) } } },
  });
  const ctx = { config: { ...config, channel: { pending_suggestions: 'pending', accepted_suggestions: 'accepted' } } };
  assert.equal(await reports.component(i, ctx), true);
  assert.match(i.replies.at(-1), /administrator/);
  assert.equal(result.length, 0);
  actor.permissions.has = () => true;
  await reports.component(i, ctx);
  await reports.component(i, ctx);
  assert.equal(result.length, 1);
  assert.equal(removed, true);
  assert.equal(fresh.embeds[0].fields[0].value, 'Accepted');
  assert.match(i.replies.at(-1), /already/);
});

test('without a verification channel new members receive the configured role', async () => {
  const added = [];
  const member = { guild: { channels: { cache: new Map() } }, roles: { add: role => added.push(role) } };
  const cfg = { ...config, role: { member: 'member' }, channel: {} };
  await welcome(member, { config: cfg });
  cfg.channel.verification = 'verify';
  await welcome(member, { config: cfg });
  assert.deepEqual(added, ['member']);
});

test('message audit bounds content and skips events without an author', async () => {
  const posts = [];
  const everyone = { id: guild.id, permissions: new PermissionsBitField() };
  const publicSource = { guildId: guild.id, type: ChannelType.GuildText, permissionsFor: () => new PermissionsBitField([P.ViewChannel,P.ReadMessageHistory]) };
  const log = { guildId: guild.id, permissionOverwrites: {cache: new Map()}, permissionsFor: () => new PermissionsBitField(),
    isSendable: () => true, send: p => posts.push(p.embeds[0].toJSON()) };
  const testGuild = { ...guild, members: { me: {id:'bot'} }, roles: { everyone, fetch: async () => new Map([[everyone.id,everyone]]) },
    channels: { fetch: async id => id === 'source' ? publicSource : log } };
  const msg = { guild: testGuild, channelId: 'source',
    author: { tag: 'Tester', id: '10' }, content: 'x'.repeat(1900), attachments: new Map() };
  const ctx = { config: { ...config, channel: { logs: 'logs' } } };
  await audit(msg, { ...msg, content: 'edited' }, ctx);
  await audit({ ...msg, author: null }, null, ctx);
  publicSource.permissionsFor = () => new PermissionsBitField();
  await audit(msg, null, ctx);
  publicSource.permissionsFor = () => new PermissionsBitField([P.ViewChannel, P.ReadMessageHistory]);
  publicSource.parentId = 'ticket-category';
  await audit(msg, null, { config: { ...ctx.config, category: { tickets: 'ticket-category' } } });
  publicSource.parentId = null;
  log.permissionsFor = () => new PermissionsBitField(P.ViewChannel);
  await assert.rejects(audit(msg, null, ctx), /restricted to staff/);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].fields.at(-2).value.length, 1024);
  assert.equal(posts[0].fields.at(-1).value, 'edited');
});

test('setup checks credentials and rejects rounded numeric Discord IDs', () => {
  assert.throws(() => requireSettings(config), /DISCORD_TOKEN/);
  assert.throws(() => loadConfig({ DISCORD_GUILD_ID: '123' }), /server.id/);
});

test('the welcome message still arrives when Discord refuses the initial member role', async t => {
  t.mock.method(console, 'error', () => {});
  const posts = [];
  const channel = { isSendable: () => true, send: async payload => posts.push(payload) };
  const member = { id: 'joining', displayAvatarURL: () => 'https://example.com/avatar.png',
    guild: { ...guild, channels: {cache: new Map([['welcome', channel]])} },
    roles: { add: async () => { throw Object.assign(Error(), {code:50013}); } } };
  await welcome(member, { config: {...config, role: {member:'member'}, channel: {welcome:'welcome'}} });
  assert.equal(posts.length, 1);
  assert.match(posts[0].embeds[0].toJSON().description, /joined/);
});
