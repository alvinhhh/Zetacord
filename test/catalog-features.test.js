const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Collection, ChannelType } = require('discord.js');
const { help } = require('../src/help');
const { commands } = require('../src/catalog');
const feeds = require('../src/feeds');
const { xmlEntries, validate } = require('../src/feeds/providers');
const music = require('../src/music');
const cards = require('../src/collection');
const config = { server: { id: 'g' }, client: { prefix: '!', color: '#5865F2' }, role: {}, integrations: {} };
function database(t, feature) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  feature.init(db);
  return db;
}

test('prefix help is a current category guide and alias details lead to a working command', () => {
  const ctx = { config, commands };
  const first = help({ name: 'Guild' }, ctx).embeds[0].toJSON();
  assert.equal(first.title, 'Guild · Command guide');
  assert.match(first.footer.text, new RegExp(commands.size + ' commands'));
  assert.ok(first.fields.find((f) => f.name === 'Music').value.includes('music'));
  assert.ok(!first.fields.some((f) => f.value.length > 1024));
  const detail = help({ name: 'Guild' }, ctx, '!rem', { rem: 'ticket remove' }).embeds[0].toJSON();
  assert.ok(detail.fields.find((f) => f.name === 'Usage').value.includes('/ticket remove <user> <reason>'));
  const capsule = help({ name: 'Guild' }, ctx, '!catch').embeds[0].toJSON();
  assert.ok(capsule.fields.find(f => f.name === 'Usage').value.includes('/creature draw'));
  const giveaway = help({ name: 'Guild' }, ctx, 'giveaway reroll').embeds[0].toJSON();
  assert.match(giveaway.fields.find(f => f.name === 'Message menu').value, /Reroll giveaway/);
});

test('RSS and Atom produce article IDs, links and decoded titles', () => {
  assert.deepEqual(
    xmlEntries(
      '<rss><channel><item><guid>a</guid><title>A &amp; B</title><link>https://example.org/a</link></item></channel></rss>',
    ),
    [{ id: 'a', title: 'A & B', url: 'https://example.org/a' }],
  );
  assert.deepEqual(
    xmlEntries(
      '<feed><entry><id>b</id><title>Video</title><link rel="alternate" href="https://example.org/b"/></entry></feed>',
    ),
    [{ id: 'b', title: 'Video', url: 'https://example.org/b' }],
  );
  assert.throws(() => validate('rss', 'unknown', config));
});
test('feed polling delivers new entries once, oldest first, and retains a failed entry for retry', async (t) => {
  const db = database(t, feeds);
  db.prepare(
    "INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES('g','c','rss','news','[\"1\"]',0)",
  ).run();
  const row = () => db.prepare('SELECT * FROM feed_subscriptions').get();
  const posts = [];
  let reject = true;
  const channel = {
    isSendable: () => true,
    async send(payload) {
      const title = payload.embeds[0].data.title;
      if (title === '3' && reject) throw Error('temporarily unavailable');
      posts.push(title);
    },
  };
  const ctx = {
    db,
    config,
    client: { guilds: { cache: new Map([['g', { channels: { cache: new Map([['c', channel]]) } }]]) } },
  };
  const read = async () => ['3', '2', '1'].map((id) => ({ id, title: id, url: 'https://example.org/' + id }));
  await assert.rejects(feeds.deliver(row(), ctx, 0, read));
  reject = false;
  await feeds.deliver(row(), ctx, 10, read);
  await feeds.deliver(row(), ctx, 20, read);
  assert.deepEqual(posts, ['2', '3']);
});
test('a roll can be claimed once and a trade requires current ownership from both players', (t) => {
  const db = database(t, cards);
  const offer = db.prepare('INSERT INTO card_offers VALUES(?,?,?,?,?,?,?,?,?)');
  offer.run('first', 'g', 'channel', 'a', 'claim', 'kiki', null, null, 500);
  const click = (u, id, action = 'claim') =>
    cards.atomic(db, () => cards.apply(db, 'g', 'channel', u, id, action, 100));
  assert.match(click('a', 'first'), /claimed/);
  assert.throws(() => click('b', 'first'));
  offer.run('second', 'g', 'channel', 'b', 'claim', 'sonic', null, null, 500);
  click('b', 'second');
  offer.run('trade', 'g', 'channel', 'a', 'trade', 'kiki', 'sonic', 'b', 500);
  assert.throws(() => click('x', 'trade', 'trade'));
  click('b', 'trade', 'trade');
  assert.equal(db.prepare("SELECT user FROM card_owners WHERE guild='g' AND card='sonic'").get().user, 'a');
});
test('music accepts library names and provider links, then uses the active voice channel', async (t) => {
  const db = database(t, music);
  assert.deepEqual(music.queryFor('library:a', { a: 'https://example.com/audio.ogg' }), {
    query: 'https://example.com/audio.ogg',
  });
  assert.throws(() => music.queryFor('file:///music.ogg'));
  const tracks = [];
  const voice = {
    type: ChannelType.GuildVoice,
    id: 'v',
    permissionsFor: () => ({ has: () => true }),
    members: new Collection(),
  };
  const caller = {
    guild: { id: 'g', members: { me: {} } },
    channel: { id: 'c' },
    member: {
      id: 'a',
      user: { username: 'A' },
      voice: { channel: voice },
      roles: { cache: new Map() },
      permissions: { has: () => false },
    },
  };
  const track = { info: { title: 'Fixture', uri: 'https://example.org/test' } };
  let started = 0;
  const p = {
    voiceChannelId: 'v',
    connected: true,
    queue: { tracks, add: async (rows) => tracks.push(...rows) },
    search: async () => ({ loadType: 'track', tracks: [track] }),
    play: async () => started++,
  };
  const musicManager = { nodeManager: { leastUsedNodes: () => [{}] }, getPlayer: () => p };
  assert.match(
    await music.operate(caller, { db, config, musicManager }, 'play', { query: 'Example' }),
    /Fixture/,
  );
  assert.equal(started, 1);
  p.voiceChannelId = 'somewhere-else';
  await assert.rejects(music.operate(caller, { db, config, musicManager }, 'skip', {}), /voice channel/);
});

