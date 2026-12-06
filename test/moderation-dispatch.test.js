'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  Guild,
  ClientUser,
  ChatInputCommandInteraction,
  MessageFlags,
  PermissionFlagsBits: P,
} = require('discord.js');
const { loadConfig } = require('../src/config');
const { buildClient } = require('../index');
const { handleInteraction } = require('../src/events');
const { features, commands } = require('../src/catalog');

test('Discord slash dispatch previews, applies, deduplicates and looks up a ban privately', async (t) => {
  const guildId = '200000000000000001',
    channelId = '200000000000000002';
  const botId = '200000000000000003',
    actorId = '200000000000000004',
    targetId = '200000000000000005';
  const staffRole = '200000000000000006',
    botRole = '200000000000000007';
  const config = loadConfig({ DISCORD_GUILD_ID: guildId }, '/nonexistent-zetacord/config.json');
  const client = buildClient(config, ':memory:');
  t.after(() => client.destroy());
  const role = (id, position, permissions) => ({
    id,
    name: id,
    position,
    permissions: String(permissions),
    color: 0,
    hoist: false,
    managed: false,
    mentionable: false,
  });
  const user = (id, bot = false) => ({
    id,
    username: bot ? 'Zetacord' : 'Member' + id.slice(-1),
    discriminator: '0',
    bot,
  });
  const roleData = [
    role(guildId, 0, 0n),
    role(staffRole, 5, P.BanMembers),
    role(botRole, 10, P.BanMembers),
  ];
  const guild = new Guild(client, {
    id: guildId,
    name: 'Test server',
    owner_id: '200000000000000009',
    roles: roleData,
  });
  client.guilds.cache.set(guildId, guild);
  client.user = new ClientUser(client, user(botId, true));
  const member = (id) => ({
    user: user(id, id === botId),
    roles: id === actorId ? [staffRole] : id === botId ? [botRole] : [],
    joined_at: '2026-01-01T00:00:00.000Z',
    deaf: false,
    mute: false,
    flags: 0,
  });
  const reads = [],
    bans = [],
    replies = [],
    defers = [],
    cases = [];
  client.rest.get = async (path) => {
    reads.push(path);
    if (path === `/guilds/${guildId}/roles`) return roleData;
    const id = path.split('/').at(-1);
    if (path === `/guilds/${guildId}/bans/${targetId}`)
      return { user: user(targetId), reason: 'Case reason' };
    assert.ok([actorId, botId, targetId].includes(id));
    assert.equal(path, `/guilds/${guildId}/members/${id}`);
    return member(id);
  };
  client.rest.post = async (_path, { body }) => {
    defers.push(body);
  };
  client.rest.put = async (path, options) => {
    bans.push({ path, ...options });
  };
  client.rest.patch = async (path, { body }) => {
    assert.ok(decodeURIComponent(path).endsWith('/messages/@original'));
    replies.push(body);
    return {
      id: '200000000000000020',
      channel_id: channelId,
      guild_id: guildId,
      author: user(botId, true),
      type: 0,
      flags: 64,
      timestamp: new Date().toISOString(),
      embeds: [],
      mentions: [],
      mention_roles: [],
      attachments: [],
      content: body.content,
    };
  };
  const ctx = {
    client,
    config,
    features,
    commands,
    db: client.state,
    moderationStore: { append: async (record) => cases.push(record) },
  };
  const base = BigInt(Date.now() - 1420070400000) << 22n;
  async function dispatch(name, nonce, preview = false) {
    const options =
      name === 'baninfo'
        ? [{ name: 'user-id', type: 3, value: targetId }]
        : [
            { name: 'user', type: 6, value: targetId },
            { name: 'reason', type: 3, value: 'Case reason' },
            { name: 'preview', type: 5, value: preview },
          ];
    const i = new ChatInputCommandInteraction(client, {
      id: String(base + BigInt(nonce)),
      application_id: botId,
      token: 'fixture',
      version: 1,
      entitlements: [],
      authorizing_integration_owners: { 0: guildId },
      type: 2,
      guild_id: guildId,
      locale: 'en-US',
      channel: { id: channelId, type: 0, name: 'staff' },
      member: { ...member(actorId), permissions: String(P.BanMembers) },
      data: {
        id: '200000000000000010',
        name,
        type: 1,
        options,
        resolved: { users: { [targetId]: user(targetId) }, members: { [targetId]: member(targetId) } },
      },
    });
    await handleInteraction(i, ctx);
    assert.equal(defers.at(-1).data.flags, MessageFlags.Ephemeral);
    return replies.at(-1).content;
  }
  assert.match(await dispatch('ban', 1, true), /Preview/);
  assert.equal(bans.length, 0);
  assert.equal(cases.length, 0);
  assert.match(await dispatch('ban', 2), /^Banned/);
  assert.match(await dispatch('ban', 2), /already received/);
  assert.equal(bans.length, 1);
  assert.equal(bans[0].path, `/guilds/${guildId}/bans/${targetId}`);
  assert.equal(bans[0].body.delete_message_seconds, 0);
  assert.equal(cases.length, 1);
  assert.match(await dispatch('baninfo', 3), /Case reason/);
  assert.deepEqual(reads.slice(-1), [`/guilds/${guildId}/bans/${targetId}`]);
  roleData[1] = role(staffRole, 5, 0n);
  assert.match(await dispatch('ban', 4), /permission/);
  assert.equal(bans.length, 1);
});
