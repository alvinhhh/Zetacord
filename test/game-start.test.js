const test = require('node:test');
const assert = require('node:assert/strict');
const { ChatInputCommandInteraction, ClientUser, Guild, MessageFlags, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { buildClient } = require('../index');
const { commands, features } = require('../src/catalog');
const { handleInteraction } = require('../src/events');
const { loadConfig } = require('../src/config');

const guildId = '100000000000000001';
const actor = '100000000000000002';
const opponent = '100000000000000003';
const bot = '100000000000000009';
function world(t, channelOptions = {}) {
  const config = loadConfig({ DISCORD_GUILD_ID: guildId }, '/nonexistent-zetacord/config.json');
  const client = buildClient(config, ':memory:');
  t.after(() => client.destroy());
  client.user = new ClientUser(client, { id: bot, username: 'Zetacord', discriminator: '0', bot: true });
  const guild = new Guild(client, { id: guildId, name: 'Game room' });
  client.guilds.cache.set(guildId, guild);
  const permissions = new PermissionsBitField([P.ViewChannel, P.SendMessages, P.SendMessagesInThreads]);
  guild.roles._add({ id: guildId, name: '@everyone', permissions: permissions.bitfield.toString(), position: 0 });
  const channelData = { id: '100000000000000004', guild_id: guildId, type: ChannelType.GuildText, name: 'games', permission_overwrites: [], ...channelOptions };
  let parentData;
  if ([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(channelData.type)) {
    channelData.parent_id = '100000000000000008';
    channelData.owner_id = actor;
    channelData.thread_metadata = { archive_timestamp: new Date().toISOString(), auto_archive_duration: 60, archived: false, locked: false, ...channelOptions.thread_metadata };
    parentData = { id: channelData.parent_id, guild_id: guildId, type: ChannelType.GuildText, name: 'parent', permission_overwrites: [] };
    client.channels._add(parentData, guild);
  }
  const channel = client.channels._add(channelData, guild);
  let sequence = 0;

  const ctx = { config, commands, features, db: client.state, client };
  let received;
  const posts = [], calls = [], byNonce = new Map(), threadMembers = new Set([actor, opponent, bot]);
  const delivery = { failAfterSend: false, failConfirmation: false };
  const response = body => ({ id: String(100000000000000200n + BigInt(posts.length)), type: 0, author: { id: bot, username: 'Zetacord', discriminator: '0', bot: true },
    channel_id: channel.id, guild_id: guildId, timestamp: new Date().toISOString(), content: body.content ?? '', embeds: [], attachments: [], mentions: [], mention_roles: [], components: [], ...JSON.parse(JSON.stringify(body)) });
  client.rest.post = async (route, { body }) => {
    if (/\/interactions\//.test(route)) { calls.push(['ack', body.type, body.data?.flags]); received = body.data; return; }
    assert.equal(route, `/channels/${channel.id}/messages`); calls.push(['send', body]);
    assert.equal(body.enforce_nonce, true); assert.equal(typeof body.nonce, 'string');
    let message = byNonce.get(body.nonce);
    if (!message) { message = response(body); byNonce.set(body.nonce, message); posts.push(message); }
    if (delivery.failAfterSend) { delivery.failAfterSend = false; throw Error('Send response interrupted'); }
    return message;
  };
  client.rest.patch = async (route, { body }) => {
    assert.ok(decodeURIComponent(route).endsWith('/messages/@original')); calls.push(['confirm', body]);
    if (delivery.failConfirmation) throw Error('Confirmation interrupted');
    received = { ...body, flags: MessageFlags.Ephemeral }; return response(received);
  };
  client.rest.get = async route => {
    calls.push(['get', route]);
    if (route === `/channels/${channel.id}`) return channelData;
    if (parentData && route === `/channels/${parentData.id}`) return parentData;
    for (const id of [actor, opponent, bot]) {
      if (route === `/guilds/${guildId}/members/${id}`)
        return { user: { id, username: id === actor ? 'Member' : 'Opponent', discriminator: '0', bot: id === bot }, roles: [], joined_at: new Date().toISOString() };
      if (route === `/channels/${channel.id}/thread-members/${id}`) {
        if (!threadMembers.has(id)) throw Object.assign(Error('Not a thread member'), { code: 10007 });
        return { id: channel.id, user_id: id, join_timestamp: new Date().toISOString(), flags: 0 };
      }
    }
    assert.fail('Unexpected REST GET: ' + route);
  };

  const start = async (game, target, canSend = false, id = String(100000000000000010n + BigInt(++sequence))) => {
    const options = [{ name: 'game', type: 3, value: game }];
    const resolved = { members: {}, users: {} };
    if (target) {
      options.push({ name: 'opponent', type: 6, value: target });
      resolved.users[target] = { id: target, username: 'Opponent', discriminator: '0' };
      resolved.members[target] = { roles: [], joined_at: new Date().toISOString(), permissions: permissions.bitfield.toString() };
    }
    const i = new ChatInputCommandInteraction(client, { id, application_id: actor, token: 'fixture', version: 1,
      entitlements: [], authorizing_integration_owners: { 0: guildId }, type: 2, guild_id: guildId, locale: 'en-US',
      channel: { id: '100000000000000004', type: 0, name: 'games' },
      member: { user: { id: actor, username: 'Member', discriminator: '0' }, roles: [], permissions: canSend ? permissions.bitfield.toString() : '0' },
      data: { id: '100000000000000006', name: 'game', type: 1, resolved, options: [{ type: 1, name: 'start', options }] },
    });
    assert.equal(i.channel, client.channels.cache.get(channel.id) ?? null);
    assert.equal(i.options.getString('game'), game);
    assert.equal(i.options.getUser('opponent')?.id ?? null, target ?? null);
    received = null;
    await handleInteraction(i, ctx);
    assert.ok(received);
    return received;
  };
  return Object.assign(start, { channelData, parentData, channel, guild, client, ctx, posts, calls, threadMembers, delivery });
}

test('the game picker starts solo games privately through Discord interaction dispatch', async t => {
  const start = world(t);
  for (const [game, label] of [['trivia', /Trivia/], ['daily', /daily guess/], ['arcade', /Arcade started/i], ['capsule', /capsule/i]]) {
    const result = await start(game, null, false, game === 'capsule' ? '100000000000000098' : undefined);
    if (game === 'capsule') assert.deepEqual(await start(game, null, false, '100000000000000098'), result);
    assert.equal(result.flags, MessageFlags.Ephemeral);
    assert.match(result.content, label);
  }
  const repeated = await start('capsule');
  assert.match(repeated.content, /^Next capsule:/);
  const duplicateId = '100000000000000099';
  const firstFailure = await start('capsule', null, false, duplicateId);
  assert.deepEqual(await start('capsule', null, false, duplicateId), firstFailure);

});

test('the game picker validates opponents and channel permission before posting an invitation', async t => {
  const start = world(t);
  for (const [game, who, permitted] of [
    ['tictactoe', null, true], ['tictactoe', actor, true], ['tictactoe', opponent, false],
    ['daily', opponent, true], ['unknown', null, true],
  ]) {
    const result = await start(game, who, permitted);
    assert.equal(result.flags, MessageFlags.Ephemeral);
    assert.equal(result.components?.length || 0, 0);
  }
  const confirmation = await start('tictactoe', opponent, true);
  assert.equal(confirmation.flags, MessageFlags.Ephemeral); assert.match(confirmation.content, /Invitation: https/);
  const invite = start.posts.at(-1);
  assert.deepEqual(invite.allowed_mentions.users, [opponent]);
  assert.equal(invite.components[0].components.length, 3);
});

test('SDK launcher rejects uncached channels and fresh opponent permission overwrites', async t => {
  const missing = world(t); missing.client.channels.cache.delete(missing.channel.id); missing.guild.channels.cache.delete(missing.channel.id);
  assert.match((await missing('tictactoe', opponent, true)).content, /permission/);
  const denied = world(t); denied.channelData.permission_overwrites = [{ id: opponent, type: 1, allow: '0', deny: P.ViewChannel.toString() }];
  const result = await denied('tictactoe', opponent, true); assert.equal(result.flags, MessageFlags.Ephemeral); assert.match(result.content, /permission/);
});
test('SDK launcher denies locked/archived threads and accepts an active thread with correct permissions', async t => {
  for (const condition of ['locked', 'archived']) {
    const start = world(t, { type: ChannelType.PublicThread, thread_metadata: { [condition]: true } });
    const result = await start('tictactoe', opponent, true); assert.equal(result.flags, MessageFlags.Ephemeral); assert.match(result.content, /permission/);
  }
  const start = world(t, { type: ChannelType.PublicThread });
  const result = await start('tictactoe', opponent, true); assert.match(result.content, /Invitation: https/); assert.equal(start.posts.at(-1).components[0].components.length, 3);
});

test('SDK public invitation acknowledges privately before any access REST call and pings only the opponent', async t => {
  const start = world(t), id = '100000000000000123';
  const result = await start('tictactoe', opponent, true, id);
  assert.deepEqual(start.calls[0], ['ack', 5, MessageFlags.Ephemeral]);
  const posted = start.posts[0]; assert.equal(posted.nonce, id); assert.equal(posted.enforce_nonce, true);
  assert.deepEqual(posted.allowed_mentions, { parse: [], users: [opponent] });
  assert.equal((posted.flags ?? 0) & MessageFlags.Ephemeral, 0);
  assert.equal(result.flags, MessageFlags.Ephemeral); assert.match(result.content, new RegExp(posted.id));
});
test('SDK public invitation refuses fresh bot permissions and refreshes parent thread overwrites', async t => {
  const denied = world(t); denied.channelData.permission_overwrites = [{ id: bot, type: 1, allow: '0', deny: P.SendMessages.toString() }];
  assert.match((await denied('tictactoe', opponent, true)).content, /permission/); assert.equal(denied.posts.length, 0);
  const thread = world(t, { type: ChannelType.PublicThread });
  assert.equal(thread.channel.parent.permissionOverwrites.cache.size, 0);
  thread.parentData.permission_overwrites = [{ id: opponent, type: 1, allow: '0', deny: P.ViewChannel.toString() }];
  assert.match((await thread('tictactoe', opponent, true)).content, /permission/); assert.equal(thread.posts.length, 0);
  assert.ok(thread.calls.some(call => call[0] === 'get' && call[1] === `/channels/${thread.parentData.id}`));
});
test('SDK private thread access fetches each actual thread member and fails closed for an uninvited opponent', async t => {
  const denied = world(t, { type: ChannelType.PrivateThread }); denied.threadMembers.delete(opponent);
  assert.match((await denied('tictactoe', opponent, true)).content, /permission/); assert.equal(denied.posts.length, 0);
  assert.ok(denied.calls.some(call => call[0] === 'get' && call[1] === `/channels/${denied.channel.id}/thread-members/${opponent}`));
  const accepted = world(t, { type: ChannelType.PrivateThread });
  assert.match((await accepted('tictactoe', opponent, true)).content, /Invitation: https/); assert.equal(accepted.posts.length, 1);
  for (const id of [actor, opponent, bot]) assert.ok(accepted.calls.some(call => call[0] === 'get' && call[1] === `/channels/${accepted.channel.id}/thread-members/${id}`));
});
test('SDK public invitation nonce recovers an ambiguous send without another public board', async t => {
  const start = world(t), id = '100000000000000124'; start.delivery.failAfterSend = true;
  const uncertain = await start('tictactoe', opponent, true, id);
  assert.equal(uncertain.flags, MessageFlags.Ephemeral); assert.match(uncertain.content, /could not be confirmed.*Check this channel/);
  assert.equal(start.posts.length, 1);
  const recovered = await start('tictactoe', opponent, true, id);
  assert.match(recovered.content, /Invitation: https/); assert.equal(start.posts.length, 1);
});

test('picker explains missing, invalid and unnecessary opponent inputs before dispatching a game', async t => {
  const start = world(t);
  for (const game of ['tictactoe', 'connect4', 'battleship']) {
    assert.match((await start(game)).content, /another server member.*opponent/);
    assert.match((await start(game, actor)).content, /another server member/);
  }
  assert.match((await start('trivia', opponent)).content, /Clear .*opponent/);
  assert.match((await start('unknown')).content, /\/game start.*Trivia/);
  assert.equal(start.posts.length, 0);
  assert.ok(start.calls.every(([type]) => type === 'ack'));
  const puzzle = await start('daily');
  assert.match(puzzle.embeds[0].title, /Daily scramble/);
  assert.equal(start.ctx.db.prepare('SELECT COUNT(*) AS n FROM daily_scramble_progress').get().n, 0);
});

test('SDK adventure buttons advance the original ephemeral response through the configured dispatcher', async t => {
  const { ButtonInteraction } = require('discord.js');
  const start = world(t), { client, ctx, channel } = start;
  const author = { id: bot, username: 'Zetacord', discriminator: '0', bot: true };
  const member = { user: { id: actor, username: 'Member', discriminator: '0' }, roles: [], permissions: '0' };
  const base = { application_id: bot, token: 'fixture', version: 1, entitlements: [],
    authorizing_integration_owners: { 0: guildId }, guild_id: guildId, locale: 'en-US',
    channel: { id: channel.id, type: 0, name: 'games' }, member };
  const history = [];
  client.rest.post = async (route, { body }) => {
    assert.match(route, /\/interactions\//);
    history.push(JSON.parse(JSON.stringify(body)));
  };
  const invocation = new ChatInputCommandInteraction(client, { ...base, type: 2, id: '100000000000000701',
    data: { name: 'arcade', id: '100000000000000700', type: 1, options: [{ type: 1, name: 'adventure', options: [] }] } });
  await handleInteraction(invocation, ctx);
  const initial = history[0].data;
  assert.equal(initial.flags, MessageFlags.Ephemeral);
  assert.match(initial.content, /1\/3/);
  let message = { ...initial, id: '100000000000000702', type: 0, author, channel_id: channel.id,
    guild_id: guildId, timestamp: new Date().toISOString(), attachments: [], mentions: [], mention_roles: [] };
  for (const [index, route] of ['woods', 'help', 'climb'].entries()) {
    const chosen = message.components[0].components.find(b => b.custom_id.endsWith(':' + route));
    assert.equal(chosen.disabled, false);
    const interaction = new ButtonInteraction(client, { ...base, type: 3, id: String(100000000000000703n + BigInt(index)),
      message, data: { component_type: 2, custom_id: chosen.custom_id } });
    await handleInteraction(interaction, ctx);
    const update = history.at(-1);
    assert.equal(update.type, 7, JSON.stringify(update.data));
    assert.deepEqual(update.data.allowed_mentions.parse, []);
    message = { ...message, ...update.data };
  }
  assert.match(message.content, /Journey complete/);
  assert.equal(message.flags, MessageFlags.Ephemeral);
  assert.deepEqual(message.components, []);
  assert.equal(ctx.db.prepare('SELECT adventures_completed FROM arcade_players').get().adventures_completed, 1);
});
