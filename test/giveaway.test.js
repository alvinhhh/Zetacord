const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PermissionFlagsBits: P, PermissionsBitField, MessageFlags } = require('discord.js');
const store = require('../src/engagement/store');
const feature = require('../src/engagement');

let db; let serial;
beforeEach(() => { db = new DatabaseSync(':memory:'); store.init(db); serial = 0; });
afterEach(() => db.close());
const start = (id = 'draw', now = 1000, options = {}) => store.transaction(db, () =>
  store.startGiveaway(db, 'g', id, 'channel', `message-${id}`, 'Prize', 60, 2, now, options));
const update = (action, now, changes = {}, id = 'draw') => store.transaction(db, () => store.updateGiveaway(db, 'g', id, action, now, changes));
function interaction(action, values = {}, permissions = 0n) {
  const replies = [];
  const i = { id: `interaction${++serial}`, guildId: 'g', channelId: 'channel', user: { id: 'alice' },
    guild: { id: 'g', members: { async fetch() { return { user: { bot: false }, roles: { cache: new Map([['123', {}]]) } }; } } },
    channel: { isThread: () => false }, memberPermissions: new PermissionsBitField(permissions),
    appPermissions: new PermissionsBitField(P.ViewChannel | P.SendMessages),
    options: { getSubcommand: () => action, getString: name => values[name] ?? null, getInteger: name => values[name] ?? null,
      getRole: name => values[name] ?? null },
    client: { user: { id: 'bot' }, channels: { async fetch() { return { guildId: 'g', messages: { async fetch() {
      return { author: { id: 'bot' }, async edit(data) { replies.push({ announcement: data }); } };
    } } }; } } },
    async deferReply(data) { i.deferred = true; replies.push(data); },
    async reply(data) { replies.push(data); }, async editReply(data) { replies.push(data); },
    async fetchReply() { return { id: 'posted' }; }, replies };
  return i;
}
async function execute(i) {
  await feature.commands.find(command => command.data.name === 'giveaway').execute(i, { db });
  return i.replies.at(-1);
}

test('upgrade retains old giveaway table definitions, entries and completed draw history', () => {
  start(); store.enter(db, 'g', 'draw', 'alice', 2000);
  store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000));
  const before = store.giveaway(db, 'g', 'draw');
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='engagement_giveaways'").get().sql;
  db.exec('DROP TABLE engagement_giveaway_options');
  store.init(db); store.init(db);
  assert.deepEqual(store.giveaway(db, 'g', 'draw'), before);
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name='engagement_giveaways'").get().sql, schema);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  assert.deepEqual(store.giveawayOptions(db, 'g', 'draw'), { required_role_id: null, remaining_ms: null });
});

test('pause freezes the remaining timer across reinitialization and ticks; resume retains entries', async () => {
  start(); store.enter(db, 'g', 'draw', 'alice', 2000);
  update('pause', 11000);
  assert.equal(store.giveawayOptions(db, 'g', 'draw').remaining_ms, 50000);
  assert.throws(() => store.enter(db, 'g', 'draw', 'bob', 12000), /closed/);
  store.init(db);
  const edits = [];
  const client = interaction('info').client;
  client.channels.fetch = async () => ({ guildId: 'g', messages: { async fetch() {
    return { author: { id: 'bot' }, async edit(data) { edits.push(data); } };
  } } });
  await feature.tick(client, { db }, 200000);
  assert.equal(store.giveaway(db, 'g', 'draw').status, 'paused');
  assert.deepEqual(edits[0].components, []);
  assert.match(edits[0].content, /Paused/);
  update('resume', 200000);
  assert.equal(store.giveaway(db, 'g', 'draw').ends_at, 250000);
  assert.equal(store.giveawayOptions(db, 'g', 'draw').remaining_ms, null);
  store.enter(db, 'g', 'draw', 'bob', 249999);
  assert.throws(() => store.enter(db, 'g', 'draw', 'carol', 250000), /closed/);
  store.transaction(db, () => store.draw(db, 'g', 'draw', false, 250000));
  assert.deepEqual(new Set(JSON.parse(store.giveaway(db, 'g', 'draw').winners)), new Set(['alice', 'bob']));
});

