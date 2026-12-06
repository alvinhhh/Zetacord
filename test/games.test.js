const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const games = require('../src/games');

const X = '100000000000000001';
const O = '100000000000000002';
const bot = '100000000000000003';
const time = Date.UTC(2026, 11, 6);
let nextId = 0;

function game() {
  const message = { id: String(++nextId), author: { id: bot }, components: [] };
  const replies = [];
  function render(payload) {
    message.content = payload.content;
    message.flags = payload.flags ?? message.flags;
    message.components = (payload.components ?? []).map(row => ({
      components: row.toJSON().components.map(b => ({ customId: b.custom_id, label: b.label, disabled: b.disabled })),
    }));
  }
  async function start(command, extra = {}) {
    const opponent = { id: O, bot: false };
    const i = { user: { id: X }, createdTimestamp: time, channel: { isThread: () => false },
      memberPermissions: { has: () => true }, options: { getUser: () => opponent, getMember: () => opponent },
      reply: async p => { replies.push(p); render(p); }, ...extra };
    await games.commands.find(c => c.data.name === command).execute(i);
  }
  function button(label) {
    return message.components.flatMap(r => r.components).find(b => b.label === label)?.customId;
  }
  function cell(n) {
    return message.components.flatMap(r => r.components)[n].customId;
  }
  async function click(id, user = X, extra = {}) {
    const i = { client: { user: { id: bot } }, user: { id: user }, customId: id, message,
      createdTimestamp: time + 1000, deferUpdate: async () => {}, fetchReply: async () => message,
      editReply: async p => render(p), reply: async p => replies.push(p), followUp: async p => replies.push(p), ...extra };
    assert.equal(await games.component(i), true);
  }
  return { message, replies, start, button, cell, click };
}

test('only the invited opponent can accept, and only the current player can move', async () => {
  const g = game();
  await g.start('tictactoe');
  const accept = g.button('Accept');
  await g.click(accept, X);
  assert.equal(g.replies.at(-1).flags, MessageFlags.Ephemeral);
  assert.match(g.replies.at(-1).content, /invited player/);
  await g.click(accept, O);
  const first = g.cell(0);
  await g.click(first, O);
  assert.match(g.replies.at(-1).content, /other player/);
  await g.click(first, 'spectator');
  assert.match(g.replies.at(-1).content, /invited players/);
  await g.click(first, X);
  await g.click(first, X);
  assert.match(g.replies.at(-1).content, /expired/);
  for (const [n, actor] of [[3,O],[1,X],[4,O],[2,X]]) await g.click(g.cell(n), actor);
  assert.match(g.message.content, new RegExp(X + '> wins'));
  assert.ok(g.message.components.every(r => r.components.every(b => b.disabled)));
});

test('a full board can end in a draw', async () => {
  const g = game();
  await g.start('tictactoe');
  await g.click(g.button('Accept'), O);
  for (const [i, n] of [0,1,2,4,3,5,7,6,8].entries()) await g.click(g.cell(n), i % 2 ? O : X);
  assert.match(g.message.content, /Draw/);
});

test('declining, cancellation and expiry close the invitation', async () => {
  for (const [label, actor, offset, end] of [
    ['Decline', O, 0, /declined/], ['Cancel', X, 0, /canceled/], ['Accept', O, 300000, /expired/],
  ]) {
    const g = game();
    await g.start('tictactoe');
    await g.click(g.button(label), actor, { createdTimestamp: time + offset });
    assert.match(g.message.content, end);
    assert.deepEqual(g.message.components, []);
  }
});

test('concurrent moves on the same message commit once', async () => {
  const g = game();
  await g.start('tictactoe');
  await g.click(g.button('Accept'), O);
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const a = g.click(g.cell(0), X, { fetchReply: async () => { await paused; return g.message; } });
  await g.click(g.cell(1), X);
  assert.match(g.replies.at(-1).content, /being processed/);
  release();
  await a;
  assert.equal(g.message.components.flatMap(r => r.components).filter(b => b.label === 'X').length, 1);
});

