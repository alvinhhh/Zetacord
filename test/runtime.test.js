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