test('editing changes prize, winner count and remaining time, preserving entries and role requirement', () => {
  start('draw', 1000, { requiredRole: '123' });
  store.enter(db, 'g', 'draw', 'alice', 2000, ['123']);
  update('edit', 3000, { prize: ' New prize ', duration: 120, count: 3 });
  assert.equal(store.giveaway(db, 'g', 'draw').ends_at, 123000);
  assert.equal(store.giveaway(db, 'g', 'draw').prize, 'New prize');
  assert.equal(store.giveaway(db, 'g', 'draw').winner_count, 3);
  update('pause', 23000); update('edit', 40000, { duration: 180 });
  update('resume', 1000000);
  assert.equal(store.giveaway(db, 'g', 'draw').ends_at, 1180000);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  assert.equal(store.giveawayOptions(db, 'g', 'draw').required_role_id, '123');
  assert.throws(() => update('edit', 1000001, {}), /Choose/);
  assert.throws(() => update('edit', 1000001, { duration: 0 }), /duration/);
  assert.throws(() => update('edit', 1000001, { count: 21 }), /winners/);
  assert.throws(() => update('edit', 1000001, { prize: ' ' }), /description/);
});

test('cancel retains entries without winners, blocks draws and cannot resurrect terminal giveaways', async () => {
  start(); store.enter(db, 'g', 'draw', 'alice', 2000);
  update('cancel', 3000); update('cancel', 4000);
  await feature.tick(interaction('info').client, { db }, 1000000);
  const row = store.giveaway(db, 'g', 'draw');
  assert.equal(row.status, 'cancelled'); assert.equal(row.round, 0); assert.equal(row.winners, '[]');
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  for (const action of ['pause', 'resume', 'edit']) assert.throws(() => update(action, 5000, { prize: 'New' }), /ended or been cancelled/);
  for (const reroll of [true, false]) assert.throws(() => store.draw(db, 'g', 'draw', reroll, 5000), /cancelled/);
  assert.throws(() => store.enter(db, 'g', 'draw', 'bob', 5000), /closed/);
  start('ended'); store.transaction(db, () => store.draw(db, 'g', 'ended', false, 2000));
  assert.throws(() => update('cancel', 3000, {}, 'ended'), /ended or been cancelled/);
});

test('exact deadline blocks edits and pause; paused giveaways count toward the active limit', () => {
  start();
  for (const action of ['pause', 'edit']) assert.throws(() => update(action, 61000, { prize: 'Late' }), /deadline/);
  update('pause', 60000);
  for (let index = 1; index < 20; index++) start(`draw${index}`);
  assert.throws(() => start('extra'), /20 open or paused/);
  update('cancel', 62000); start('extra');
  assert.equal(store.listGiveaways(db, 'g').total, 20);
});

test('entry withdrawal is scoped to the actor, repeatable, and works while paused', () => {
  start(); store.enter(db, 'g', 'draw', 'alice', 2000); store.enter(db, 'g', 'draw', 'bob', 2000);
  update('pause', 3000);
  store.transaction(db, () => store.leaveGiveaway(db, 'g', 'draw', 'alice', 4000));
  store.transaction(db, () => store.leaveGiveaway(db, 'g', 'draw', 'alice', 4000));
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  update('resume', 5000); store.enter(db, 'g', 'draw', 'alice', 6000);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 2);
  assert.throws(() => store.leaveGiveaway(db, 'other', 'draw', 'alice', 6000), /unavailable/);
  assert.throws(() => store.leaveGiveaway(db, 'g', 'draw', 'alice', 63000), /closed/);
});