test('library title searches and playback resolve without exposing library URLs', async () => {
  const library = { 'Opening Theme': 'http://library:8080/opening.ogg' };
  const context = { config: { integrations: { musicLibrary: library } } };
  assert.deepEqual(music.queryFor('opening theme', library), { query: library['Opening Theme'] });
  assert.deepEqual(music.queryFor('library:Opening Theme', library), { query: library['Opening Theme'] });
  assert.deepEqual(music.queryFor('unlisted song', library), { query: 'unlisted song', source: 'scsearch' });
  assert.equal(await music.operate({ guild: { id: 'g' } }, context, 'search', { query: 'opening' }), 'library:Opening Theme');
});

test('lyrics use private library notes or the current player in the listener’s voice channel', async () => {
  const replies = [], queries = [];
  let name = 'intro';
  const interaction = {
    guild: { id: 'g' }, member: { voice: { channelId: 'v' } },
    options: { getSubcommandGroup: () => null, getSubcommand: () => 'lyrics', getString: () => name },
    deferReply: async p => assert.equal(p.flags, 64),
    editReply: async p => replies.push(p.files[0].attachment.toString()),
  };
  const player = { voiceChannelId: 'v', queue: { current: { info: { uri: 'library-url' } } },
    async getCurrentLyrics() { queries.push(1); return { lines: [{ line: 'First fixture line' }, { line: 'Second' }] }; } };
  const context = { config: { integrations: { musicLyrics: { intro: 'Test notes' }, musicLibrary: { intro: 'library-url' } } },
    musicManager: { getPlayer: () => player } };
  const run = () => music.commands[0].execute(interaction, context);
  await run();
  name = null;
  await run();
  assert.deepEqual(replies, ['Test notes', 'Test notes']);
  assert.equal(queries.length, 0);
  player.queue.current = { info: { uri: 'provider-url' } };
  interaction.member.voice.channelId = 'other';
  await assert.rejects(run(), /Join the voice channel/);
  assert.equal(queries.length, 0);
  interaction.member.voice.channelId = 'v';
  await run();
  assert.equal(replies.at(-1), 'First fixture line\nSecond');
  player.getCurrentLyrics = async () => { player.queue.current = null; return { text: 'Old song' }; };
  await assert.rejects(run(), /song changed/);
});

test('the classic lyrics shortcut keeps text out of the public channel', async () => {
  const dms = [], posts = [];
  const message = { content: '!lyrics intro', author: { send: async p => dms.push(p) }, channel: { send: async p => posts.push(p) } };
  const context = { config: { client: { prefix: '!' }, integrations: { musicLyrics: { intro: 'Private fixture notes' } } } };
  assert.equal(await music.message(message, context), true);
  assert.equal(dms[0].files[0].attachment.toString(), 'Private fixture notes');
  assert.ok(!JSON.stringify(posts).includes('fixture notes'));
  message.author.send = async () => { throw Error('DMs closed'); };
  await music.message(message, context);
  assert.match(posts.at(-1).content, /music lyrics/);
});

