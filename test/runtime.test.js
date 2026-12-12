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

const { help } = require('../src/help');
const general = require('../src/general');
const { interactionErrorMessage, replyPrivately } = require('../src/interaction-error');
const { ChannelType, Collection, MessageFlagsBitField } = require('discord.js');

function generalFixture(prefix = '!') {
  const guild = {
    id: guildId, name: 'Guild', ownerId: memberId, memberCount: 1234,
    createdTimestamp: 1700000000000, preferredLocale: 'en-US', premiumTier: 2, iconURL: () => null,
    channels: { cache: new Map([['a', { type: ChannelType.GuildText }], ['b', { type: ChannelType.GuildStageVoice }]]) },
    roles: { cache: new Map([[guildId, {}], ['one', {}]]) },
  };
  const member = {
    id: memberId, displayName: 'River', joinedTimestamp: 1701000000000,
    user: { id: memberId, username: 'river', tag: 'river', createdTimestamp: 1600000000000, avatar: 'a_icon' },
    roles: { cache: new Collection([[guildId, { id: guildId, position: 0 }]]) },
    displayAvatarURL({ size = 128, forceStatic, extension = 'webp' } = {}) {
      const ext = this.user.avatar?.startsWith('a_') && !forceStatic ? 'gif' : extension;
      return `https://cdn.discordapp.com/avatars/${this.id}/icon.${ext}?size=${size}`;
    },
  };
  guild.members = { cache: new Collection([[member.id, member]]) };
  const client = { user: { id: 'bot' }, uptime: 93784000, guilds: { cache: new Map() }, users: { cache: new Map() }, channels: guild.channels };
  const context = { commands, client, features, config: { client: { prefix, color: '#5865F2' }, server: { id: guildId } } };
  const replies = [];
  const run = async (name, query = '') => {
    await commands.get(name).execute({ guild, member, user: member.user,
      options: { getString: () => query, getUser: () => null }, reply: p => replies.push(p) }, context);
    const result = replies.at(-1);
    assert.equal(result.flags, MessageFlags.Ephemeral);
    assert.deepEqual(result.allowedMentions, { parse: [] });
    return result;
  };
  const message = async content => {
    await general.handleMessage({ guild, member, author: member.user, content, channel: { send: p => replies.push(p) } }, context);
    assert.deepEqual(replies.at(-1).allowedMentions, { parse: [] });
    return replies.at(-1);
  };
  return { guild, member, context, run, message };
}
const fieldValue = (result, name) => result.embeds[0].toJSON().fields.find(f => f.name === name)?.value;

test('help navigates from private overview to category, command, nested usage and back without posting again', async () => {
  const { guild, context, run } = generalFixture();
  let result = await run('help');
  const select = async (id, value) => {
    const row = result.components.find(r => r.toJSON().components[0].custom_id === id);
    assert.ok(row.toJSON().components[0].options.some(o => o.value === value), value);
    await handleInteraction({ guild, guildId, inCachedGuild: () => true, isChatInputCommand: () => false,
      isMessageComponent: () => true, isStringSelectMenu: () => true, customId: id, values: [value],
      message: { flags: new MessageFlagsBitField(MessageFlags.Ephemeral) },
      update: p => { result = p; } }, context);
    assert.equal(result.content, null);
    assert.deepEqual(result.allowedMentions, { parse: [] });
    assert.ok(!result.flags);
  };
  await select('help:section', 'General');
  assert.match(JSON.stringify(result.embeds[0].toJSON()), /!mc/);
  await select('help:section', 'Music');
  assert.equal(result.embeds[0].toJSON().title, 'Music');
  await select('help:command', 'music');
  await select('help:command', 'music playlist');
  await select('help:command', 'music playlist add');
  assert.match(fieldValue(result, 'Usage'), /\/music playlist add/);
  await select('help:section', 'all');
  assert.equal(result.embeds[0].toJSON().title, 'Guild · Command guide');
});

test('public prefix help opens private navigation, and unrelated controls are ignored', async () => {
  const { guild, context, message } = generalFixture();
  assert.equal((await message('!?')).components[0].toJSON().components[0].custom_id, 'help:section');
  let result;
  const i = { guild, customId: 'help:section', values: ['General'], isStringSelectMenu: () => true,
    message: { flags: new MessageFlagsBitField() }, reply: p => { result = p; } };
  assert.equal(await general.component(i, context), true);
  assert.equal(result.flags, MessageFlags.Ephemeral);
  assert.ok(result.components.length);
  assert.equal(await general.component({ ...i, customId: 'unrelated' }, context), false);
  assert.equal(await general.component({ ...i, isStringSelectMenu: () => false }, context), false);
});