test('lookup accepts stored ID, announcement ID and same-server links only', () => {
  start();
  for (const id of ['draw', 'message-draw', 'https://discord.com/channels/g/channel/message-draw',
    'https://canary.discord.com/channels/g/channel/message-draw?jump=true']) assert.equal(store.findGiveaway(db, 'g', id).giveaway_id, 'draw');
  assert.throws(() => store.findGiveaway(db, 'g', 'https://discord.com/channels/other/channel/message-draw'), /not found/);
  assert.equal(store.findGiveaway(db, 'g', 'https://discord.com/channels/g/copied/message-draw'), undefined);
  assert.equal(store.findGiveaway(db, 'other', 'message-draw'), undefined);
});

test('list defaults to all active giveaways with pagination; past results remain accessible', () => {
  for (let index = 0; index < 20; index++) start(`draw${index}`, 1000 + index);
  update('pause', 3000, {}, 'draw0'); update('cancel', 3000, {}, 'draw1');
  store.transaction(db, () => store.draw(db, 'g', 'draw2', false, 3000));
  const first = store.listGiveaways(db, 'g'); const second = store.listGiveaways(db, 'g', 'active', 2);
  assert.equal(first.total, 18); assert.equal(first.rows.length, 10); assert.equal(second.rows.length, 8);
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.giveaway_id)).size, 18);
  assert.ok([...first.rows, ...second.rows].some(row => row.status === 'paused'));
  assert.equal(store.listGiveaways(db, 'g', 'all').total, 20);
  assert.equal(store.listGiveaways(db, 'g', 'ended').rows[0].giveaway_id, 'draw2');
  assert.equal(store.listGiveaways(db, 'g', 'cancelled').rows[0].giveaway_id, 'draw1');
  assert.equal(store.listGiveaways(db, 'other').total, 0);
});

test('public giveaway schemas expose controls; every management command requires Manage Server', async () => {
  const schema = feature.commands.find(command => command.data.name === 'giveaway').data.toJSON();
  for (const name of ['pause', 'resume', 'cancel', 'edit', 'info', 'leave']) assert.ok(schema.options.some(option => option.name === name));
  start('draw', Date.now());
  for (const action of ['pause', 'resume', 'cancel', 'edit', 'end', 'reroll']) {
    const i = interaction(action, { id: 'draw', prize: 'Bad' });
    assert.match((await execute(i)).content, /Manage Server/);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  }
  assert.equal(store.giveaway(db, 'g', 'draw').version, 1);
});

test('start publishes the optional role requirement; staff controls edit the same announcement', async () => {
  const i = interaction('start', { prize: 'Prize', minutes: 1, 'required-role': { id: '123' } }, P.ManageGuild | P.ViewChannel | P.SendMessages);
  await execute(i);
  assert.equal(store.giveawayOptions(db, 'g', i.id).required_role_id, '123');
  assert.match(i.replies.at(-1).content, /Required role when entering: <@&123>/);
  assert.equal(i.replies[0].flags, undefined);
  const button = interaction('');
  Object.assign(button, { customId: `eng:giveaway:${i.id}`, message: { id: 'posted', author: { id: 'bot' } } });
  await feature.component(button, { db });
  assert.equal(store.giveawayEntries(db, 'g', i.id), 1);
  const leave = interaction('leave', { id: 'posted' });
  assert.match((await execute(leave)).content, /withdrawn/);
  assert.equal(store.giveawayEntries(db, 'g', i.id), 0);
  for (const action of ['pause', 'resume', 'cancel']) {
    const control = interaction(action, { id: 'posted' }, P.ManageGuild);
    await execute(control);
    const announcement = control.replies.find(reply => reply.announcement).announcement;
    assert.equal(announcement.components.length, action === 'resume' ? 1 : 0);
    assert.match(control.replies.at(-1).content, action === 'pause' ? /paused/ : action === 'resume' ? /resumed/ : /cancelled/);
  }
  assert.equal(store.giveaway(db, 'g', i.id).status, 'cancelled');
});