test('rank cards encode real PNGs and keep unenrolled members out of lookups', async (t) => {
  const profile = require('../src/personalization');
  const engagement = require('../src/engagement/store');
  const db = database(t, profile);
  engagement.init(db);
  const send = profile.commands[0].execute;
  let payload;
  const i = {
    guildId: 'g',
    member: { id: 'a', displayName: 'Cedar' },
    options: { getSubcommand: () => 'show', getUser: () => null },
    reply(p) {
      payload = p;
    },
  };
  await assert.rejects(send(i, { db }), /not joined/);
  engagement.optIn(db, 'g', 'a', true);
  await send(i, { db });
  const img = payload.files[0].attachment;
  assert.deepEqual([...img.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(img.readUInt32BE(16), 800);
  assert.equal(img.readUInt32BE(20), 256);
  assert.match(payload.files[0].description, /Rank 1/);
});

test('creative requests reserve a finite daily quota, deduplicate retries, and use explicit user input', async (t) => {
  const feature = require('../src/creative'),
    db = database(t, feature);
  const reserve = (id, user = 'a', now = 10) => feature.reserve(db, 'g', user, id, 'text', now, 2);
  reserve('first');
  assert.throws(() => reserve('first'), /already/);
  reserve('second', 'b');
  assert.throws(() => reserve('third', 'c'), /limit/);
  reserve('next', 'c', 86400000);
  const mock = async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.deepEqual(JSON.parse(opts.body), {
      model: 'fixture',
      input: 'Hello',
      max_output_tokens: 650,
      store: false,
      instructions: 'Brief replies',
    });
    return Response.json({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Good morning.' }] }],
    });
  };
  assert.equal(
    (await feature.generate('text', 'fixture', 'test', 'Hello', 'Brief replies', mock)).content,
    'Good morning.',
  );
  await assert.rejects(
    feature.generate('image', 'fixture', 'test', 'Draw', null, async () => Response.json({ data: [] })),
    /no image/,
  );
});

test('membership sync uses current user entitlements and removes only roles it granted', async (t) => {
  const feature = require('../src/membership'),
    db = database(t, feature);
  const sku = '100000000000000001',
    role = '100000000000000002';
  const perms = { has: () => true, bitfield: 0n },
    cache = new Map(),
    calls = [];
  const guild = {
    id: 'g',
    roles: { fetch: async () => ({ id: role, guild, permissions: perms }) },
    channels: { fetch: async () => new Map() },
  };
  const me = { id: 'bot', permissions: perms, roles: { highest: { comparePositionTo: () => 1 } } };
  guild.members = {
    me,
    fetchMe: async () => me,
    fetch: async () => ({
      roles: {
        cache,
        add: async () => {
          calls.push('add');
          cache.set(role, true);
        },
        remove: async () => {
          calls.push('remove');
          cache.delete(role);
        },
      },
    }),
  };
  const ent = {
    id: 'e',
    skuId: sku,
    userId: 'u',
    applicationId: 'app',
    endsTimestamp: 1000,
    startsTimestamp: 5,
  };
  const client = { application: { id: 'app', entitlements: { fetch: async () => new Map([['e', ent]]) } } };
  const c = { db, config: { role: {}, integrations: { memberships: { [sku]: role } } } };
  await feature.reconcile(client, c, guild, 'u', 20);
  await feature.reconcile(client, c, guild, 'u', 1001);
  assert.deepEqual(calls, ['add', 'remove']);
  cache.set(role, true);
  await feature.reconcile(client, c, guild, 'u', 20);
  await feature.reconcile(client, c, guild, 'u', 1001);
  assert.deepEqual(calls, ['add', 'remove']);
});

test('all registered paths fit Discord command totals, menus and argument ordering', () => {
  assert.ok(commands.size <= 100);
  for (const entry of commands.values()) {
    const json = entry.data.toJSON();
    let characters = 0;
    const visit = (node) => {
      characters += (node.name?.length || 0) + (node.description?.length || 0);
      const options = node.options || [];
      assert.ok(options.length <= 25, node.name);
      let optional = false;
      for (const o of options) {
        if (o.type !== 1 && o.type !== 2) {
          if (!o.required) optional = true;
          assert.ok(!o.required || !optional, node.name + ' ' + o.name);
        }
        visit(o);
      }
      for (const c of node.choices || [])
        characters += c.name.length + (typeof c.value === 'string' ? c.value.length : 0);
    };
    visit(json);
    assert.ok(characters <= 8000, json.name + ' exceeds the command size limit');
  }
});

test('filtered messages stop before workflows; a game prefix and an activity observer both receive an eligible message', async () => {
  const { EventEmitter } = require('node:events');
  const { attach } = require('../src/events');
  const { Events } = require('discord.js');
  const emitter = new EventEmitter(),
    seen = [];
  const stop = attach(emitter, {
    client: emitter,
    config,
    commands: new Map(),
    features: [
      {
        filterMessage(m) {
          seen.push('filter:' + m.content);
          return m.content === 'drop';
        },
      },
      {
        message(m) {
          seen.push('seen:' + m.content);
        },
      },
      {
        textCommand(m) {
          seen.push('reply:' + m.content);
          return true;
        },
      },
    ],
  });
  for (const content of ['drop', '!fish'])
    emitter.emit(Events.MessageCreate, { guildId: 'g', content, author: { id: 'a' } });
  await stop();
  assert.deepEqual(seen.sort(), ['filter:!fish', 'filter:drop', 'reply:!fish', 'seen:!fish'].sort());
});

test('game shortcuts use the configured prefix and the same arcade inventory and rolls as slash commands', async (t) => {
  const { openState } = require('../src/state');
  const { features } = require('../src/catalog');
  const shortcuts = require('../src/game-shortcuts');
  const db = openState(features, ':memory:');
  t.after(() => db.close());
  let body;
  const context = { commands, config: { ...config, client: { prefix: 'zz!', color: '#535499' } }, db };
  const message = {
    guild: { id: 'g' },
    guildId: 'g',
    id: '1',
    author: { id: 'p' },
    member: { id: 'p' },
    channelId: 'c',
    channel: {
      isThread: () => false,
      send: (p) => {
        body = p;
      },
      permissionsFor: () => ({ has: () => true }),
    },
  };
  assert.equal(await shortcuts.textCommand({ ...message, content: '!wa' }, context), false);
  assert.equal(await shortcuts.textCommand({ ...message, content: 'zz!wa' }, context), true);
  assert.ok(body.embeds[0].data.title);
  assert.equal(db.prepare('SELECT rolls FROM card_players').get().rolls, 1);
  await shortcuts.textCommand({ ...message, id: '2', content: 'zz!starter' }, context);
  assert.equal(body.flags, undefined);
  assert.match(body.content, /starter|supplies|rod/i);
  assert.ok(
    help({ name: 'G' }, context, 'zz!fish')
      .embeds[0].toJSON()
      .fields.find((f) => f.name === 'Usage')
      .value.includes('/arcade fish'),
  );
});

test('collection daily gems, favorites and hourly roll upgrades use server-local state', async (t) => {
  const db = database(t, cards);
  let sequence = 0;
  const call = async (g, sub, strings = {}) => {
    const i = {
      id: String(++sequence), channelId: 'c', guildId: g,
      user: { id: 'p' },
      options: { getSubcommand: () => sub, getString: (n) => strings[n] ?? null, getInteger: () => 1 },
      reply: (p) => p,
    };
    await cards.commands[0].execute(i, { db, config });
  };
  await call('g', 'daily');
  await assert.rejects(call('g', 'daily'), /already/);
  await call('other', 'daily');
  await assert.rejects(call('g', 'upgrade'), /20 gems/);
  db.prepare("UPDATE card_players SET gems=20 WHERE guild='g'").run();
  await call('g', 'upgrade');
  await call('g', 'favorite', { id: 'kiki' });
  assert.equal(db.prepare("SELECT extra_rolls FROM card_upgrades WHERE guild='g'").get().extra_rolls, 1);
  assert.equal(db.prepare("SELECT favorite FROM card_preferences WHERE guild='g'").get().favorite, 1);
  assert.equal(db.prepare("SELECT gems FROM card_players WHERE guild='other'").get().gems, 5);
});

test('redelivered collection rolls preserve the card and remaining allowance', async (t) => {
  const db = database(t, cards);
  const replies = [];
  const i = { id: 'roll-message', guildId: 'g', channelId: 'c', user: { id: 'member' }, channel: { isThread: () => false },
    memberPermissions: { has: () => true },
    options: { getSubcommand: () => 'roll', getString: () => null },
    reply: payload => replies.push(payload.embeds[0].toJSON()) };
  await cards.commands[0].execute(i, { db, config });
  await cards.commands[0].execute(i, { db, config });
  assert.deepEqual(replies[0], replies[1]);
  assert.equal(db.prepare('SELECT rolls FROM card_players').get().rolls, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_offers').get().n, 1);
  await assert.rejects(cards.commands[0].execute({ ...i, user: { id: 'other' } }, { db, config }), /already been used/);
});

test('saved music playlists keep the owner and guild scope and validate links before storage', async (t) => {
  const db = database(t, music);
  const ctx = { db, config };
  const i = {
    guild: { id: 'g' },
    user: { id: 'p' },
    options: {
      getString: (k) => (k === 'list' ? 'Mix' : 'https://example.invalid/location'),
      getInteger: () => 1,
    },
  };
  await assert.rejects(music.playlist(i, ctx, 'add'), /supported/);
  i.options.getString = (k) => (k === 'list' ? 'Mix' : 'opening theme');
  await music.playlist(i, ctx, 'add');
  assert.match(await music.playlist(i, ctx, 'show'), /opening theme/);
  assert.equal(await music.playlist({ ...i, user: { id: 'other' } }, ctx, 'list'), 'No playlists.');
  await music.playlist(i, ctx, 'remove');
  assert.equal(await music.playlist(i, ctx, 'list'), 'No playlists.');
});

test('custom counters format counts and birthdays observe leap days', () => {
  const { counterName } = require('../src/member-tools/counters');
  const { nextBirthday } = require('../src/social');
  assert.equal(counterName('members', 1234), 'Members: 1234');
  assert.equal(
    counterName('humans', 1234, { template: '{count} people', notation: 'grouped' }),
    '1,234 people',
  );
  assert.equal(nextBirthday(2, 29, Date.UTC(2025, 0, 1)), Date.UTC(2028, 1, 29));
});

test('welcome cards require a configured style and render a real PNG', (t) => {
  const profile = require('../src/personalization'),
    db = database(t, profile);
  const member = { guild: { id: 'g', name: 'Guild', memberCount: 5 }, displayName: 'Player' };
  assert.equal(profile.welcomeCard(db, member), null);
  db.prepare('INSERT INTO welcome_styles VALUES(?,?,?)').run('g', '#112233', '#aaffcc');
  const file = profile.welcomeCard(db, member);
  assert.equal(file.attachment.readUInt32BE(16), 800);
  assert.match(file.description, /Player joined Guild/);
});

test('server catalog imports are atomic, repeatable, and previewable', (t) => {
  const { importCharacters } = require('../scripts/import-characters');
  const db = database(t, cards);
  const c = { id: 'crest', name: 'Crest', series: 'The Crossing', pool: 'game' };
  assert.equal(importCharacters(db, 'g', [c], true).added, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cards WHERE guild='g'").get().n, 0);
  assert.throws(() => importCharacters(db, 'g', [c, { ...c, id: 'kiki' }]), /Conflicting/);
  assert.deepEqual(importCharacters(db, 'g', [c]), { added: 1, existing: 0 });
  assert.deepEqual(importCharacters(db, 'g', [c]), { added: 0, existing: 1 });
});

test('image attachments restrict hosts, types, and sizes, and verify file signatures', async () => {
  const { readImage } = require('../src/attachments');
  const file = {
    url: 'https://cdn.discordapp.com/attachments/1/2/a.png',
    size: 40,
    contentType: 'image/png',
  };
  let calls = 0;
  const read = async () => {
    calls++;
    return new Response(Buffer.from('89504e470d0a1a0a', 'hex'));
  };
  assert.equal((await readImage(file, 1, read)).format, 'png');
  await assert.rejects(readImage({ ...file, url: 'https://example.com/a.png' }, 1, read));
  await assert.rejects(readImage({ ...file, size: 2000000 }, 1, read));
  assert.equal(calls, 1);
  await assert.rejects(readImage({ ...file, contentType: 'image/gif' }, 1, read), /image type/);
});

test('the published command reference describes exactly the registered schema',()=>{
  const {reference}=require('../scripts/command-list');
  const {readFileSync}=require('node:fs');
  const path=require('node:path');
  assert.equal(readFileSync(path.join(__dirname,'../docs/commands.md'),'utf8'),reference(commands));
});