test('help suggests nearby commands, aliases and nested subcommands without echoing the query', async () => {
  const { run, message } = generalFixture();
  assert.match((await run('help', 'userifno')).content, /Did you mean `\/userinfo`/);
  assert.match((await message('!help !membecount')).content, /`\/membercount`/);
  assert.match((await run('help', 'music playlist remvoe')).content, /`\/music playlist remove`/);
  assert.match((await message('!help disconect')).content, /`\/music leave`/);
  assert.match((await message('!help !cl')).content, /\/ticket close.*\/changelog/);
  const unrelated = await message('!help @everyone' + 'x'.repeat(1800));
  assert.doesNotMatch(unrelated.content, /Did you mean|@everyone/);
  assert.ok(unrelated.components.length);
});

test('configured classic, game and music shortcuts describe actual invocations and fixed arguments', async () => {
  const { run, message } = generalFixture('zz!');
  for (const [key, slash] of [['mc', 'membercount'], ['ui', 'userinfo'], ['av', 'avatar'], ['si', 'serverinfo'],
    ['p', 'music play'], ['np', 'music now'], ['stop', 'music leave'], ['rem', 'ticket remove'],
    ['fish', 'arcade fish'], ['catch', 'creature draw'], ['starter', 'arcade start']]) {
    const result = await run('help', 'zz!' + key);
    assert.ok(fieldValue(result, 'Usage').includes('/' + slash), key);
    assert.ok(fieldValue(result, 'Prefix aliases').includes('zz!' + key), key);
  }
  assert.match(fieldValue(await message('zz!help music'), 'Prefix shortcuts'), /zz!q`/);
  assert.match(fieldValue(await run('help', 'arcade'), 'Prefix shortcuts'), /zz!fish/);
  const music = fieldValue(await run('help', 'music p'), 'Usage');
  assert.match(music, /\/music play <query> \[source\]/);
  assert.match(music, /`zz!play <query>`/);
  assert.match(fieldValue(await run('help', 'wa'), 'Usage'), /zz!wa` · anime pool.*\n.*zz!wg` · game pool/);
  assert.match(fieldValue(await run('help', 'fish'), 'Usage'), /zz!fish \[location\]/);
  assert.doesNotMatch(JSON.stringify(await generalFixture('').run('help', 'music play')), /Prefix|!play/);
  assert.equal(fieldValue(await run('help', 'rolemenu'), 'Default permissions'), 'Manage Server, Manage Roles');
});

test('all catalog help paths fit Discord embed and select limits with a long custom prefix', () => {
  const { guild, context } = generalFixture('x'.repeat(32));
  function check(query, sectionOnly = false) {
    const result = help(guild, context, query, general.aliases, sectionOnly);
    const embed = result.embeds[0].toJSON();
    assert.ok(embed.title.length <= 256 && embed.fields.length <= 25, query);
    assert.ok(embed.fields.every(f => f.name.length <= 256 && f.value.length <= 1024), query);
    assert.ok(result.embeds[0].length <= 6000, query);
    for (const row of result.components) {
      const options = row.toJSON().components[0].options;
      assert.ok(options.length > 0 && options.length <= 25, query);
      assert.ok(options.every(o => o.value.length <= 100 && o.label.length <= 100 && (o.description?.length ?? 0) <= 100), query);
      assert.equal(new Set(options.map(o => o.value)).size, options.length);
    }
  }
  check('');
  for (const section of new Set([...commands.values()].map(c => c.section))) check(section, true);
  function visit(data, parent = '') {
    const path = parent + data.name;
    check(path);
    for (const option of data.options || []) if ([1, 2].includes(option.type)) visit(option, path + ' ');
  }
  for (const { data } of commands.values()) visit(data.toJSON());
});

test('profiles show real dates and status, preserve whole highest-role mentions and handle missing data', async () => {
  const { run, member } = generalFixture();
  const empty = await run('userinfo');
  assert.equal(fieldValue(empty, 'Roles (0)'), 'None');
  assert.equal(fieldValue(empty, 'Status'), 'Server owner');
  assert.match(fieldValue(empty, 'Account created'), /<t:1600000000:D> · <t:1600000000:R>/);
  assert.match(fieldValue(empty, 'Joined'), /<t:1701000000:R>/);
  member.pending = true;
  member.presence = { status: 'dnd' };
  member.joinedTimestamp = null;
  for (let n = 1; n <= 249; n++) {
    const id = String(300000000000000000n + BigInt(n));
    member.roles.cache.set(id, { id, position: n });
  }
  const result = await run('userinfo');
  assert.match(fieldValue(result, 'Status'), /Do not disturb · Screening pending/);
  assert.equal(fieldValue(result, 'Joined'), 'Unknown');
  const roles = fieldValue(result, 'Roles (249)');
  assert.ok(roles.length <= 1024);
  assert.match(roles, /^<@&300000000000000249>( <@&\d{18}>)* · \+\d+ more$/);
  assert.equal(roles.match(/<@&/g).length + Number(roles.match(/\+(\d+) more/)[1]), 249);
});

test('general commands use compact counts, correct avatar formats and classic prefixes without mentions', async () => {
  const { guild, member, run, message } = generalFixture();
  assert.equal((await message('!mc')).content, '1,234 members');
  guild.memberCount = 1;
  assert.equal((await run('membercount')).content, '1 member');
  const server = await message('!si');
  assert.match(fieldValue(server, 'Created'), /<t:1700000000:R>/);
  assert.equal(fieldValue(server, 'Channels'), '2 total · 1 text · 1 voice');
  assert.equal(fieldValue(server, 'Roles'), '1');
  assert.equal(server.embeds[0].toJSON().thumbnail, undefined);
  const bot = await message('!bi');
  assert.equal(fieldValue(bot, 'Uptime'), '1d 2h 3m 4s');
  assert.equal(fieldValue(bot, 'Slash commands'), String(commands.size));
  assert.equal((await message('!ui')).embeds[0].toJSON().title, 'river');
  const animated = await message('!av');
  assert.match(fieldValue(animated, 'Format · 1024 px'), /\[PNG\].*\.png\?size=1024.*\[GIF\].*\.gif\?size=1024/);
  assert.match(fieldValue(animated, 'Size (px)'), /\[4096\].*size=4096/);
  member.user.avatar = 'static';
  assert.doesNotMatch(fieldValue(await run('avatar'), 'Format · 1024 px'), /GIF/);
  member.displayAvatarURL = () => 'https://cdn.discordapp.com/embed/avatars/3.png';
  assert.match((await run('avatar')).embeds[0].toJSON().description, /Open default avatar/);
  assert.match((await message('<@bot>')).content, /!help/);
  assert.match((await message('!rules')).content, /server manager/);
  assert.match((await message('!rem')).content, /\/ticket remove/);
  guild.members.cache.set('another', { user: { username: 'riverbank' } });
  assert.match((await message('!ui riv')).content, /Several members/);
  assert.match((await message('!ui nowhere')).content, /Member not found/);
  assert.equal((await message('!ui river')).embeds[0].toJSON().title, 'river');
});

test('REST guidance never relays transport details and rate limits use the correct units', async () => {
  for (const [code, pattern] of [[50013, /missing permissions.*role position/i], [50001, /View Channel/],
    [50007, /DMs/], [10008, /latest message/], [10062, /expired/], [50035, /inputs/], [99999, /could not finish/]]) {
    const error = Object.assign(new Error('token: secret'), { code, url: 'https://example.org/secret',
      requestBody: { content: 'hidden' }, rawError: { message: 'raw payload' } });
    const result = await replyPrivately({ reply: p => p }, error);
    assert.equal(result.flags, MessageFlags.Ephemeral);
    assert.deepEqual(result.allowedMentions, { parse: [] });
    assert.match(result.content, pattern);
    assert.doesNotMatch(result.content, /hidden|token|secret|payload|Error:/);
  }
  assert.match(interactionErrorMessage({ status: 429, rawError: { retry_after: 1.1 } }), /in 2 seconds/);
  assert.match(interactionErrorMessage({ name: 'RateLimitError', retryAfter: 950 }), /in 1 second\./);
  const { RateLimitError } = require('discord.js');
  const rateLimit = new RateLimitError({ route: '/webhooks/secret', retryAfter: 2500 });
  assert.match(interactionErrorMessage(rateLimit), /in 3 seconds/);
  assert.doesNotMatch(interactionErrorMessage(rateLimit), /secret|webhooks/);
  assert.match(interactionErrorMessage({ code: Symbol('odd') }), /could not finish/);
  assert.match(interactionErrorMessage({ status: '429', retryAfter: {} }), /shortly/);
  assert.doesNotMatch(interactionErrorMessage({ expose: true, code: 98765, message: 'secret' }), /secret/);
  assert.match(interactionErrorMessage({ code: '429', retry_after: -2 }), /shortly/);
  assert.match(interactionErrorMessage({ rawError: { code: '50013' } }), /role position/);
  assert.equal(interactionErrorMessage({ expose: true, message: 'Choose a role.' }), 'Choose a role.');
  assert.equal(interactionErrorMessage({ expose: true, code: 'USER_INPUT', message: 'Choose a role.' }), 'Choose a role.');
  assert.doesNotMatch(interactionErrorMessage({ expose: true, code: 'USER_INPUT', requestBody: {}, message: 'secret' }), /secret/);
  assert.doesNotMatch(interactionErrorMessage({ expose: true, rawError: {}, message: 'secret' }), /secret/);
  assert.match(interactionErrorMessage(undefined), /could not finish/);
  const privateEdit = await replyPrivately({ deferred: true, ephemeral: true, editReply: p => p }, 'a'.repeat(1998) + '🙂xx');
  assert.ok(privateEdit.content.length <= 2000 && privateEdit.content.isWellFormed());
  const component = await replyPrivately({ deferred: true, ephemeral: false, isMessageComponent: () => true, followUp: p => p }, { code: 10008 });
  assert.equal(component.flags, MessageFlags.Ephemeral);
});

test('the shared event handler maps Discord failures before sending a private reply', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const replies = [];
  const i = { guildId, inCachedGuild: () => true, isChatInputCommand: () => true,
    commandName: 'test', reply: async p => replies.push(p) };
  for (const [error, pattern] of [[{ code: 50013 }, /role position/], [{ code: 50001 }, /View Channel/],
    [{ code: 10008 }, /latest message/], [{ code: 10062 }, /expired/], [{ code: 50035 }, /inputs/],
    [{ status: 429, rawError: { retry_after: 2.4 } }, /in 3 seconds/]]) {
    const failure = Object.assign(new Error('secret in REST error'), error, { requestBody: { content: 'secret payload' } });
    await handleInteraction(i, { config: { server: { id: guildId } }, features: [],
      commands: new Map([['test', { execute: async () => { throw failure; } }]]) });
    const reply = replies.at(-1);
    assert.match(reply.content, pattern);
    assert.doesNotMatch(reply.content, /secret|payload/);
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    assert.deepEqual(reply.allowedMentions, { parse: [] });
  }
  assert.equal(errors.mock.callCount(), 6);
  for (const call of errors.mock.calls) assert.doesNotMatch(call.arguments.join(' '), /secret|payload/);
});

test('discord.js serializes private help as an in-place update and public help as a private reply', async t => {
  const { StringSelectMenuInteraction, ComponentType, InteractionResponseType } = require('discord.js');
  const config = loadConfig({ DISCORD_GUILD_ID: guildId }, '/nonexistent-zetacord/config.json');
  config.client.prefix = 'm';
  const client = buildClient(config, ':memory:');
  t.after(() => client.destroy());
  const guild = new Guild(client, { id: guildId, name: 'Test', member_count: 12 });
  client.guilds.cache.set(guild.id, guild);
  const responses = [];
  client.rest.post = async (_, options) => { responses.push(options.body); };
  const select = async (value, isPrivate, customId = 'help:section') => {
    const interaction = new StringSelectMenuInteraction(client, {
      id: '100000000000000004', application_id: '100000000000000005', token: 'test', version: 1,
      entitlements: [], authorizing_integration_owners: { 0: guildId }, type: 3, guild_id: guildId, locale: 'en-US', channel: { id: channelId },
      member: { user: { id: memberId, username: 'Member', discriminator: '0' }, roles: [], permissions: '0' },
      message: { id: '100000000000000007', channel_id: channelId, guild_id: guildId,
        flags: isPrivate ? MessageFlags.Ephemeral : 0, type: 0, content: 'Old help text', attachments: [], embeds: [] },
      data: { component_type: ComponentType.StringSelect, custom_id: customId, values: [value] },
    });
    await handleInteraction(interaction, { config, client, commands, features });
    assert.equal(interaction.replied, true);
    assert.deepEqual(responses.at(-1).data.allowed_mentions.parse, []);
    return responses.at(-1);
  };
  const category = await select('Music', true);
  assert.equal(category.type, InteractionResponseType.UpdateMessage);
  assert.equal(category.data.embeds[0].title, 'Music');
  assert.equal(category.data.components[0].components[0].custom_id, 'help:section');
  assert.equal(category.data.components[1].components[0].custom_id, 'help:command');
  const detail = await select('music play', true, 'help:command');
  assert.match(detail.data.embeds[0].fields[0].value, /\/music play/);
  const prefix = await select('General', false);
  assert.equal(prefix.type, InteractionResponseType.ChannelMessageWithSource);
  assert.equal(prefix.data.flags, MessageFlags.Ephemeral);
  assert.equal(prefix.data.embeds[0].title, 'General');
});

test('unusually long configured prefixes remain usable without overflowing help fields', async () => {
  const prefix = 'z'.repeat(80);
  const { run, message } = generalFixture(prefix);
  assert.match(fieldValue(await run('help', `${prefix}p`), 'Usage'), /\/music play/);
  assert.match(fieldValue(await message(`${prefix}help ${prefix}fish`), 'Usage'), /\/arcade fish/);
  assert.doesNotMatch((await message('<@bot>')).content, /zzz/);
});
