'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const collection = require('../src/collection');
const arena = require('../src/arena');
const ids = {
  guild: '100000000000000001',
  a: '100000000000000002',
  b: '100000000000000003',
  bot: '100000000000000004',
  channel: '100000000000000005',
};
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  collection.init(db);
  arena.init(db);
  let closed = false,
    sequence = 0;
  t.after(() => {
    if (!closed) db.close();
  });
  const events = [],
    denied = new Set(),
    guild = { id: ids.guild };
  const members = new Map(Object.values(ids).map((id) => [id, { id, user: { id, bot: id === ids.bot } }]));
  const channel = {
    id: ids.channel,
    guildId: ids.guild,
    type: ChannelType.GuildText,
    isThread: () => false,
    permissionsFor(m) {
      return new PermissionsBitField(denied.has(m.id) ? 0n : P.Administrator);
    },
    async send(payload) {
      const result = { id: String(200000000000000000n + BigInt(++sequence)), payload };
      events.push(['send', result]);
      return result;
    },
  };
  guild.channels = {
    async fetch(id) {
      return id === channel.id ? channel : null;
    },
  };
  guild.members = {
    async fetch({ user }) {
      return members.get(user);
    },
    async fetchMe() {
      return members.get(ids.bot);
    },
  };
  for (const [user, card] of [
    [ids.a, 'test-a'],
    [ids.b, 'test-b'],
  ]) {
    db.prepare('INSERT OR IGNORE INTO cards VALUES(?,?,?,?,?)').run(
      ids.guild,
      card,
      card,
      'Garden',
      'game',
    );
    db.prepare('INSERT OR IGNORE INTO card_owners VALUES(?,?,?)').run(ids.guild, card, user);
    db.prepare('INSERT OR IGNORE INTO arena_profiles(guild,user,card) VALUES(?,?,?)').run(
      ids.guild,
      user,
      card,
    );
  }
  const context = { db, config: { server: { id: ids.guild }, client: { color: '#5865F2' } } };
  const interaction = (action, args = {}, id = `command-${++sequence}`) => ({
    id,
    guild,
    guildId: ids.guild,
    channel,
    channelId: ids.channel,
    user: members.get(ids.a).user,
    memberPermissions: new PermissionsBitField(P.Administrator),
    options: {
      getSubcommand: () => action,
      getString: (key) => args[key] ?? null,
      getUser: () => members.get(args.member ?? ids.b).user,
      getMember: () => members.get(args.member ?? ids.b),
      getInteger: () => null,
    },
    async reply(payload) {
      events.push(['reply', payload]);
    },
    async update(payload) {
      events.push(['update', payload]);
    },
    async deferReply() {},
    async editReply(payload) {
      events.push(['edit', payload]);
    },
  });
  const current = () => db.prepare('SELECT * FROM arena_matches ORDER BY rowid DESC LIMIT 1').get();
  return {
    db,
    context,
    interaction,
    channel,
    denied,
    events,
    current,
    close() {
      db.close();
      closed = true;
    },
  };
}
const runArena = (f, i) => arena.commands[0].execute(i, f.context);
const runCollection = (f, i) => collection.commands[0].execute(i, f.context);
function offer(f) {
  f.db
    .prepare('INSERT INTO card_offers VALUES(?,?,?,?,?,?,?,?,?)')
    .run('claim-offer', ids.guild, ids.channel, ids.b, 'claim', 'kiki', null, null, Date.now() + 60000);
  return { ...f.interaction('roll'), customId: 'collect:claim:claim-offer' };
}
test('collection roll receipts still require current posting permission on replay', async (t) => {
  const f = fixture(t),
    i = f.interaction('roll');
  await runCollection(f, i);
  i.memberPermissions = new PermissionsBitField();
  await assert.rejects(runCollection(f, i), /permission to post/);
  assert.equal(f.db.prepare('SELECT rolls FROM card_players WHERE user=?').get(ids.a).rolls, 1);
});
test('collection add receipts still require Manage Server on replay', async (t) => {
  const f = fixture(t),
    i = f.interaction('add', { id: 'added', name: 'Added', series: 'Garden', pool: 'game' });
  await runCollection(f, i);
  i.memberPermissions = new PermissionsBitField(P.SendMessages);
  await assert.rejects(runCollection(f, i), /Manage Server/);
});
test('collection claim buttons reject users without posting permission before touching inventory', async (t) => {
  const f = fixture(t),
    i = offer(f);
  i.memberPermissions = new PermissionsBitField();
  await assert.rejects(collection.component(i, f.context), /permission to post/);
  assert.equal(f.db.prepare('SELECT user FROM card_owners WHERE card=?').get('kiki'), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM card_offers').get().n, 1);
});
test('collection thread claims specifically require Send Messages in Threads', async (t) => {
  const f = fixture(t),
    i = offer(f);
  i.channel = { isThread: () => true };
  i.memberPermissions = new PermissionsBitField(P.SendMessages);
  await assert.rejects(collection.component(i, f.context), /permission to post/);
  i.memberPermissions = new PermissionsBitField(P.SendMessagesInThreads);
  await collection.component(i, f.context);
  assert.equal(f.db.prepare('SELECT user FROM card_owners WHERE card=?').get('kiki').user, ids.a);
});
test('collection claim retries recover a committed result after failed Discord delivery exactly once', async (t) => {
  const f = fixture(t),
    i = offer(f);
  let fail = true;
  i.update = async (payload) => {
    if (fail) throw Error('delivery failed');
    f.events.push(['update', payload]);
  };
  await assert.rejects(collection.component(i, f.context), /delivery failed/);
  const before = f.db.prepare('SELECT * FROM card_players WHERE user=?').get(ids.a);
  fail = false;
  await collection.component(i, f.context);
  assert.match(f.events.at(-1)[1].content, /claimed/);
  assert.deepEqual(f.db.prepare('SELECT * FROM card_players WHERE user=?').get(ids.a), before);
  await assert.rejects(collection.component({ ...i, user: { id: ids.b } }, f.context), /already been used/);
});
test('collection receipt failure rolls back claim ownership, offer consumption and cooldown', async (t) => {
  const f = fixture(t),
    i = offer(f);
  f.db.exec(
    "CREATE TRIGGER reject_claim_receipt BEFORE INSERT ON card_command_receipts BEGIN SELECT RAISE(ABORT, 'receipt failed'); END",
  );
  await assert.rejects(collection.component(i, f.context), /receipt failed/);
  assert.equal(f.db.prepare('SELECT user FROM card_owners WHERE card=?').get('kiki'), undefined);
  assert.equal(f.db.prepare('SELECT * FROM card_players WHERE user=?').get(ids.a), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM card_offers').get().n, 1);
});
test('concurrent arena retries persist one match and deliver one board', async (t) => {
  const f = fixture(t),
    i = f.interaction('challenge');
  await Promise.all([runArena(f, i), runArena(f, i)]);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_matches').get().n, 1);
  assert.equal(f.events.filter((e) => e[0] === 'send').length, 1);
  assert.equal(f.events.filter((e) => e[0] === 'edit').length, 2);
});
test('arena retries recover a failed board send without creating another challenge', async (t) => {
  const f = fixture(t),
    i = f.interaction('challenge'),
    send = f.channel.send;
  f.channel.send = async () => {
    throw Error('send failed');
  };
  await assert.rejects(runArena(f, i), /send failed/);
  const row = f.current();
  assert.equal(row.message, null);
  f.channel.send = send;
  await runArena(f, i);
  assert.equal(f.current().id, row.id);
  assert.ok(f.current().message);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_matches').get().n, 1);
});
test('arena retries after a failed private reply reuse the delivered board', async (t) => {
  const f = fixture(t),
    i = f.interaction('challenge');
  i.editReply = async () => {
    throw Error('reply failed');
  };
  await assert.rejects(runArena(f, i), /reply failed/);
  const row = f.current();
  i.editReply = async (payload) => f.events.push(['edit', payload]);
  await runArena(f, i);
  assert.equal(f.current().message, row.message);
  assert.equal(f.events.filter((e) => e[0] === 'send').length, 1);
});
test('arena receipts reject a reused ID with a different action, actor, channel or selection', async (t) => {
  const f = fixture(t),
    i = f.interaction('select', { id: 'test-a' });
  await runArena(f, i);
  await assert.rejects(runArena(f, f.interaction('train', {}, i.id)), /already been used/);
  await assert.rejects(runArena(f, { ...i, user: { id: ids.b } }), /already been used/);
  const changed = f.interaction('select', { id: 'test-b' }, i.id);
  await assert.rejects(runArena(f, changed), /already been used/);
  f.channel.id = '100000000000000009';
  await assert.rejects(runArena(f, { ...i, channelId: f.channel.id }), /already been used/);
});
test('arena training receipt failure rolls back its drill and cooldown', async (t) => {
  const f = fixture(t),
    i = f.interaction('train');
  f.db.exec(
    "CREATE TRIGGER reject_arena_receipt BEFORE INSERT ON arena_command_receipts BEGIN SELECT RAISE(ABORT, 'receipt failed'); END",
  );
  await assert.rejects(runArena(f, i), /receipt failed/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_training').get().n, 0);
});
test('arena replay still checks current participant and bot channel permissions', async (t) => {
  const f = fixture(t),
    i = f.interaction('challenge');
  await runArena(f, i);
  const before = f.current();
  for (const id of [ids.a, ids.b, ids.bot]) {
    f.denied.add(id);
    await assert.rejects(runArena(f, i), /human members|bot needs/);
    f.denied.delete(id);
  }
  assert.deepEqual(f.current(), before);
  assert.equal(f.events.filter((e) => e[0] === 'send').length, 1);
});
test('arena resume retry preserves its new revision and sends one replacement board', async (t) => {
  const f = fixture(t);
  await runArena(f, f.interaction('challenge'));
  const old = f.current();
  const i = f.interaction('resume');
  await runArena(f, i);
  const refreshed = f.current();
  await runArena(f, i);
  assert.equal(refreshed.version, old.version + 1);
  assert.equal(refreshed.expires, old.expires);
  assert.deepEqual(f.current(), refreshed);
  assert.equal(f.events.filter((e) => e[0] === 'send').length, 2);
});
test('arena success receipts survive reopening SQLite without repeating training or challenges', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-state-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite'),
    first = fixture(t, path),
    train = first.interaction('train', {}, 'durable-train');
  await runArena(first, train);
  const challenge = first.interaction('challenge', {}, 'durable-challenge');
  await runArena(first, challenge);
  const row = first.current();
  first.close();
  const next = fixture(t, path);
  await runArena(next, next.interaction('train', {}, train.id));
  await runArena(next, next.interaction('challenge', {}, challenge.id));
  assert.equal(next.db.prepare('SELECT drills FROM arena_training').get().drills, 1);
  assert.deepEqual(next.current(), row);
  assert.equal(next.events.filter((e) => e[0] === 'send').length, 0);
});
test('arena board delivery racing match expiry cannot bind or advertise stale controls', async (t) => {
  const f = fixture(t),
    send = f.channel.send;
  f.channel.send = async (payload) => {
    arena.tick(null, f.context, Date.now() + 600000);
    return send(payload);
  };
  await runArena(f, f.interaction('challenge'));
  assert.equal(f.current().state, 'expired');
  assert.equal(f.current().message, null);
  const reply = f.events.filter((e) => e[0] === 'edit').at(-1)[1];
  assert.deepEqual(reply.components, []);
  assert.match(reply.embeds[0].fields[0].value, /expired/);
});

test('a delivery that crosses the arena deadline disables the unbound public board', async (t) => {
  const f = fixture(t),
    disabled = [];
  f.channel.send = async () => {
    const row = f.current();
    t.mock.method(Date, 'now', () => row.expires);
    return { id: 'unbound-board', edit: async (payload) => disabled.push(payload) };
  };
  await runArena(f, f.interaction('challenge'));
  assert.equal(f.current().state, 'expired');
  assert.equal(f.current().message, null);
  assert.deepEqual(disabled, [{ components: [] }]);
});

test('filtered roll cards keep honest draw odds, a claim deadline and the original roll allowance on replay', async t => {
  const f = fixture(t);
  t.mock.method(Date, 'now', () => 1000);
  f.db.prepare("DELETE FROM cards WHERE pool='anime' AND id<>'kiki'").run();
  const usage = f.interaction('roll', { pool: 'anime' });
  await runCollection(f, usage);
  const first = f.events.at(-1)[1], embed = first.embeds[0].toJSON();
  assert.match(embed.author.name, /Anime · 1 in 1/);
  assert.match(embed.fields[0].value, /Available to claim.*<t:121:R>/);
  assert.match(embed.fields[1].value, /9\/10 left.*<t:3601:R>/);
  assert.deepEqual(first.allowedMentions, { parse: [] });
  const id = first.components[0].components[0].custom_id;
  assert.equal(id, `collect:claim:${usage.id}`);
  const click = { ...f.interaction('roll'), customId: id, message: { embeds: first.embeds } };
  await collection.component(click, f.context);
  const claimed = f.events.at(-1)[1];
  assert.deepEqual(claimed.components, []);
  assert.match(claimed.embeds[0].toJSON().fields[0].value, /Claimed by/);
  assert.doesNotMatch(JSON.stringify(claimed), /Available to claim/);
  await collection.component(click, f.context);
  assert.deepEqual(f.events.at(-1)[1], claimed);
  await runCollection(f, usage);
  assert.deepEqual(f.events.at(-1)[1].embeds[0].toJSON(), embed);
  const duplicate = f.interaction('roll', { pool: 'anime' });
  await runCollection(f, duplicate);
  assert.match(JSON.stringify(f.events.at(-1)[1]), /Duplicate.*\+1 character key.*\+1 gem/);
  assert.equal(f.events.at(-1)[1].components, undefined);
  await runCollection(f, duplicate);
  assert.equal(f.db.prepare('SELECT gems FROM card_players WHERE user=?').get(ids.a).gems, 1);
  await runCollection(f, f.interaction('profile'));
  assert.match(f.events.at(-1)[1].content, /8\/10 rolls.*<t:3601:R>.*\nNext claim · <t:3601:R>/);
});

test('binder pages show personal favorites and keys with bounded names, and distinguish unclaimed wishes', async t => {
  const f = fixture(t);
  const call = async (action, args, page = 1) => {
    const i = f.interaction(action, { member: ids.a, ...args });
    i.options.getInteger = () => page;
    await runCollection(f, i);
    const payload = f.events.at(-1)[1];
    assert.equal(payload.flags, 64); assert.deepEqual(payload.allowedMentions, { parse: [] });
    return payload;
  };
  await call('favorite', { id: 'test-a' });
  f.db.prepare('UPDATE card_preferences SET points=3 WHERE user=? AND card=?').run(ids.a, 'test-a');
  const binder = await call('view');
  assert.match(binder.embeds[0].toJSON().description, /★ .*test-a.*3 keys/);
  assert.match((await call('favorites')).embeds[0].toJSON().description, /test-a.*Owned/);
  await call('wish', { id: 'kiki' });
  assert.match((await call('wishes')).embeds[0].toJSON().description, /kiki.*Unclaimed/);
  await call('favorite', { id: 'test-a' });
  assert.match((await call('favorites')).content, /\/collection favorite/);
  for (let index = 0; index < 12; index++) {
    const id = `long-${index}`;
    f.db.prepare('INSERT INTO cards VALUES(?,?,?,?,?)').run(ids.guild, id, '*'.repeat(64), '_'.repeat(64), 'game');
    f.db.prepare('INSERT INTO card_owners VALUES(?,?,?)').run(ids.guild, id, ids.a);
  }
  const page = (await call('view')).embeds[0].toJSON();
  assert.ok(page.description.length < 4096); assert.match(page.footer.text, /Page 1\/2/);
  assert.match((await call('view', {}, 2)).embeds[0].toJSON().footer.text, /Page 2\/2/);
  assert.match((await call('view', {}, 3)).content, /Last page/);
  assert.match((await call('detail', { id: 'test-a' })).embeds[0].toJSON().author.name, /Games.*test-a/);
});

test('trade offer names both sides for the recipient, then removes controls and reports the actual transfer once', async t => {
  const f = fixture(t), request = f.interaction('trade', { give: 'test-a', receive: 'test-b' });
  await runCollection(f, request);
  const offer = f.events.at(-1)[1];
  assert.match(offer.content, /Offer ends <t:\d+:R>/);
  assert.deepEqual(offer.allowedMentions.users, [ids.b]);
  assert.equal(offer.embeds[0].fields[0].name, 'You give');
  assert.match(offer.embeds[0].fields[0].value, /test-b/);
  assert.match(offer.embeds[0].fields[1].value, /test-a/);
  const accept = { ...f.interaction('trade'), customId: `collect:trade:${request.id}`, user: { id: ids.b } };
  await assert.rejects(collection.component({ ...accept, user: { id: ids.a } }, f.context), /trade partner/);
  await collection.component(accept, f.context);
  const receipt = f.events.at(-1)[1];
  assert.match(receipt.content, new RegExp(`${ids.b}> received .*test-a.*\n.*${ids.a}> received .*test-b`));
  assert.deepEqual(receipt.components, []); assert.deepEqual(receipt.embeds, []);
  await collection.component(accept, f.context);
  assert.deepEqual(f.events.at(-1)[1], receipt);
  assert.equal(f.db.prepare('SELECT user FROM card_owners WHERE card=?').get('test-b').user, ids.a);
});

test('restricted public channels keep both trade terms and roll controls without uploading artwork', async t => {
  const f = fixture(t);
  const trade = f.interaction('trade', { give: 'test-a', receive: 'test-b' });
  trade.appPermissions = new PermissionsBitField(P.SendMessages);
  await runCollection(f, trade);
  const text = f.events.at(-1)[1];
  assert.equal(text.embeds, undefined);
  assert.match(text.content, /You give.*test-b.*\n.*You receive.*test-a/);
  assert.deepEqual(text.allowedMentions.users, [ids.b]);
  assert.equal(text.components[0].components[0].custom_id, `collect:trade:${trade.id}`);
  f.db.prepare("DELETE FROM cards WHERE pool='anime' AND id<>'kiki'").run();
  f.db.prepare("INSERT INTO card_artwork VALUES(?, 'kiki', 'png', ?)").run(ids.guild, Buffer.from('image'));
  const roll = f.interaction('roll', { pool: 'anime' });
  roll.appPermissions = new PermissionsBitField(P.SendMessages);
  await runCollection(f, roll);
  const plain = f.events.at(-1)[1];
  assert.equal(plain.files, undefined); assert.equal(plain.embeds, undefined);
  assert.match(plain.content, /kiki[\s\S]*Available to claim/);
  assert.equal(plain.components[0].components[0].custom_id, `collect:claim:${roll.id}`);
  roll.appPermissions = new PermissionsBitField([P.SendMessages, P.EmbedLinks]);
  await runCollection(f, roll);
  const noArt = f.events.at(-1)[1];
  assert.equal(noArt.files, undefined); assert.equal(noArt.embeds[0].image, undefined);
  roll.appPermissions = new PermissionsBitField(P.Administrator);
  await runCollection(f, roll);
  const art = f.events.at(-1)[1];
  assert.equal(art.files.length, 1);
  assert.equal(art.embeds[0].toJSON().image.url, 'attachment://character.png');
  assert.equal(f.db.prepare('SELECT rolls FROM card_players WHERE user=?').get(ids.a).rolls, 1);
});
