const test = require('node:test');
const assert = require('node:assert/strict');
const { ChatInputCommandInteraction, Guild, GatewayIntentBits, MessageFlags } = require('discord.js');
const { buildClient } = require('../index');
const { commands, features } = require('../src/catalog');
const { handleInteraction } = require('../src/events');
const { loadConfig } = require('../src/config');

const guildId = '100000000000000001';
const memberId = '100000000000000002';
const channelId = '100000000000000003';

test('a Discord interaction payload produces a private member count callback', async t => {
  const config = loadConfig({ DISCORD_GUILD_ID: guildId }, '/nonexistent-zetacord/config.json');
  const client = buildClient(config, ':memory:');
  t.after(() => client.destroy());
  assert.ok(client.options.intents.has(GatewayIntentBits.MessageContent));
  const guild = new Guild(client, { id: guildId, name: 'Test', member_count: 12 });
  client.guilds.cache.set(guild.id, guild);
  const interaction = new ChatInputCommandInteraction(client, {
    id: '100000000000000004', application_id: '100000000000000005', token: 'test', version: 1,
    entitlements: [], authorizing_integration_owners: { 0: guildId }, type: 2, guild_id: guildId, locale: 'en-US', channel: { id: channelId },
    member: { user: { id: memberId, username: 'Member', discriminator: '0' }, roles: [], permissions: '0' },
    data: { id: '100000000000000006', name: 'membercount', type: 1, options: [] },
  });
  let response;
  client.rest.post = async (route, options) => { response = { route, body: options.body }; };
  await handleInteraction(interaction, { config, client, commands, features });
  assert.equal(response.body.type, 4);
  assert.equal(response.body.data.flags, MessageFlags.Ephemeral);
  assert.equal(response.body.data.content, '12 members');
  assert.equal(interaction.replied, true);
});

test('each of the original commands has a registered slash equivalent', () => {
  const legacy = [
    'avatar', 'botinfo', 'bug', 'help', 'ip', 'membercount', 'rules', 'serverinfo', 'store', 'suggest', 'userinfo',
    'admin', 'changelog', 'description', 'directmessage', 'embed', 'grant', 'image', 'message', 'notificationembed',
    'polls', 'reaction', 'revoke', 'update', 'ban', 'clearhistory', 'history', 'kick', 'lock', 'mute', 'purge',
    'softban', 'unban', 'unlock', 'unmute', 'warn', 'movement', 'regionembed', 'ticketembed',
  ];
  for (const name of legacy) assert.ok(commands.has(name), name);
  const options = commands.get('ticket').data.toJSON().options.map(option => option.name);
  for (const name of ['add', 'close', 'remove', 'rename', 'stafflock']) assert.ok(options.includes(name), name);
});

test('service signals share one graceful shutdown and release listeners',async()=>{
  const {EventEmitter}=require('node:events');
  const {shutdownOnSignal}=require('../index');
  const host=new EventEmitter();let resolve;let calls=0;
  const barrier=new Promise(done=>{resolve=done});
  shutdownOnSignal({destroy:async()=>{calls++;await barrier;}},host);
  host.emit('SIGTERM');host.emit('SIGINT');
  assert.equal(calls,1);resolve();
  await new Promise(done=>setImmediate(done));
  assert.equal(host.listenerCount('SIGTERM')+host.listenerCount('SIGINT'),0);
});

test('registration checks the guild-wide limit, command size and required argument ordering', () => {
  const { registrationPayload } = require('../scripts/register');
  assert.equal(registrationPayload(commands).length, commands.size);
  const validate = body => registrationPayload(new Map([['fixture', { data: { toJSON: () => body } }]]));
  assert.throws(() => registrationPayload({ size: 101 }), /100 guild/);
  assert.throws(() => validate({ name: 'x', description_localizations: { fr: 'a'.repeat(8000) } }), /command size/);
  assert.throws(() => validate({ options: [{ name: 'a', type: 3 }, { name: 'b', type: 3, required: true }] }), /Required option/);
});

