const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags, ComponentType, ChannelType, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const games = require('../src/games');

const X = '100000000000000001';
const O = '100000000000000002';
const bot = '100000000000000003';
const time = Date.UTC(2026, 11, 6);
let nextId = 0;

function game() {
  const message = { id: String(++nextId), author: { id: bot, bot: true }, components: [] };
  const replies = [], posts = [], activity = [], denied = new Set(), threadMembers = new Set([X, O, bot]);
  const permissions = new PermissionsBitField([P.ViewChannel, P.SendMessages, P.SendMessagesInThreads]);
  const members = new Map([X, O, bot].map(id => [id, { id, user: { id, bot: id === bot } }]));
  const guild = { id: '100000000000000010' };
  const channel = { id: '100000000000000011', guildId: guild.id, type: ChannelType.GuildText,
    isThread() { return [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(this.type); },
    parentId: '100000000000000012', members: { async fetch({ member, force }) { assert.equal(force, true); return threadMembers.has(member) ? { id: member } : null; } },
    permissionsFor(member) { return denied.has(member.id) ? new PermissionsBitField() : permissions; },
    async send(payload) { activity.push('send'); posts.push(payload); render(payload); return { id: message.id }; } };
  guild.channels = { async fetch(id, options) { assert.equal(options.force, true); activity.push('channel'); if (id === channel.parentId) return { id, guildId: guild.id }; assert.equal(id, channel.id); return channel; } };
  guild.members = { async fetch({ user, force }) { assert.equal(force, true); activity.push('member:' + user); return members.get(user); }, async fetchMe({ force }) { assert.equal(force, true); activity.push('bot'); return members.get(bot); } };

  function render(payload) {
    message.content = payload.content;
    message.flags = payload.flags ?? message.flags;
    message.components = (payload.components ?? []).map(row => ({
      type: row.toJSON().type, components: row.toJSON().components.map(b => ({ type: b.type, customId: b.custom_id, label: b.label, disabled: b.disabled })),
    }));
  }
  async function start(command, extra = {}) {
    const opponent = { id: O, bot: false }, before = posts.length;
    const i = { id: String(100000000000000100n + BigInt(++nextId)), user: { id: X }, createdTimestamp: time, guild, guildId: guild.id, channel, channelId: channel.id,
      memberPermissions: permissions, options: { getUser: () => opponent, getMember: () => opponent },
      reply: async p => { replies.push(p); render(p); },
      deferReply: async p => { activity.push('deferReply'); replies.push(p); },
      editReply: async p => { replies.push({ ...p, flags: MessageFlags.Ephemeral }); if (posts.length === before) render({ ...p, flags: MessageFlags.Ephemeral }); }, ...extra };
    await games.commands.find(c => c.data.name === command).execute(i);
  }
  function button(label) {
    return message.components.flatMap(r => r.components).find(b => b.label === label)?.customId;
  }
  function cell(n) {
    return message.components.flatMap(r => r.components)[n].customId;
  }
  function control(id, user = X, extra = {}) {
    return { client: { user: { id: bot } }, user: { id: user }, customId: id, message, guild, guildId: guild.id, channel, channelId: channel.id,
      isButton: () => true, componentType: ComponentType.Button, memberPermissions: permissions,
      createdTimestamp: time + 1000, deferUpdate: async () => { activity.push('defer'); }, fetchReply: async () => { activity.push('fetch'); return message; },
      editReply: async p => { activity.push('edit'); render(p); }, reply: async p => replies.push(p), followUp: async p => replies.push(p), ...extra };
  }
  async function click(id, user = X, extra = {}) { assert.equal(await games.component(control(id, user, extra)), true); }
  return { message, replies, posts, start, button, cell, click, control, channel, guild, denied, activity, render, threadMembers };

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
  await g.start('tictactoe', { memberPermissions: new PermissionsBitField() });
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

test('every reachable tic-tac-toe position offers exactly its legal next moves', () => {
  const { move, outcome } = require('../src/games/tictactoe');
  const positions = new Set();
  function visit(board, turn) {
    if (positions.has(board)) return;
    positions.add(board);
    if (outcome(board)) return;
    const mark = turn === X ? 'x' : 'o';
    for (let index = 0; index < 9; index++) {
      const fields = [X, O, '2000000000', board, String(index)];
      const next = move({ user: { id: turn } }, fields, 1000);
      if (board[index] !== '-') {
        assert.match(next.error, /empty square/);
        continue;
      }
      const expected = board.slice(0, index) + mark + board.slice(index + 1);
      const buttons = next.components.flatMap(row => row.toJSON().components);
      assert.equal(buttons.length, 9);
      for (const [cell, button] of buttons.entries()) {
        assert.equal(button.custom_id, `ttt:${X}:${O}:2000000000:${expected}:${cell}`);
        assert.ok(button.custom_id.length <= 100);
        assert.equal(button.disabled, Boolean(outcome(expected)) || expected[cell] !== '-');
      }
      visit(expected, turn === X ? O : X);
    }
  }
  visit('---------', X);
  assert.equal(positions.size, 5478);
});

test('invalid stored quiz and board fields cannot advance an interaction', () => {
  const trivia = require('../src/games/trivia');
  const ttt = require('../src/games/tictactoe');
  const actor = { user: { id: X } };
  const quiz = [X, '123456abcdef', '2000000000', '1', '0', '0'];
  for (const [index, value] of [[1, 'old'], [2, 'NaN'], [3, '-1'], [3, '3'], [4, '2'], [5, '4']]) {
    const fields = [...quiz]; fields[index] = value;
    assert.ok(trivia.move(actor, fields, 1000).error);
  }
  assert.ok(trivia.move(actor, [...quiz, 'extra'], 1000).error);
  for (const b of ['oo-------', 'xxx---x--']) assert.ok(ttt.move(actor, [X,O,'2000000000',b,'8'], 1000).error);
  assert.ok(ttt.move(actor, [X,X,'2000000000','invite','accept'], 1000).error);
  assert.ok(ttt.move(actor, [X,O,'invalid','invite','cancel'], 1000).error);
});

test('a failed board edit releases the message lock and preserves its turn', async () => {
  const g = game();
  await g.start('tictactoe');
  const accept = g.button('Accept');
  await assert.rejects(g.click(accept, O, { editReply: async () => { throw Error('Delivery interrupted'); } }), /interrupted/);
  assert.equal(g.button('Accept'), accept);
  await g.click(accept, O);
  assert.equal(g.message.components.length, 3);
});

test('dice outside the supported range return a private validation message', async () => {
  const g = game();
  for (const [sides, count] of [[6, -1], [1001, 1], [6, 21], [2, 1.5]]) {
    await g.start('roll', { options: { getInteger: key => key === 'sides' ? sides : count, getBoolean: () => true } });
    assert.equal(g.message.flags, MessageFlags.Ephemeral);
    assert.match(g.message.content, /1 to 20/);
  }
});

test('game controls reject modal/select interactions without acknowledging or reading a board', async () => {
  const g = game(); await g.start('trivia'); g.activity.length = 0;
  for (const extra of [{ isButton: () => false, componentType: ComponentType.StringSelect }, { isButton: () => false, componentType: undefined }, { isButton: undefined }]) {
    const i = g.control(g.cell(0), X, { ...extra, reply: async () => assert.fail('Non-button was acknowledged') });
    assert.equal(await games.component(i), false);
  }
  assert.equal(g.activity.length, 0);
});
test('missing, malformed and V2 message layouts fail closed without board REST calls', async () => {
  const g = game(); await g.start('trivia'); g.activity.length = 0; const id = g.cell(0);
  for (const message of [null, {}, { ...g.message, author: { id: bot, bot: false } }, { ...g.message, author: { id: O, bot: true } },
    { ...g.message, components: undefined }, { ...g.message, components: [null, { type: ComponentType.TextDisplay, content: 'Quiz' }] },
    { ...g.message, components: [{ type: ComponentType.ActionRow, components: null }] },
    { ...g.message, components: [{ type: ComponentType.ActionRow, components: [{ type: ComponentType.StringSelect, customId: id }] }] }]) {
    await g.click(id, X, { message }); assert.match(g.replies.at(-1).content, /expired/);
  }
  assert.equal(g.activity.length, 0);
});
test('spectators and wrong-turn players never defer or fetch while a legitimate move waits', async () => {
  const g = game(); await g.start('tictactoe'); await g.click(g.button('Accept'), O);
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), fetching = new Promise(resolve => { entered = resolve; });
  const move = g.click(g.cell(0), X, { fetchReply: async () => { entered(); await waiting; return g.message; } });
  await fetching; const before = [...g.activity];
  try {
    await g.click(g.cell(1), O); assert.match(g.replies.at(-1).content, /other player/);
    await g.click(g.cell(1), 'spectator'); assert.match(g.replies.at(-1).content, /invited players/);
    assert.deepEqual(g.activity, before);
  } finally { release(); await move; }
});
test('a blocked private rejection cannot lock a legitimate player out of the board', async () => {
  const g = game(); await g.start('tictactoe'); await g.click(g.button('Accept'), O);
  let release, entered; const waiting = new Promise(resolve => { release = resolve; }), replying = new Promise(resolve => { entered = resolve; });
  const denied = g.click(g.cell(0), 'spectator', { reply: async () => { entered(); await waiting; } });
  await replying;
  try { await g.click(g.cell(0), X); assert.equal(g.message.components[0].components[0].label, 'X'); }
  finally { release(); await denied; }
});
test('the message mutex is released before a nonmutating follow-up is delivered', async () => {
  const g = game(); await g.start('tictactoe'); const accept = g.button('Accept');
  let release, entered; const waiting = new Promise(resolve => { release = resolve; }), replying = new Promise(resolve => { entered = resolve; });
  const denied = g.click(accept, O, { fetchReply: async () => ({ ...g.message, components: [] }), followUp: async () => { entered(); await waiting; } });
  await replying;
  try { await g.click(accept, O); assert.equal(g.message.components.length, 3); }
  finally { release(); await denied; }
});
test('public games and shared utilities fail closed with a missing channel or archived/locked thread', async () => {
  for (const condition of ['missing', 'locked', 'archived']) {
    const g = game(); if (condition !== 'missing') { g.channel.type = ChannelType.PublicThread; g.channel[condition] = true; }
    const extra = condition === 'missing' ? { channel: null } : {};
    await g.start('tictactoe', extra); assert.match(g.message.content, /permission/); assert.ok(g.message.flags & MessageFlags.Ephemeral);
    await g.start('coinflip', { ...extra, options: { getBoolean: () => true } }); assert.match(g.message.content, /permission/);
  }
});
test('fresh actor/opponent access and active thread state are required before every move', async () => {
  for (const denied of [X, O, 'missing', 'locked', 'archived', 'private-member']) {
    const g = game(); await g.start('tictactoe'); const accept = g.button('Accept'), before = g.message.content;
    if ([X, O].includes(denied)) g.denied.add(denied);
    if (['locked', 'archived'].includes(denied)) { g.channel.type = ChannelType.PublicThread; g.channel[denied] = true; }
    if (denied === 'private-member') { g.channel.type = ChannelType.PrivateThread; g.threadMembers.delete(X); }
    await g.click(accept, O, denied === 'missing' ? { channel: null } : {});
    assert.match(g.replies.at(-1).content, /permission/); assert.equal(g.message.content, before);
    assert.ok(!g.activity.includes('edit'));
  }
});
test('thread launches require Send Messages in Threads rather than ordinary Send Messages', async () => {
  const g = game(); g.channel.type = ChannelType.PublicThread;
  await g.start('tictactoe', { memberPermissions: new PermissionsBitField([P.ViewChannel, P.SendMessages]) }); assert.match(g.message.content, /permission/);
  await g.start('tictactoe', { memberPermissions: new PermissionsBitField([P.ViewChannel, P.SendMessagesInThreads]) }); assert.match(g.message.content, /invited you/);
});
test('choose escapes links, headings, subtext and lists while ignoring invisible-only choices', async () => {
  const samples = [['[label](https://example.org)', '\\[label](https://example.org)'], ['# Heading', '\\# Heading'], ['-# Small text', '\\-# Small text'], ['- Item', '\\- Item'], ['1. Item', '1\\. Item']];
  for (const [text, escaped] of samples) {
    const g = game(); await g.start('choose', { options: { getBoolean: () => false, getString: () => `${text}, ${text}\n` } });
    assert.match(g.message.content, /different options/);
    // Either option is chosen, and both include the same markdown marker.
    await g.start('choose', { options: { getBoolean: () => false, getString: () => `${text}, ${text} again` } });
    assert.ok(g.message.content.startsWith(escaped));
  }
  const g = game();
  await g.start('choose', { options: { getBoolean: () => false, getString: () => '\u200b, \u2060, \ufe0f, \u200d, Visible' } });
  assert.match(g.message.content, /different options/);
  for (let n = 0; n < 4; n++) {
    await g.start('choose', { options: { getBoolean: () => false, getString: () => '👩‍💻, 🏳️‍🌈' } });
    assert.ok(['👩‍💻', '🏳️‍🌈'].includes(g.message.content));
  }
});
test('invitation, active board and quiz expire at their exact deadlines and retain visible clocks', () => {
  const ttt = require('../src/games/tictactoe'), trivia = require('../src/games/trivia');
  const actor = { user: { id: X } }, invited = { user: { id: O } }, end = 2000000000;
  const accepted = ttt.move(invited, [X, O, String(end), 'invite', 'accept'], end - 1);
  const fields = accepted.components[0].toJSON().components[0].custom_id.split(':').slice(1);
  assert.equal(Number(fields[2]), end - 1 + 900); assert.match(accepted.content, new RegExp(`<t:${fields[2]}:R>`));
  assert.match(ttt.move(invited, [X, O, String(end), 'invite', 'accept'], end).content, /expired/);
  assert.ok(ttt.move(actor, [X, O, String(end), '---------', '0'], end - 1).components.length);
  assert.deepEqual(ttt.move(actor, [X, O, String(end), '---------', '0'], end).components, []);
  const quiz = [X, '123456abcdef', String(end), '0', '0', '0'];
  assert.match(trivia.display(X, quiz[1], end, 0, 0).content.split('\n')[0], new RegExp(`<t:${end}:R>`));
  assert.equal(trivia.display(X, quiz[1], end, 0, 0).content.split('\n').length, 2);
  assert.ok(trivia.move(actor, quiz, end - 1).components.length); assert.deepEqual(trivia.move(actor, quiz, end).components, []);
});
test('nonfinite timestamps and unknown actions cannot advance or close games', async () => {
  const ttt = require('../src/games/tictactoe'), trivia = require('../src/games/trivia'), actor = { user: { id: X } };
  for (const now of [NaN, Infinity, -Infinity, -1, 1.5]) {
    assert.ok(ttt.move(actor, [X, O, '2000000000', '---------', '0'], now).error);
    assert.ok(trivia.move(actor, [X, '123456abcdef', '2000000000', '0', '0', '0'], now).error);
  }
  for (const now of [1000, 2000000000]) {
    assert.ok(ttt.move(actor, [X, O, '2000000000', 'invite', 'unknown'], now).error);
    assert.ok(ttt.move(actor, [X, O, '2000000000', '---------', 'unknown'], now).error);
  }
  for (const command of ['trivia', 'tictactoe']) {
    const g = game(); await g.start(command, { createdTimestamp: NaN }); assert.match(g.message.content, /out of date/); assert.equal(g.message.components.length, 0);
  }
});
test('trivia hash shuffling preserves every value after crossing the 32-byte digest boundary', () => {
  const { shuffle } = require('../src/games/trivia');
  for (const length of [32, 33, 64, 100]) {
    const values = Array.from({ length }, (_, n) => n), shuffled = shuffle(values, 'rollover');
    assert.equal(shuffled.length, length); assert.deepEqual([...shuffled].sort((a, b) => a - b), values); assert.deepEqual(shuffle(values, 'rollover'), shuffled);
    assert.ok(!Object.hasOwn(shuffled, 'NaN'));
  }
});
test('a reloaded game module can continue controls stored on an existing board', async () => {
  const g = game(); await g.start('trivia'); await g.click(g.cell(0));
  const path = require.resolve('../src/games'); delete require.cache[path]; const restarted = require('../src/games');
  assert.equal(await restarted.component(g.control(g.cell(0))), true); assert.match(g.message.content, /Trivia · 3\/3/);
});
test('all game command definitions match the configured-server dispatcher DM restriction', () => {
  assert.ok(games.commands.every(command => command.data.toJSON().dm_permission === false));
});

test('shared utilities defer privately, validate bot access and publish with an enforced interaction nonce', async () => {
  const g = game(); await g.start('coinflip', { options: { getBoolean: () => true } });
  assert.equal(g.activity[0], 'deferReply'); assert.equal(g.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(g.posts.length, 1); assert.equal(g.posts[0].enforceNonce, true); assert.match(g.posts[0].nonce, /^\d{17,20}$/);
  assert.deepEqual(g.posts[0].allowedMentions, { parse: [] }); assert.equal(g.posts[0].flags & MessageFlags.Ephemeral, 0);
  assert.match(g.replies.at(-1).content, /Result: https/); assert.equal(g.replies.at(-1).flags, MessageFlags.Ephemeral);
  const denied = game(); denied.denied.add(bot); await denied.start('coinflip', { options: { getBoolean: () => true } });
  assert.equal(denied.posts.length, 0); assert.match(denied.replies.at(-1).content, /permission/);
});
test('public success followed by a confirmation failure reports the delivered post truthfully', async () => {
  const g = game();
  await assert.rejects(g.start('tictactoe', { editReply: async () => { throw Error('private webhook unavailable'); } }), error => {
    assert.equal(error.expose, true); assert.match(error.message, /post was delivered: https.*private confirmation could not be delivered/); return true;
  });
  assert.equal(g.posts.length, 1); assert.deepEqual(g.posts[0].allowedMentions.users, [O]);
});

test('trivia explains each answer and recovers every possible streak without changing quiz controls', () => {
  const trivia = require('../src/games/trivia');
  const end = 2_000_000_000, seed = '012345abcdef';
  for (let pattern = 0; pattern < 8; pattern++) {
    let message = trivia.display(X, seed, end, 0, 0), score = 0, streak = 0;
    const questions = new Set();
    for (let round = 0; round < 3; round++) {
      const buttons = message.components[0].toJSON().components;
      assert.equal(buttons.length, 4);
      questions.add(message.embeds[0].title);
      const won = Boolean(pattern & (1 << round));
      const outcomes = buttons.map((button, index) => {
        assert.equal(button.custom_id, `quiz:${X}:${seed}:${end}:${round}:${score}:${index}`);
        const fields = button.custom_id.split(':').slice(1);
        return trivia.move({ user: { id: X }, message }, fields, end - 10);
      });
      assert.equal(outcomes.filter(result => result.content.startsWith('Correct')).length, 1);
      message = outcomes.find(result => result.content.startsWith('Correct') === won);
      score += Number(won); streak = won ? streak + 1 : 0;
      assert.match(message.content, new RegExp(`Streak ${streak}`));
      assert.deepEqual(message.allowedMentions, { parse: [] });
      if (!won) assert.match(message.content, /You chose/);
      if (round < 2) assert.match(message.embeds[0].footer.text, /Previous answer · .{12,}/);
      else assert.ok(message.embeds[0].description.length >= 12);
    }
    assert.equal(questions.size, 3);
    assert.match(message.content, new RegExp(`Final score: ${score}/3`));
    assert.deepEqual(message.components, []);
  }
});

test('every trivia question has a nonempty explanation and expiration clears the prior card', () => {
  const trivia = require('../src/games/trivia');
  const seen = new Set(), end = 2_000_000_000;
  for (let n = 0; n < 500 && seen.size < 15; n++) {
    const seed = n.toString(16).padStart(12, '0');
    const prompt = trivia.display(X, seed, end, 0, 0);
    const fields = prompt.components[0].toJSON().components[0].custom_id.split(':').slice(1);
    const user = { user: { id: X } };
    const answer = trivia.move(user, fields, end - 1);
    seen.add(prompt.embeds[0].title);
    assert.match(answer.embeds[0].footer.text, /Previous answer · .{12,}/);
    assert.deepEqual(trivia.move(user, fields, end).embeds, []);
  }
  assert.equal(seen.size, 15);
});

test('tic-tac-toe names the current mark, records coordinates and highlights the winning line without a running clock', () => {
  const ttt = require('../src/games/tictactoe');
  const move = (board, cell) => ttt.move({ user: { id: X } }, [X, O, '2000000000', board, cell], 100);
  const first = move('---------', '0');
  assert.match(first.content, /O to move.*\nLast move · X at A1/);
  const won = move('xo--xo---', '8');
  assert.match(won.content, /Game over/);
  assert.match(won.content, /wins! .*A1 → B2 → C3/);
  assert.doesNotMatch(won.content, /Ends <t:/);
  const buttons = won.components.flatMap(row => row.toJSON().components);
  assert.ok(buttons.every(b => b.disabled));
  assert.deepEqual(buttons.filter(b => b.style === 3).map(b => b.custom_id.split(':').at(-1)), ['0','4','8']);
});

test('configured game shortcuts explain arguments, normalize spot names and keep public posts quiet and retry-safe', async () => {
  const shortcuts = require('../src/game-shortcuts'), posts = [], calls = [];
  let perms = new PermissionsBitField();
  const message = { id: X, author: { id: O }, guild: { members: { me: { id: bot } } }, guildId: 'g', member: { id: O },
    channel: { permissionsFor: () => perms, send: async p => posts.push(p) } };
  const command = { execute(i) {
    calls.push([i.id, i.options.getSubcommand(), i.options.getString('location'), i.options.getString('pool')]);
    return i.reply({ content: 'Catch', flags: 64, embeds: [{ title: 'Pond', fields: [{ name: 'Value', value: '6 coins' }] }] });
  } };
  const context = { config: { client: { prefix: 'zz!' } }, commands: new Map([['arcade', command], ['collection', command]]) };
  const run = content => shortcuts.textCommand({ ...message, content }, context);
  assert.equal(await run('!fish'), false);
  await run('zz!fish <@12345>'); assert.match(posts.at(-1).content, /zz!fish pond/);
  assert.doesNotMatch(posts.at(-1).content, /12345/);
  await run('zz!adventure other'); assert.match(posts.at(-1).content, /zz!adventure <choice>/);
  await run('zz!wa other'); assert.match(posts.at(-1).content, /without arguments.*\/collection roll pool:anime/);
  assert.equal(calls.length, 0);
  await run('zz!FISH Reed POND');
  assert.deepEqual(calls[0], [X, 'fish', 'pond', null]);
  assert.match(posts.at(-1).content, /Pond.*\n.*6 coins/);
  assert.equal(posts.at(-1).embeds, undefined);
  perms = new PermissionsBitField(P.EmbedLinks);
  await run('zz!wg'); assert.deepEqual(calls[1], [X, 'roll', null, 'game']);
  assert.equal(posts.at(-1).embeds[0].title, 'Pond');
  for (const post of posts) {
    assert.equal(post.flags, undefined); assert.deepEqual(post.allowedMentions, { parse: [] });
    assert.equal(post.nonce, X); assert.equal(post.enforceNonce, true);
  }
});

test('public shortcut cards omit private inventory, wallet and essence totals while slash replies keep them', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const arcade = require('../src/arcade'), creatures = require('../src/creatures'), shortcuts = require('../src/game-shortcuts');
  arcade.init(db); creatures.init(db);
  const context = { db, commands: new Map([['arcade', arcade.commands[0]], ['creature', creatures.commands[0]]]),
    config: { server: { id: O }, client: { prefix: '!' } } };
  const posts = [], message = { author: { id: X }, guildId: O, member: { id: X },
    channel: { permissionsFor: () => new PermissionsBitField(P.SendMessages), send: p => posts.push(p) } };
  const run = async (id, command) => {
    await shortcuts.textCommand({ ...message, id, content: '!' + command }, context);
    return JSON.stringify(posts.at(-1));
  };
  await run('100000000000040001', 'starter');
  db.prepare('UPDATE engagement_members SET coins=123456').run();
  const fishing = await run('100000000000040002', 'fish');
  assert.match(fishing, /Caught 1/); assert.doesNotMatch(fishing, /123,456|server coins/);
  require('../src/arcade/store').perform(db, { guild: O, user: X, interaction: 'adopt', action: 'adopt', args: { species: 'cat' } });
  assert.doesNotMatch(await run('100000000000040003', 'pet'), /3 pet food/);
  const capsule = await run('100000000000040004', 'catch');
  assert.match(capsule, /Capsule opened/); assert.doesNotMatch(capsule, /essence|Creature dex/);
  await creatures.commands[0].execute({ id: '100000000000040004', guildId: O, user: { id: X },
    options: { getSubcommand: () => 'draw' }, reply: p => posts.push(p) }, context);
  assert.match(JSON.stringify(posts.at(-1)), /Creature dex.*0 essence/);
  assert.equal(creatures.collect(db, O, X).draws, 1);
});