test('trivia keeps three distinct questions private and scores each answer once', async () => {
  const g = game();
  await g.start('trivia');
  assert.equal(g.replies[0].flags, MessageFlags.Ephemeral);
  const first = g.cell(0);
  await g.click(first, O);
  assert.match(g.replies.at(-1).content, /own round/);
  const questions = new Set();
  let score = 0;
  for (let round = 0; round < 3; round++) {
    questions.add(g.message.content.split('\n').at(-1));
    const answer = g.cell(0);
    await g.click(answer);
    if (g.message.content.startsWith('Correct')) score++;
    await g.click(answer);
    assert.match(g.replies.at(-1).content, /expired/);
  }
  assert.equal(questions.size, 3);
  assert.ok(g.message.content.includes(`Final score: ${score}/3`));
  assert.deepEqual(g.message.components, []);
});

test('public invitations respect channel permissions, and solo utilities default to private', async () => {
  const g = game();
  await g.start('tictactoe', { memberPermissions: { has: () => false } });
  assert.equal(g.message.flags, MessageFlags.Ephemeral);
  assert.match(g.message.content, /permission/);
  await g.start('roll', { options: { getInteger: k => k === 'sides' ? 8 : 3, getBoolean: () => null } });
  assert.ok(g.message.flags & MessageFlags.Ephemeral);
  assert.match(g.message.content, /3d8 → [1-8] \+ [1-8] \+ [1-8]/);
  await g.start('choose', { options: { getString: () => 'A, A, ', getBoolean: () => true } });
  assert.match(g.message.content, /different options/);
  await g.start('coinflip', { options: { getBoolean: () => true } });
  assert.ok(!(g.message.flags & MessageFlags.Ephemeral));
  assert.match(g.message.content, /^(Heads|Tails)$/);
});

test('a Discord quiz button edits the original ephemeral message through its interaction webhook', async t => {
  const { ButtonInteraction, ClientUser, Guild } = require('discord.js');
  const { buildClient } = require('../index');
  const { loadConfig } = require('../src/config');
  const { commands, features } = require('../src/catalog');
  const { handleInteraction } = require('../src/events');
  const config = loadConfig({ DISCORD_GUILD_ID: '100000000000000010' }, '/nonexistent-zetacord/config.json');
  const client = buildClient(config, ':memory:');
  t.after(() => client.destroy());
  const guild = new Guild(client, { id: config.server.id, name: 'Test' });
  client.guilds.cache.set(guild.id, guild);
  const user = { id: X, username: 'Member', discriminator: '0' };
  const author = { id: bot, username: 'Zetacord', discriminator: '0', bot: true };
  client.user = new ClientUser(client, author);
  const channelId = '100000000000000011';
  let first;
  await commands.get('trivia').execute({ user, createdTimestamp: time, reply: p => { first = p; } });
  const original = {
    id: '100000000000000012', type: 0, author, channel_id: channelId, guild_id: guild.id,
    timestamp: new Date(time).toISOString(), content: first.content, components: first.components.map(r => r.toJSON()),
    flags: first.flags, embeds: [], attachments: [], mentions: [], mention_roles: [],
  };
  const i = new ButtonInteraction(client, {
    id: (BigInt(time - 1420070400000) << 22n).toString(), type: 3, version: 1, application_id: bot, token: 'test',
    entitlements: [], authorizing_integration_owners: { 0: guild.id }, guild_id: guild.id, channel: { id: channelId },
    member: { user, roles: [], permissions: '0' }, message: original,
    data: { component_type: 2, custom_id: original.components[0].components[0].custom_id },
  });
  let updated;
  client.rest.post = async (_route, { body }) => { assert.equal(body.type, 6); };
  client.rest.get = async route => {
    assert.ok(decodeURIComponent(route).endsWith('/messages/@original'));
    return original;
  };
  client.rest.patch = async (route, { body }) => {
    assert.ok(decodeURIComponent(route).endsWith('/messages/@original'));
    updated = body;
    return { ...original, ...JSON.parse(JSON.stringify(body)) };
  };
  await handleInteraction(i, { config, client, commands, features });
  assert.match(updated.content, /Trivia · 2\/3/);
  assert.equal(updated.components[0].components.length, 4);
});