test('role-gated slash and button entries fetch fresh roles and reject role loss or departed members', async () => {
  start('draw', Date.now(), { requiredRole: '123' });
  for (const button of [false, true]) {
    const i = interaction('enter', { id: 'draw' });
    i.guild.members.fetch = async options => {
      assert.ok(i.deferred); assert.deepEqual(options, { user: 'alice', force: true });
      return { roles: { cache: new Map() } };
    };
    if (button) {
      Object.assign(i, { customId: 'eng:giveaway:draw', message: { id: 'message-draw', author: { id: 'bot' } } });
      assert.equal(await feature.component(i, { db }), true);
    } else await execute(i);
    assert.match(i.replies.at(-1).content, /need <@&123>/);
  }
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 0);
  const departed = interaction('enter', { id: 'draw' });
  departed.guild.members.fetch = async () => { throw Object.assign(new Error('unknown'), { code: 10007 }); };
  assert.match((await execute(departed)).content, /no longer/);
  const good = interaction('enter', { id: 'message-draw' });
  assert.match((await execute(good)).content, /Entry saved/);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  // A pause racing the network fetch is rechecked inside the atomic mutation.
  const racing = interaction('enter', { id: 'draw' }); racing.user.id = 'bob';
  racing.guild.members.fetch = async () => { update('pause', Date.now()); return { roles: { cache: new Map([['123', {}]]) } }; };
  assert.match((await execute(racing)).content, /closed/);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
});