test('the guild message action defers privately and rerolls the selected giveaway', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { PermissionsBitField, PermissionFlagsBits, ApplicationCommandType } = require('discord.js');
  const { messageActions } = require('../src/catalog');
  const store = require('../src/engagement/store');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  store.init(db);
  const targetId = '100000000000000021', previous = '100000000000000022', next = '100000000000000023';
  store.startGiveaway(db, guildId, 'raffle', channelId, targetId, 'Trophy', 3600, 1, 1000);
  for (const member of [previous, next]) store.enter(db, guildId, 'raffle', member, 2000, []);
  store.draw(db, guildId, 'raffle', false, 3000, new Map([[previous, 1]]));
  const guild = { id: guildId, members: { fetch: async ({ user, force }) => {
    assert.equal(force, true);
    return { id: user, user: { id: user, bot: false }, permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild), roles: { cache: new Map() } };
  } } };
  const replies = [], edits = [];
  const bot = '100000000000000024';
  const client = { user: { id: bot }, guilds: { cache: new Map([[guildId, guild]]) },
    channels: { fetch: async () => ({ guildId, messages: { fetch: async () => ({ author: { id: bot }, edit: async p => edits.push(p) }) } }) } };
  const i = {
    id: '100000000000000025', targetId, guildId, guild, channelId, client, user: { id: memberId, bot: false },
    commandName: 'Reroll giveaway', isChatInputCommand: () => false, isMessageContextMenuCommand: () => true,
    inCachedGuild: () => true, deferReply: async p => { assert.equal(p.flags, MessageFlags.Ephemeral); i.deferred = i.ephemeral = true; },
    editReply: async p => replies.push(p),
  };
  const config = { server: { id: guildId }, client: {}, role: {} };
  assert.equal(messageActions.get(i.commandName).data.toJSON().type, ApplicationCommandType.Message);
  await handleInteraction(i, { client, config, db, commands, features, messageActions });
  assert.deepEqual(JSON.parse(store.giveaway(db, guildId, 'raffle').winners), [next]);
  assert.match(replies[0].content, /Draw 2/);
  assert.deepEqual(replies[0].allowedMentions.parse, []);
  assert.equal(edits.length, 1);
});

test('a stalled shutdown reaches its deadline without starting a second shutdown', async t => {
  const { EventEmitter } = require('node:events');
  const { shutdownOnSignal } = require('../index');
  const host = new EventEmitter();
  const errors = t.mock.method(console, 'error', () => {});
  let release, calls = 0;
  let exitCode;
  host.exit = code => { exitCode = code; };
  const pending = new Promise(resolve => { release = resolve; });
  shutdownOnSignal({ destroy: () => { calls++; return pending; } }, host, 10);
  host.emit('SIGTERM');
  host.emit('SIGINT');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(exitCode, 1);
  assert.equal(calls, 1);
  assert.equal(errors.mock.callCount(), 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.listenerCount('SIGTERM'), 0);
});

test('an error after a public defer finishes the placeholder before replying privately', async () => {
  const { replyPrivately } = require('../src/interaction-error');
  const replies = [];
  await replyPrivately({ deferred: true, replied: false, ephemeral: false,
    editReply: async p => replies.push(p), followUp: async p => replies.push(p) }, 'Restricted detail');
  assert.equal(replies.length, 2);
  assert.ok(!replies[0].content.includes('Restricted detail'));
  assert.equal(replies[1].content, 'Restricted detail');
  assert.equal(replies[1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(replies[1].allowedMentions, { parse: [] });
});

test('an unusual command rejection receives a private error without raw server details', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  let response;
  const interaction = { guildId, inCachedGuild: () => true, isChatInputCommand: () => true,
    commandName: 'test', reply: async p => { response = p; } };
  for (const rejection of [undefined, null]) {
    await handleInteraction(interaction, { features: [], config: {server: {id: guildId}},
      commands: new Map([['test', {execute: () => Promise.reject(rejection)}]]) });
    assert.equal(response.flags, MessageFlags.Ephemeral);
    assert.match(response.content, /could not finish/);
  }
  assert.equal(errors.mock.callCount(), 2);
});

test('bulk message deletion logs only a count and skips restricted sources', async () => {
  const { EventEmitter } = require('node:events');
  const { Events, PermissionFlagsBits: P, PermissionsBitField, ChannelType } = require('discord.js');
  const { attach } = require('../src/events');
  const client = new EventEmitter(), posts = [];
  const everyone = { id: guildId, permissions: new PermissionsBitField() };
  const guild = { id: guildId, roles: { everyone, fetch: async () => new Map([[guildId,everyone]]) }, members: { me: {id:'bot'} } };
  const source = { id: 'source', guildId, guild, type: ChannelType.GuildText, permissionsFor: () => new PermissionsBitField([P.ViewChannel,P.ReadMessageHistory]) };
  const log = { id: 'log', guildId, isSendable: () => true, permissionsFor: () => new PermissionsBitField(),
    permissionOverwrites: { cache: new Map() }, send: async payload => posts.push(payload) };
  guild.channels = { fetch: async id => id === 'source' ? source : log };
  const stop = attach(client, { features: [], config: { server:{id:guildId}, channel:{logs:'log'} } });
  const deleted = new Map([['a', { content:'discarded text' }], ['b', { content:'discarded text' }]]);
  client.emit(Events.MessageBulkDelete, deleted, source);
  await new Promise(resolve => setImmediate(resolve));
  source.permissionsFor = () => new PermissionsBitField();
  client.emit(Events.MessageBulkDelete, deleted, source);
  await stop();
  assert.deepEqual(posts, [{content:'2 messages deleted in <#source>.', allowedMentions:{parse:[]}}]);
});
