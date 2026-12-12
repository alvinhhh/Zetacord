const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const tools = require('../src/member-tools');
const { publicText, canRead } = require('../src/member-tools/access');

const perms = (...bits) => new PermissionsBitField(bits);
const read = () => perms(P.ViewChannel, P.ReadMessageHistory);
const all = () => perms(P.Administrator);
function world(db = new DatabaseSync(':memory:')) {
  tools.init(db);
  const dms = [], posts = [], replies = [], deleted = [], renamed = [], created = [];
  const members = new Collection(), channels = new Collection();
  const client = { user: { id: 'bot' }, guilds: { cache: new Collection() }, users: { fetch: async id => members.get(id).user } };
  const guild = {
    id: 'guild', client, memberCount: 12, available: true,
    roles: { everyone: { id: 'everyone' }, fetch: async () => new Collection([['everyone', {}]]) },
    voiceStates: { cache: new Collection() },
    members: { fetch: async options => {
      const member = members.get(options.user);
      if (!member) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
      return member;
    } },
    channels: {
      cache: channels,
      fetch: async id => {
        if (!id) return channels;
        if (!channels.has(id)) throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
        return channels.get(id);
      },
      create: async options => {
        created.push(options);
        const room = channel(`room-${created.length}`, options.type);
        room.name = options.name;
        room.parentId = options.parent;
        return room;
      },
    },
  };
  client.guilds.cache.set(guild.id, guild);
  function member(id, admin = false) {
    const m = {
      id, displayName: id, permissions: admin ? all() : read(),
      user: { id, bot: id === 'bot', send: async payload => { dms.push({ id, ...payload }); } },
      voice: { channelId: null, setChannel: async room => {
        m.voice.channelId = room.id;
        room.members.set(id, m);
        guild.voiceStates.cache.set(id, { channelId: room.id });
      } },
    };
    members.set(id, m);
    return m;
  }
  function channel(id, type = ChannelType.GuildText) {
    const messages = new Collection();
    const access = new Map([['everyone', read()]]);
    const c = {
      id, guild, type, name: id, parentId: null, nsfw: false, access,
      permissionOverwrites: { cache: new Collection() }, members: new Collection(),
      isThread: () => type === ChannelType.PrivateThread || type === ChannelType.PublicThread,
      permissionsFor: m => access.get(m?.id) || (m?.id === 'bot' || members.get(m?.id)?.permissions.has(P.Administrator) ? all() : access.get('everyone')),
      messages: {
        cache: messages,
        fetch: async id => {
          if (!messages.has(id)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
          return messages.get(id);
        },
        edit: async (id, payload) => {
          if (!messages.has(id)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
          posts.push({ edited: id, ...payload });
        },
        delete: async id => { deleted.push(id); messages.delete(id); },
      },
      send: async payload => {
        const sent = { id: `post-${posts.length}`, ...payload };
        posts.push({ channel: id, ...sent }); messages.set(sent.id, sent); return sent;
      },
      delete: async () => { deleted.push(id); channels.delete(id); },
      setName: async name => { renamed.push(name); c.name = name; },
    };
    channels.set(id, c);
    return c;
  }
  member('bot', true); member('author'); member('user'); member('other'); member('admin', true);
  const text = channel('text');
  function message(id = 'source', content = 'secret keyword', authorId = 'author', ch = text) {
    return {
      id, content, guild, guildId: guild.id, channel: ch, channelId: ch.id, client,
      author: members.get(authorId).user, mentions: { users: new Collection() },
      reply: async payload => { replies.push(payload); },
    };
  }
  function interaction(sub, values = {}, id = 'user', group = null) {
    const responses = [];
    const i = {
      guild, guildId: guild.id, user: members.get(id).user, client, responses,
      options: {
        getSubcommand: () => sub, getSubcommandGroup: () => group,
        getString: name => values[name], getInteger: name => values[name], getChannel: name => channels.get(values[name]),
      },
      reply: async payload => { responses.push(payload); i.replied = true; },
      deferReply: async () => { i.deferred = true; }, editReply: async payload => responses.push(payload),
      showModal: async modal => { i.modal = modal.toJSON(); },
      isModalSubmit: () => false,
    };
    return i;
  }
  const context = { db, config: { server: { id: guild.id } } };
  return { db, context, client, guild, members, channels, member, channel, text, message, interaction, dms, posts, replies, deleted, renamed, created };
}
const command = name => tools.commands.find(c => c.data.name === name);

test('slash command definitions validate and initialization is idempotent', () => {
  const names = tools.commands.map(c => c.data.toJSON().name);
  assert.deepEqual(names, ['reminder', 'afk', 'highlight', 'form', 'servertools']);
  const w = world(); tools.init(w.db);
  assert.equal(new Set(names).size, names.length);
  w.db.close();
});

test('reminders survive reopening SQLite, deliver once, suppress mentions, and isolate guilds', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'member-tools-'));
  try {
    let db = new DatabaseSync(join(directory, 'store.sqlite'));
    tools.init(db);
    db.prepare('INSERT INTO mt_reminders(guild_id,user_id,body,due_ms) VALUES(?,?,?,?)').run('guild', 'user', '@everyone call home', Date.now() - 1);
    db.prepare('INSERT INTO mt_reminders(guild_id,user_id,body,due_ms) VALUES(?,?,?,?)').run('elsewhere', 'user', 'other server', 1);
    db.close();
    db = new DatabaseSync(join(directory, 'store.sqlite'));
    const w = world(db);
    await tools.tick(w.client, w.context);
    await tools.tick(w.client, w.context);
    assert.equal(w.dms.length, 1);
    assert.match(w.dms[0].content, /call home/);
    assert.deepEqual(w.dms[0].allowedMentions.parse, []);
    assert.equal(db.prepare('SELECT body FROM mt_reminders WHERE id=1').get().body, '');
    assert.equal(db.prepare('SELECT state FROM mt_reminders WHERE id=2').get().state, 'pending');
    db.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('reminder ownership, closed DMs, and expired delivery leases', async () => {
  const w = world();
  const add = w.interaction('add', { minutes: 1, text: 'Task' });
  await command('reminder').execute(add, w.context);
  await command('reminder').execute(w.interaction('cancel', { id: '1' }, 'other'), w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_reminders').get().n, 1);
  w.db.prepare("UPDATE mt_reminders SET due_ms=1,state='sending',lease_ms=1").run();
  w.members.get('user').user.send = async () => { throw Object.assign(new Error('Closed'), { code: 50007 }); };
  await tools.tick(w.client, w.context);
  assert.equal(w.db.prepare('SELECT state FROM mt_reminders').get().state, 'failed');
  await command('reminder').execute(w.interaction('cancel', { id: '1' }), w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_reminders').get().n, 0);
  await command('reminder').execute(w.interaction('add', { minutes: 1, text: 'Next' }), w.context);
  assert.equal(w.db.prepare('SELECT id FROM mt_reminders').get().id, 2);
});

test('transient reminder failures retry with bounded attempts', async () => {
  const w = world();
  w.db.prepare('INSERT INTO mt_reminders(guild_id,user_id,body,due_ms) VALUES(?,?,?,?)').run('guild', 'user', 'Task', 1);
  let attempts = 0;
  w.members.get('user').user.send = async () => { attempts++; throw new Error('temporary outage'); };
  let now = Date.now();
  for (let n = 0; n < 6; n++) { await tools.tick(w.client, w.context, now); now += 32 * 60000; }
  assert.equal(attempts, 5);
  assert.equal(w.db.prepare('SELECT state FROM mt_reminders').get().state, 'failed');
});

test('expired final leases stop retrying and retention never removes another server’s records', async () => {
  const w = world();
  const now = Date.now();
  w.db.prepare("INSERT INTO mt_reminders(guild_id,user_id,body,due_ms,state,lease_ms,attempts) VALUES(?,?,?,?,'sending',1,5)")
    .run('guild', 'user', 'Task', now - 1);
  w.db.prepare("INSERT INTO mt_reminders(guild_id,user_id,body,due_ms,state) VALUES(?,?,?,1,'failed')")
    .run('another-guild', 'user', 'Retain');
  w.db.prepare('INSERT INTO mt_form_sessions VALUES(?,?,?,?,1)').run('old-token', 'another-guild', 'user', 1);
  await tools.tick(w.client, w.context, now);
  assert.equal(w.dms.length, 0);
  assert.equal(w.db.prepare('SELECT state FROM mt_reminders WHERE guild_id=?').get('guild').state, 'failed');
  assert.equal(w.db.prepare('SELECT body FROM mt_reminders WHERE guild_id=?').get('another-guild').body, 'Retain');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_form_sessions').get().n, 1);
});

test('AFK notes are bounded, rate limited, and cleared by an author message', async () => {
  const w = world();
  await command('afk').execute(w.interaction('set', { reason: '@everyone lunch' }), w.context);
  const m = w.message(); m.mentions.users.set('user', w.members.get('user').user);
  await tools.message(m, w.context); await tools.message(m, w.context);
  assert.equal(w.replies.length, 1);
  assert.deepEqual(w.replies[0].allowedMentions.parse, []);
  assert.doesNotMatch(w.replies[0].content, /@everyone/);
  assert.match(w.replies[0].content, /Away.*<t:\d+:R>.*lunch/);
  await tools.message(w.message('return', 'back', 'user'), w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_afk').get().n, 0);
  assert.match(w.replies[1].content, /cleared/);
});

test('five long away reasons cannot overflow a reply or inject links and formatting', async t => {
  const w = world(); t.after(() => w.db.close());
  const m = w.message();
  for (let n = 0; n < 5; n++) {
    const id = String(400000000000000000n + BigInt(n));
    m.mentions.users.set(id, w.member(id).user);
    await command('afk').execute(w.interaction('set', { reason: '[fake](url) **bold** ' + '*'.repeat(179) }, id), w.context);
  }
  await tools.message(m, w.context);
  const note = w.replies[0];
  assert.equal(note.content.split('\n').length, 5);
  assert.ok(note.content.length <= 2000);
  assert.doesNotMatch(note.content, /\[fake\]\(url\)|\*\*bold\*\*/);
  assert.equal(note.allowedMentions.repliedUser, false);
});

test('reminder confirmations and private pages distinguish retries, failures and current owner', async t => {
  const w = world(); t.after(() => w.db.close());
  const add = w.interaction('add', { text: 'Pick up **cake** @everyone', minutes: 5 });
  await command('reminder').execute(add, w.context);
  const row = w.db.prepare('SELECT * FROM mt_reminders').get();
  const stamp = Math.ceil(row.due_ms / 1000);
  assert.ok(add.responses[0].content.includes(`<t:${stamp}:F> (<t:${stamp}:R>)`));
  assert.match(add.responses[0].content, /reminder cancel id:1/);
  w.db.prepare("UPDATE mt_reminders SET attempts=1 WHERE id=1").run();
  const insert = w.db.prepare("INSERT INTO mt_reminders(guild_id,user_id,body,due_ms,state) VALUES('guild',?,?,?,'failed')");
  insert.run('other', 'private', 1);
  for (let j = 1; j <= 12; j++) insert.run('user', 'Earlier reminder ' + j, j);
  const list = w.interaction('list'); await command('reminder').execute(list, w.context);
  const payload = list.responses[0];
  assert.equal(list.deferred, true);
  assert.match(payload.content, /Retry <t:\d+:F> \(<t:\d+:R>\)/);
  assert.match(payload.content, /Delivery failed[\s\S]*reschedule/);
  assert.doesNotMatch(payload.content, /private|@everyone|\*\*cake\*\*/);
  assert.deepEqual(payload.allowedMentions.parse, []);
  const click = { ...list, customId: payload.components[0].components[1].data.custom_id, isButton: () => true,
    message: { flags: { has: () => true }, author: w.client.user }, async deferUpdate() {} };
  await assert.rejects(tools.component({ ...click, user: w.members.get('other').user }, w.context), /unavailable/);
  await tools.component(click, w.context);
  assert.match(list.responses.at(-1).content, /Page 2\/2[\s\S]*Earlier reminder 12/);
});

test('escaped 1,000-character reminders remain complete and within Discord limits', async t => {
  const w = world(); t.after(() => w.db.close());
  const body = '*'.repeat(1000);
  w.db.prepare("INSERT INTO mt_reminders(guild_id,user_id,body,due_ms) VALUES('guild','user',?,?)").run(body, Date.now() - 1);
  await tools.tick(w.client, w.context);
  assert.equal(w.dms[0].embeds[0].description, '\\*'.repeat(1000));
  assert.ok(w.dms[0].content.length <= 2000);
  assert.deepEqual(w.dms[0].allowedMentions.parse, []);
  assert.equal(w.db.prepare('SELECT body FROM mt_reminders').get().body, '');
});

test('highlights require consent and fresh ViewChannel plus ReadMessageHistory; no content is copied', async () => {
  const w = world();
  await tools.message(w.message(), w.context); assert.equal(w.dms.length, 0);
  await command('highlight').execute(w.interaction('add', { keyword: 'KEYWORD' }), w.context);
  w.text.access.set('user', perms(P.ViewChannel));
  await tools.message(w.message(), w.context); assert.equal(w.dms.length, 0);
  // Reset only the delivery cooldown through a separate database/runtime for the allowed case.
  const allowed = world();
  await command('highlight').execute(allowed.interaction('add', { keyword: 'keyword' }), allowed.context);
  await tools.message(allowed.message(), allowed.context);
  assert.equal(allowed.dms.length, 1);
  assert.equal(allowed.dms[0].content.includes('secret'), false);
  assert.match(allowed.dms[0].content, /discord.com\/channels\/guild\/text\/source/);
  await command('highlight').execute(allowed.interaction('clear'), allowed.context);
  assert.equal(allowed.db.prepare('SELECT count(*) AS n FROM mt_highlights').get().n, 0);
});

test('private-thread highlights require membership and parent read access', async () => {
  const w = world();
  const thread = w.channel('thread', ChannelType.PrivateThread);
  thread.parentId = 'text'; thread.access.set('user', read());
  thread.members.fetch = async () => { throw new Error('Not a member'); };
  assert.equal(await canRead(thread, w.members.get('user')), false);
  thread.members.fetch = async id => ({ id });
  assert.equal(await canRead(thread, w.members.get('user')), true);
  w.text.access.set('user', perms());
  assert.equal(await canRead(thread, w.members.get('user')), false);
});

test('withdrawing highlight consent while permission checks run prevents delivery', async () => {
  const w = world();
  await command('highlight').execute(w.interaction('add', { keyword: 'keyword' }), w.context);
  const fetch = w.guild.channels.fetch;
  w.guild.channels.fetch = async id => {
    w.db.prepare('DELETE FROM mt_highlights').run();
    return fetch(id);
  };
  await tools.message(w.message(), w.context);
  assert.equal(w.dms.length, 0);
});

function starFixture() {
  const w = world(), board = w.channel('board');
  w.db.prepare('INSERT INTO mt_starboards VALUES(?,?,?)').run('guild', 'board', 2);
  const m = w.message();
  const users = new Collection([['user', w.members.get('user').user], ['other', w.members.get('other').user], ['author', m.author], ['bot', w.client.user]]);
  w.client.user.bot = true;
  const r = { emoji: { name: '⭐', id: null }, message: m, client: w.client, users: { fetch: async () => users }, fetch: async () => r };
  m.reactions = { cache: new Collection([['⭐', r]]) };
  w.text.messages.cache.set(m.id, m);
  return { ...w, board, m, r, voters: users };
}

test('starboard refuses restricted, NSFW, and thread sources and nonpublic destinations', async () => {
  for (const variant of ['private', 'overwrite', 'nsfw', 'thread', 'destination']) {
    const w = starFixture();
    if (variant === 'private') w.text.access.set('everyone', perms());
    if (variant === 'overwrite') w.text.permissionOverwrites.cache.set('restricted', { deny: perms(P.ViewChannel) });
    if (variant === 'nsfw') w.text.nsfw = true;
    if (variant === 'thread') w.text.type = ChannelType.PublicThread;
    if (variant === 'destination') w.board.access.set('everyone', perms());
    await tools.reaction(w.r, w.members.get('user').user, w.context);
    assert.equal(w.posts.length, 0, variant);
  }
});

test('starboard counts humans excluding author, serializes duplicate adds, and removes below threshold', async () => {
  const w = starFixture();
  await Promise.all([tools.reaction(w.r, w.members.get('user').user, w.context), tools.reaction(w.r, w.members.get('other').user, w.context)]);
  assert.equal(w.posts.filter(p => !p.edited).length, 1);
  assert.match(w.posts[0].content, /\*\*2\*\*/);
  assert.match(w.posts[0].content, /stars · <https:\/\/discord.com\/channels\//);
  assert.equal(w.posts[0].content.includes('secret'), false);
  assert.equal(w.posts[0].embeds, undefined);
  w.voters.delete('other');
  await tools.reactionRemove(w.r, w.members.get('other').user, w.context);
  assert.equal(w.deleted.length, 1);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_stars').get().n, 0);
});

test('maintenance removes starboard links when a public source becomes restricted', async () => {
  const w = starFixture();
  await tools.reaction(w.r, w.members.get('user').user, w.context);
  w.text.access.set('everyone', perms());
  await tools.tick(w.client, w.context);
  assert.equal(w.deleted.length, 1);
});

test('maintenance reconciles bulk reaction clears without an individual remove event', async () => {
  const w = starFixture();
  await tools.reaction(w.r, w.members.get('user').user, w.context);
  w.m.reactions.cache.clear();
  await tools.tick(w.client, w.context);
  assert.equal(w.deleted.length, 1);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_stars').get().n, 0);
});

test('forms bind modal sessions to the submitting member, expire, and prevent replay', async () => {
  const w = world();
  w.db.prepare('INSERT INTO mt_forms(guild_id,name,prompt,channel_id) VALUES(?,?,?,?)').run('guild', 'feedback', 'Response', 'staff');
  const open = w.interaction('submit', { name: 'feedback' });
  await command('form').execute(open, w.context);
  const submit = id => {
    const i = w.interaction(null, {}, id); i.isModalSubmit = () => true; i.customId = open.modal.custom_id;
    i.fields = { getTextInputValue: () => 'A private response' }; return i;
  };
  await tools.component(submit('other'), w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_submissions').get().n, 0);
  await tools.component(submit('user'), w.context);
  await tools.component(submit('user'), w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_submissions').get().n, 1);
  const expired = w.interaction('submit', { name: 'feedback' });
  await command('form').execute(expired, w.context);
  w.db.prepare('UPDATE mt_form_sessions SET expires_ms=1').run();
  const i = submit('user'); i.customId = expired.modal.custom_id;
  await tools.component(i, w.context);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_submissions').get().n, 1);
});

function queueForm(w, channel = 'staff') {
  const result = w.db.prepare('INSERT INTO mt_forms(guild_id,name,prompt,channel_id) VALUES(?,?,?,?)').run('guild', 'feedback', 'Response', channel);
  w.db.prepare('INSERT INTO mt_submissions(guild_id,user_id,form_id,form_name,channel_id,body,created_ms,due_ms) VALUES(?,?,?,?,?,?,?,?)')
    .run('guild', 'user', Number(result.lastInsertRowid), 'feedback', channel, '@everyone private feedback', Date.now(), 1);
}

test('form delivery rechecks private staff access, retries, and erases delivered response bodies', async () => {
  const w = world(), staff = w.channel('staff'); queueForm(w);
  const now = Date.now();
  await tools.tick(w.client, w.context, now);
  assert.equal(w.posts.length, 0);
  assert.equal(w.db.prepare('SELECT state FROM mt_submissions').get().state, 'pending');
  staff.access.set('everyone', perms());
  await tools.tick(w.client, w.context, now + 60001);
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.posts[0].allowedMentions.parse, []);
  assert.match(w.posts[0].embeds[0].data.description, /private feedback/);
  assert.doesNotMatch(w.posts[0].embeds[0].data.description, /@everyone/);
  assert.equal(w.db.prepare('SELECT body FROM mt_submissions').get().body, '');
});

test('removed or rerouted forms cancel queued responses instead of forwarding to a different audience', async () => {
  for (const remove of [true, false]) {
    const w = world(), staff = w.channel('staff'); staff.access.set('everyone', perms()); queueForm(w);
    if (remove) w.db.prepare('DELETE FROM mt_forms').run();
    else w.db.prepare("UPDATE mt_forms SET channel_id='different'").run();
    await tools.tick(w.client, w.context);
    assert.equal(w.posts.length, 0);
    assert.equal(w.db.prepare('SELECT state FROM mt_submissions').get().state, 'canceled');
  }
});

test('server configuration checks actual Manage Server and channel permissions', async () => {
  const w = world(); w.channel('board');
  const denied = w.interaction('set', { channel: 'board', threshold: 2 }, 'user', 'starboard');
  denied.memberPermissions = all();
  await assert.rejects(command('servertools').execute(denied, w.context), /Manage Server/);
  const admin = w.members.get('admin'); admin.permissions = perms(P.ManageGuild);
  w.channels.get('board').access.set('admin', read());
  await assert.rejects(command('servertools').execute(w.interaction('set', { channel: 'board', threshold: 2 }, 'admin', 'starboard'), w.context), /Manage Channels/);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_starboards').get().n, 0);
});

test('voice rooms copy lobby overwrites without owner privileges and reuse the existing room', async () => {
  const w = world(), lobby = w.channel('lobby', ChannelType.GuildVoice);
  lobby.access.set('user', perms(P.ViewChannel, P.Connect));
  lobby.permissionOverwrites.cache.set('everyone', { id: 'everyone', type: 0, allow: perms(P.Connect), deny: perms(P.ManageChannels) });
  w.db.prepare('INSERT INTO mt_voice_config VALUES(?,?,?)').run('guild', lobby.id, 4);
  const user = w.members.get('user'); user.voice.channelId = lobby.id;
  const create = w.guild.channels.create;
  w.guild.channels.create = async options => { const room = await create(options); room.access.set('user', perms(P.ViewChannel, P.Connect)); return room; };
  const update = () => tools.voiceStateUpdate({ channelId: null }, { guild: w.guild, id: 'user', channelId: lobby.id, member: user }, w.context);
  await update();
  assert.equal(w.created.length, 1);
  assert.equal(w.created[0].permissionOverwrites.length, 1);
  assert.equal(w.created[0].permissionOverwrites[0].id, 'everyone');
  assert.equal(w.created[0].permissionOverwrites[0].deny, P.ManageChannels);
  user.voice.channelId = lobby.id;
  await update(); assert.equal(w.created.length, 1);
  const room = w.channels.get('room-1'); room.members.clear(); w.guild.voiceStates.cache.clear();
  w.db.prepare('UPDATE mt_voice_rooms SET created_ms=1').run();
  const unrelated = w.channel('unrelated', ChannelType.GuildVoice);
  await tools.tick(w.client, w.context);
  assert.deepEqual(w.deleted, ['room-1']); assert.equal(w.channels.has(unrelated.id), true);
});

test('occupied voice rooms survive maintenance; inaccessible rooms keep their ownership record', async () => {
  const w = world(), room = w.channel('room', ChannelType.GuildVoice);
  w.db.prepare('INSERT INTO mt_voice_rooms VALUES(?,?,?,?,?)').run('guild', 'user', room.id, 'lobby', 1);
  room.members.set('user', w.members.get('user'));
  await tools.tick(w.client, w.context);
  assert.equal(w.deleted.length, 0);
  room.members.clear();
  const fetch = w.guild.channels.fetch;
  w.guild.channels.fetch = async id => { if (id === 'room') throw Object.assign(new Error('Missing Access'), { code: 50001 }); return fetch(id); };
  await tools.tick(w.client, w.context, Date.now() + 60001);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_voice_rooms').get().n, 1);
});

test('statistics rename only configured voice channels and throttle updates', async () => {
  const w = world(); w.channel('counter', ChannelType.GuildVoice);
  w.db.prepare('INSERT INTO mt_counters(guild_id,kind,channel_id) VALUES(?,?,?)').run('guild', 'members', 'counter');
  const now = Date.now();
  await tools.tick(w.client, w.context, now);
  assert.deepEqual(w.renamed, ['Members: 12']);
  w.guild.memberCount = 13;
  await tools.tick(w.client, w.context, now + 599999);
  assert.equal(w.renamed.length, 1);
  await tools.tick(w.client, w.context, now + 600001);
  assert.deepEqual(w.renamed, ['Members: 12', 'Members: 13']);
});

test('named counters coexist with the original slot and stop independently', async t => {
  const w = world();
  t.after(() => w.db.close());
  const run = (sub, values) => command('servertools').execute(w.interaction(sub, values, 'admin', 'counter'), w.context);
  for (const id of ['one', 'two', 'external']) w.channel(id, ChannelType.GuildVoice);
  await run('set', { kind: 'members', channel: 'one' });
  await run('set', { kind: 'members', channel: 'two', slot: 'lobby', template: 'Lobby · {count}' });
  await run('set', { kind: 'github-stars', channel: 'external', source: 'discordjs/discord.js' });
  const list = w.interaction('list', {}, 'admin', 'counter');
  await command('servertools').execute(list, w.context);
  assert.match(list.responses[0].content, /members:lobby · <#two>/);
  assert.match(list.responses[0].content, /discordjs\/discord.js/);
  assert.match(list.responses[0].content, /plain · Lobby · \{count\}/);
  assert.deepEqual(list.responses[0].allowedMentions.parse, []);
  assert.equal(w.db.prepare('SELECT source FROM mt_counter_sources').get().source, 'discordjs/discord.js');
  await assert.rejects(run('set', { kind: 'github-stars', channel: 'external', source: 'https://example.org' }), /valid public source/);
  await run('remove', { kind: 'github-stars' });
  await tools.tick(w.client, w.context);
  assert.deepEqual(w.renamed.sort(), ['Lobby · 12', 'Members: 12']);
  await run('remove', { kind: 'members', slot: 'lobby' });
  assert.equal(w.db.prepare('SELECT channel_id FROM mt_counters').get().channel_id, 'one');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM mt_counter_sources').get().n, 0);
});

test('provider counters validate visible numeric counts and keep the YouTube key out of the URL', async () => {
  const { externalMetric } = require('../src/member-tools/counters');
  const source = 'UC' + 'a'.repeat(22);
  await assert.rejects(externalMetric('youtube-subs', source, {}), /Configure YOUTUBE/);
  const env = { YOUTUBE_DATA_API_KEY: 'fixture' };
  const result = await externalMetric('youtube-subs', source, env, async (url, options) => {
    assert.ok(!url.includes('fixture'));
    assert.equal(options.headers['X-Goog-Api-Key'], 'fixture');
    return JSON.stringify({ items: [{ statistics: { subscriberCount: '1500', hiddenSubscriberCount: false } }] });
  });
  assert.equal(result, 1500);
  for (const stats of [{ hiddenSubscriberCount: true, subscriberCount: '1500' }, {}])
    await assert.rejects(externalMetric('youtube-subs', source, env, async () => JSON.stringify({ items: [{ statistics: stats }] })), /public count/);
  await assert.rejects(externalMetric('steam-players', '440', {}, async () => '{"response":{"result":0}}'), /public count/);
  assert.equal(await externalMetric('github-stars', 'a/b', {}, async () => '{"stargazers_count":0}'), 0);
});