test('entry feedback gives the current count, withdrawal command, role and deadline without pinging', async () => {
  start('draw', Date.now(), { requiredRole: '123' });
  const saved = await execute(interaction('enter', { id: 'draw' }));
  assert.match(saved.content, /Entry saved.*1 entry\nEnds <t:\d+:F> \(<t:\d+:R>\).*<@&123>/);
  assert.match(saved.content, /\/giveaway leave id:draw/);
  const button = Object.assign(interaction(''), { customId: 'eng:giveaway:draw', message: { id: 'message-draw', author: { id: 'bot' } } });
  await feature.component(button, { db });
  assert.equal(button.replies[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(button.replies.at(-1).allowedMentions, { parse: [] });
  assert.match(button.replies.at(-1).content, /Already entered.*1 entry/);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 1);
  update('pause', Date.now());
  assert.match((await execute(interaction('enter', { id: 'draw' }))).content, /paused/);
  assert.match((await execute(interaction('info', { id: 'draw' }))).content, /Your entry: saved.*giveaway leave/);
});

test('a failed role lookup gives a private retry hint and does not add an entry', async () => {
  start('draw', Date.now(), { requiredRole: '123' });
  const i = interaction('enter', { id: 'draw' });
  i.guild.members.fetch = async () => { throw new Error('service unavailable'); };
  const reply = await execute(i);
  assert.match(reply.content, /could not be verified.*Try again/);
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(store.giveawayEntries(db, 'g', 'draw'), 0);
});

test('a passed deadline closes entry guidance before the scheduler runs and the result shows a final entry count', async () => {
  start('draw', 1000);
  const info = await execute(interaction('info', { id: 'draw' }));
  assert.match(info.content, /Entries closed.*Awaiting draw/);
  assert.doesNotMatch(info.content, /\/giveaway enter/);
  assert.match((await execute(interaction('list'))).content, /awaiting draw/);
  const i = interaction('end', { id: 'draw' }, P.ManageGuild);
  await execute(i);
  const closed = i.replies.find(r => r.announcement).announcement;
  assert.match(closed.content, /Draw 1[\s\S]*No eligible entries[\s\S]*Entries: 0/);
  assert.deepEqual(closed.components, []);
  assert.deepEqual(closed.allowedMentions, { parse: [] });
});

test('management commands replay safely, show current details, and retry failed announcement edits', async () => {
  start('draw', Date.now());
  const i = interaction('edit', { id: 'draw', prize: '@everyone **New**', minutes: 5, winners: 4 }, P.ManageGuild);
  i.client.channels.fetch = async () => { throw new Error('offline'); };
  assert.match((await execute(i)).content, /pending/);
  await execute(i);
  const row = store.giveaway(db, 'g', 'draw');
  assert.equal(row.version, 2); assert.equal(row.delivery_attempts, 1);
  assert.equal(row.winner_count, 4); assert.equal(row.prize, '@everyone **New**');
  const info = await execute(interaction('info', { id: 'https://discord.com/channels/g/channel/message-draw' }));
  assert.match(info.content, /Your entry: none/); assert.match(info.content, /Entries: 0/);
  assert.ok(!info.content.includes('@everyone')); assert.deepEqual(info.allowedMentions, { parse: [] });
  await feature.tick(interaction('info').client, { db }, row.delivery_at);
  assert.equal(store.giveaway(db, 'g', 'draw').displayed_version, 2);
});

test('list and info stay under Discord limits for maximum-length IDs and escaped prizes', async () => {
  const guild = '1'.repeat(24); const channel = '2'.repeat(24); const message = '3'.repeat(24);
  for (let index = 0; index < 20; index++) store.transaction(db, () =>
    store.startGiveaway(db, guild, String(index).padStart(24, '0'), channel, message, '*'.repeat(200), 60, 20, Date.now()));
  for (const page of [1, 2]) {
    const i = interaction('list', { page }); i.guild.id = guild; i.guildId = guild;
    const reply = await execute(i); assert.ok(reply.content.length <= 2000, reply.content.length);
  }
  const id = '0'.repeat(24);
  store.transaction(db, () => {
    for (let index = 0; index < 20; index++) store.enter(db, guild, id, String(index).padStart(24, '4'), Date.now());
    store.draw(db, guild, id, false, Date.now());
  });
  const i = interaction('info', { id }); i.guild.id = guild; i.guildId = guild;
  const reply = await execute(i); assert.ok(reply.content.length <= 2000, reply.content.length);
});

test('concurrent SQLite connections cannot exceed the entry cap or duplicate a member', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'zetacord-giveaway-'));
  const path = join(directory, 'entries.sqlite'); const disk = new DatabaseSync(path);
  try {
    disk.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000'); store.init(disk);
    store.startGiveaway(disk, 'g', 'draw', 'channel', 'announcement', 'Prize', 60, 2, Date.now());
    store.transaction(disk, () => {
      const insert = disk.prepare('INSERT INTO engagement_entries VALUES (?,?,?,?)');
      for (let index = 0; index < 9990; index++) insert.run('g', 'draw', `seed${index}`, 1000);
    });
    const workerSource = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const store = require(workerData.store); const db = new DatabaseSync(workerData.path);
      db.exec('PRAGMA busy_timeout=5000');
      try {
        for (let index = 0; index < 20; index++) {
          try { store.enter(db, 'g', 'draw', index % 2 ? 'shared' : workerData.worker + '-' + index, Date.now()); }
          catch (error) { if (!(error instanceof store.InputError) || !/10,000/.test(error.message)) throw error; }
        }
        parentPort.postMessage('done');
      } finally { db.close(); }
    `;
    await Promise.all(Array.from({ length: 4 }, (_, worker) => new Promise((resolve, reject) => {
      const child = new Worker(workerSource, { eval: true, workerData: { path, worker, store: require.resolve('../src/engagement/store') } });
      child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`)));
    })));
    assert.equal(store.giveawayEntries(disk, 'g', 'draw'), 10000);
    assert.equal(disk.prepare("SELECT COUNT(*) AS n FROM engagement_entries WHERE user_id='shared'").get().n, 1);
    const row = store.transaction(disk, () => store.draw(disk, 'g', 'draw', false, Date.now()));
    assert.equal(row.winners.length, 2); assert.equal(new Set(row.winners).size, 2);
  } finally { disk.close(); rmSync(directory, { recursive: true, force: true }); }
});
