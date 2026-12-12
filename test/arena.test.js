'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const collection = require('../src/collection');
const arena = require('../src/arena');
const { match, finish, atomic } = require('../src/arena/store');
const { fighter, act } = require('../src/arena/game');
const ids = { guild: '100000000000000001', a: '100000000000000002', b: '100000000000000003', bot: '100000000000000004', channel: '100000000000000005', other: '100000000000000006', outsider: '100000000000000007' };
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path); collection.init(db); arena.init(db); let closed = false; t.after(() => { if (!closed) db.close(); });
  const events = [], values = {}, messages = new Map(); let sequence = 0;
  const guild = { id: ids.guild }, all = () => new PermissionsBitField(P.Administrator);
  const members = new Map([ids.a, ids.b, ids.bot, ids.outsider].map(id => [id, { id, guild, user: { id, username: id === ids.a ? 'One' : 'Two', bot: id === ids.bot }, permissions: all() }]));
  guild.members = { async fetch({ user }) { const m = members.get(user); if (!m) throw Object.assign(new Error('gone'), { code: 10007 }); return m; }, async fetchMe() { return members.get(ids.bot); } };
  const channel = { id: ids.channel, guildId: guild.id, guild, type: ChannelType.GuildText, denied: new Set(), permissionsFor(m) { return this.denied.has(m.id) ? new PermissionsBitField() : all(); }, async send(payload) { const message = { id: String(200000000000000000n + BigInt(sequence++)), payload }; messages.set(message.id, message); events.push(['send', message]); return message; } };
  guild.channels = { async fetch(id) { return id === channel.id ? channel : null; } };
  for (const [user, card, name] of [[ids.a, 'arena-one', 'Mica Weaver'], [ids.b, 'arena-two', 'Copper Warden']]) {
    db.prepare('INSERT OR IGNORE INTO cards VALUES(?,?,?,?,?)').run(guild.id, card, name, 'Lantern Reach', 'game');
    db.prepare('INSERT OR IGNORE INTO card_owners VALUES(?,?,?)').run(guild.id, card, user);
    db.prepare('INSERT OR IGNORE INTO card_players(guild,user,gems) VALUES(?,?,50)').run(guild.id, user);
    db.prepare('INSERT OR IGNORE INTO card_preferences(guild,user,card,points) VALUES(?,?,?,3)').run(guild.id, user, card);
    db.prepare('INSERT OR IGNORE INTO arena_profiles(guild,user,card) VALUES(?,?,?)').run(guild.id, user, card);
  }
  const context = { db, client: { user: members.get(ids.bot).user }, config: { server: { id: guild.id } } };
  const interaction = { guild, guildId: guild.id, channelId: channel.id, channel, user: members.get(ids.a).user,
    options: { getSubcommand: () => values.sub ?? 'challenge', getUser: () => values.member ?? members.get(ids.b).user, getString: key => values[key] ?? null },
    async deferReply(p) { this.deferred = true; events.push(['defer', p]); }, async editReply(p) { events.push(['reply', p]); } };
  const current = () => db.prepare('SELECT * FROM arena_matches WHERE guild=? ORDER BY created DESC,rowid DESC LIMIT 1').get(guild.id);
  const run = () => arena.commands[0].execute(interaction, context);
  const control = (row, action, user = row.state === 'pending' ? row.b : row.next_user, extra = {}) => ({ guild, guildId: guild.id, channelId: row.channel, user: members.get(user)?.user ?? { id: user }, message: { id: row.message }, customId: `arena:${row.id}:${row.version}:${action}`, async deferUpdate() { this.deferred = true; }, async editReply(p) { events.push(['update', p]); messages.get(this.message.id).payload = p; }, ...extra });
  const click = async (action, user, extra) => { await arena.component(control(current(), action, user, extra), context); return current(); };
  const start = async () => { await run(); await click('accept'); return current(); };
  return { db, events, values, messages, guild, members, channel, context, interaction, run, control, click, current, start, close: () => { db.close(); closed = true; } };
}
function assets(db) { return ['card_owners', 'card_players', 'card_preferences'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY guild,user${table === 'card_preferences' ? ',card' : ''}`).all()); }
test('arena slash command and component layouts serialize within Discord limits', async t => {
  const f = fixture(t), data = arena.commands[0].data.toJSON(); assert.equal(data.dm_permission, false); assert.equal(data.name, 'arena');
  assert.deepEqual(data.options.map(s => s.name), ['select', 'profile', 'train', 'challenge', 'status', 'resume', 'rankings']);
  await f.start(); const layout = f.events.filter(e => e[0] === 'update').at(-1)[1]; assert.equal(layout.components[0].toJSON().components.length, 5); assert.deepEqual(layout.allowedMentions.parse, []);
});
test('selection and training require current server ownership and keep all collection assets unchanged', async t => {
  const f = fixture(t), before = assets(f.db); f.values.sub = 'select'; f.values.id = 'arena-two'; await assert.rejects(f.run(), /currently own/);
  f.values.id = 'arena-one'; await f.run(); f.values.sub = 'train'; await f.run();
  assert.equal(f.db.prepare('SELECT drills FROM arena_training').get().drills, 1); await assert.rejects(f.run(), /Next drill/);
  assert.deepEqual(assets(f.db), before);
  f.db.prepare('UPDATE arena_training SET drills=20,train_at=0').run(); await assert.rejects(f.run(), /20 drills/);
});
test('character stats use bounded personal training and cannot overflow', () => {
  assert.equal(fighter({ name: 'x' }, 0).max, 90); assert.equal(fighter({ name: 'x' }, 999).max, 130); assert.equal(fighter({ name: 'x' }, 20).power, 17); assert.equal(fighter({ name: 'x' }, -5).max, 90);
});
test('challenge requires two human members, selected ownership and available channel permissions', async t => {
  const f = fixture(t); f.values.member = f.members.get(ids.a).user; await assert.rejects(f.run(), /another human/);
  f.values.member = f.members.get(ids.bot).user; await assert.rejects(f.run(), /another human/);
  f.values.member = f.members.get(ids.b).user; f.channel.denied.add(ids.b); await assert.rejects(f.run(), /human members/); f.channel.denied.clear();
  f.db.prepare('DELETE FROM card_owners WHERE user=?').run(ids.b); await assert.rejects(f.run(), /currently own/); assert.equal(f.current(), undefined);
});
test('challenge acceptance binds recipient, channel, guild, original message and revision', async t => {
  const f = fixture(t); await f.run(); const row = f.current();
  for (const i of [f.control(row, 'accept', ids.a), f.control(row, 'accept', ids.outsider), f.control(row, 'accept', ids.b, { channelId: ids.other }), f.control(row, 'accept', ids.b, { message: { id: 'copied' } }), f.control(row, 'accept', ids.b, { guildId: 'other' })]) await assert.rejects(arena.component(i, f.context));
  await f.click('accept'); assert.equal(f.current().state, 'active'); await assert.rejects(arena.component(f.control(row, 'accept'), f.context), /out of date/);
});
test('pending challenges can be declined or withdrawn only by the proper member', async t => {
  const f = fixture(t); await f.run(); await assert.rejects(f.click('withdraw', ids.b), /other player/); await f.click('decline', ids.b); assert.equal(f.current().rated, 0); assert.equal(f.current().state, 'finished');
  f.db.prepare('UPDATE arena_profiles SET challenge_at=0').run(); await f.run(); await f.click('withdraw', ids.a); assert.match(f.current().result, /withdrawn/);
});
test('one live match per member blocks concurrent challenges, selection and training', async t => {
  const f = fixture(t); await Promise.allSettled([f.run(), f.run()]); assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_matches').get().n, 1);
  f.values.sub = 'train'; await assert.rejects(f.run(), /during/); f.values.sub = 'select'; f.values.id = 'arena-one'; await assert.rejects(f.run(), /current match/);
});
test('turn authority, focus costs and stale concurrent clicks prevent double moves', async t => {
  const f = fixture(t); const row = await f.start(), other = row.next_user === row.a ? row.b : row.a;
  await assert.rejects(f.click('strike', other), /your turn/); await assert.rejects(f.click('arc'), /2 focus/); assert.equal(f.current().turns, 0);
  const i = f.control(row, 'strike'); const results = await Promise.allSettled([arena.component(i, f.context), arena.component(i, f.context)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(f.current().turns, 1); assert.equal(f.current().next_user, other);
});
test('abilities spend focus, apply wards and keep the match bounded', async t => {
  const f = fixture(t); await f.start(); await f.click('ward'); await f.click('strike'); await f.click('ward'); await f.click('strike');
  const before = JSON.parse(f.current().combat); await f.click('arc'); const after = JSON.parse(f.current().combat); const actor = f.current().next_user === ids.a ? 'b' : 'a'; assert.equal(after[actor].focus, before[actor].focus - 2);
  while (f.current().state === 'active') await f.click('ward'); assert.equal(f.current().turns, 24); assert.equal(f.current().rated, 1);
});
test('ownership or participant access changes close a match without ranking or asset changes', async t => {
  const f = fixture(t); await f.start(); f.db.prepare('UPDATE card_owners SET user=? WHERE card=?').run(ids.outsider, 'arena-one');
  await f.click('strike'); assert.equal(f.current().state, 'finished'); assert.equal(f.current().rated, 0); assert.match(f.current().result, /ownership/); assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_rankings').get().n, 0);
});
test('expiry frees members, rejects old controls and gives no timeout points', async t => {
  const f = fixture(t); await f.start(); const row = f.current(); f.db.prepare('UPDATE arena_matches SET expires=0').run(); arena.tick(null, f.context, Date.now());
  assert.equal(f.current().state, 'expired'); await assert.rejects(arena.component(f.control(row, 'strike'), f.context), /out of date/); assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_rankings').get().n, 0);
});
test('completed duel scores exactly once without modifying gems, keys or ownership', async t => {
  const f = fixture(t), before = assets(f.db); await f.start(); while (f.current().state === 'active') await f.click('strike');
  const row = f.current(); assert.ok(row.winner); assert.equal(row.rated, 1);
  const rankings = f.db.prepare('SELECT * FROM arena_rankings ORDER BY user').all(); assert.equal(rankings.reduce((n, r) => n + r.wins, 0), 1); assert.equal(rankings.reduce((n, r) => n + r.points, 0), 3);
  atomic(f.db, () => finish(f.db, row, row.winner, 'Replay', Date.now())); assert.deepEqual(f.db.prepare('SELECT * FROM arena_rankings ORDER BY user').all(), rankings); assert.deepEqual(assets(f.db), before);
});
test('pair cooldown and short concessions keep repeated matches unranked', async t => {
  const f = fixture(t); await f.start(); await f.click('concede'); assert.equal(f.current().rated, 0);
  f.db.prepare('UPDATE arena_profiles SET challenge_at=0').run(); await f.run(); await f.click('accept'); await f.click('ward'); await f.click('ward'); await f.click('concede'); assert.equal(f.current().rated, 1);
  f.db.prepare('UPDATE arena_profiles SET challenge_at=0').run(); await f.run(); await f.click('accept'); await f.click('ward'); await f.click('ward'); await f.click('concede'); assert.equal(f.current().rated, 0);
  assert.equal(f.db.prepare('SELECT sum(points) AS n FROM arena_rankings').get().n, 3);
});
test('resume binds a new board and invalidates old controls without resetting turn clock', async t => {
  const f = fixture(t); await f.start(); const row = f.current(), old = f.control(row, 'strike'); f.values.sub = 'resume'; await f.run();
  const refreshed = f.current(); assert.notEqual(refreshed.message, row.message); assert.equal(refreshed.expires, row.expires); assert.equal(refreshed.turns, row.turns);
  await assert.rejects(arena.component(old, f.context), /out of date/); await assert.rejects(f.run(), /30 seconds/); await f.click('strike'); assert.equal(f.current().turns, 1);
});
test('restart retains active turns, training and recorded message binding', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-arena-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = fixture(t, path); await first.start(); await first.click('ward'); const row = first.current(); first.close();
  const next = fixture(t, path); next.messages.set(row.message, { payload: {} }); arena.ready(null, next.context); assert.equal(next.current().next_user, row.next_user); assert.equal(next.current().turns, 1);
  await next.click('strike'); assert.equal(next.current().turns, 2);
});
test('a stale completion snapshot cannot award rankings twice', async t => {
  const f = fixture(t); const row = await f.start(); f.db.prepare('UPDATE arena_matches SET turns=2').run(); const active = f.current();
  atomic(f.db, () => finish(f.db, active, row.a, 'First result', Date.now())); const before = f.db.prepare('SELECT * FROM arena_rankings ORDER BY user').all();
  atomic(f.db, () => finish(f.db, active, row.a, 'Repeated snapshot', Date.now() + 7200000)); assert.deepEqual(f.db.prepare('SELECT * FROM arena_rankings ORDER BY user').all(), before);
});
test('profile and rankings are ephemeral and unrelated components are ignored', async t => {
  const f = fixture(t); f.values.sub = 'profile'; await f.run(); assert.match(f.events.at(-1)[1].content, /Collection keys: 3/);
  f.values.sub = 'rankings'; await f.run(); assert.match(f.events.at(-1)[1].content, /No ranked/); assert.equal(await arena.component({ customId: 'other:control' }, f.context), false);
});

test('Mend spends exactly two focus and restores only missing vitality', async t => {
  const f = fixture(t); await f.start(); const row = f.current(), state = JSON.parse(row.combat), key = row.next_user === row.a ? 'a' : 'b';
  state[key].focus = 2; state[key].hp = state[key].max - 5; f.db.prepare('UPDATE arena_matches SET combat=? WHERE id=?').run(JSON.stringify(state), row.id);
  await f.click('mend'); const after = JSON.parse(f.current().combat); assert.equal(after[key].hp, after[key].max); assert.equal(after[key].focus, 0); assert.match(f.current().result, /restored 5/);
});
test('equal vitality at the action limit produces one non-destructive ranked draw', async t => {
  const f = fixture(t); await f.start(); while (f.current().state === 'active') await f.click('ward');
  const row = f.current(); assert.equal(row.turns, 24); assert.equal(row.winner, null); assert.equal(row.rated, 1);
  const rankings = f.db.prepare('SELECT * FROM arena_rankings').all(); assert.equal(rankings.length, 2); assert.ok(rankings.every(r => r.draws === 1 && r.points === 1 && r.losses === 0));
});
test('stale internal turn snapshots cannot overwrite a newer move', async t => {
  const f = fixture(t); const row = await f.start(); atomic(f.db, () => act(f.db, row, row.next_user, 'strike', Date.now()));
  assert.throws(() => atomic(f.db, () => act(f.db, row, row.next_user, 'strike', Date.now())), /already changed/); assert.equal(f.current().turns, 1);
});

test('losing channel access after acceptance invalidates the duel without a ranked loss', async t => {
  const f = fixture(t); await f.start(); await f.click('ward'); await f.click('ward'); f.channel.denied.add(ids.b);
  await f.click('strike'); assert.equal(f.current().state, 'finished'); assert.equal(f.current().rated, 0); assert.equal(f.db.prepare('SELECT count(*) AS n FROM arena_rankings').get().n, 0);
});
test('failed board delivery leaves recoverable durable intent without replaying a move', async t => {
  const f = fixture(t); const original = f.channel.send; f.channel.send = async () => { throw new Error('network unavailable'); };
  await assert.rejects(f.run()); assert.equal(f.current().state, 'pending'); assert.equal(f.current().message, null);
  f.channel.send = original; f.values.sub = 'resume'; await f.run(); assert.ok(f.current().message); await f.click('accept'); assert.equal(f.current().state, 'active'); assert.equal(f.current().turns, 0);
});

test('duel boards show active HP, focus, ward, action costs and a bounded rolling log across resume', async t => {
  const f = fixture(t), row = await f.start();
  const latest = () => f.events.filter(e => e[0] === 'update').at(-1)[1];
  const buttons = () => latest().components[0].toJSON().components;
  const first = latest().embeds[0];
  assert.match(first.description, /HP `██████████` 90\/90.*\nFocus `░░░` 0\/3/);
  assert.match(first.fields[0].value, new RegExp(`${row.next_user}>'s turn.*<t:\\d+:R>`));
  assert.deepEqual(buttons().map(b => b.disabled), [false, false, true, true, false]);
  assert.deepEqual(buttons().map(b => b.custom_id), ['strike', 'ward', 'arc', 'mend', 'concede'].map(a => `arena:${row.id}:${row.version}:${a}`));
  await f.click('ward'); await f.click('strike');
  assert.match(latest().embeds[0].description, /Focus `█░░` 1\/3 · Ward 2/);
  await f.click('ward'); await f.click('strike');
  assert.equal(buttons()[2].disabled, false);
  const log = latest().embeds[0].fields.find(field => field.name === 'Combat log').value;
  assert.match(log, /12 warded/); assert.equal(log.split('\n').length, 3);
  assert.match(log, /^\*\*2\*\*/);
  f.values.sub = 'resume'; await f.run();
  const restored = f.events.filter(e => e[0] === 'send').at(-1)[1].payload.embeds[0];
  assert.equal(restored.fields.find(field => field.name === 'Combat log').value, log);
  await f.click('arc'); await f.click('concede');
  assert.deepEqual(latest().components, []);
  assert.match(latest().embeds[0].fields[0].value, /Winner.*\n.*conceded.*\nRankings updated/);
  assert.match(latest().embeds[0].fields.at(-1).value, /Arc/);
});

test('legacy battles without logs show their last move and keep formatting in custom names inert', async t => {
  const f = fixture(t);
  await f.start(); await f.click('strike');
  const row = f.current(), state = JSON.parse(row.combat);
  delete state.log;
  state.a.name = '***Name***\n<@123456789012345678>';
  f.db.prepare('UPDATE arena_matches SET combat=? WHERE id=?').run(JSON.stringify(state), row.id);
  f.values.sub = 'status'; await f.run();
  const board = f.events.at(-1)[1];
  assert.deepEqual(board.components, []); assert.deepEqual(board.allowedMentions.parse, []);
  assert.doesNotMatch(board.embeds[0].description, /\*\*\*Name|<@123456789012345678>/);
  assert.match(board.embeds[0].fields.find(field => field.name === 'Combat log').value, /Strike/);
  await f.click('ward');
  assert.equal(JSON.parse(f.current().combat).log.length, 2);
});

test('training and profiles report the next power upgrade and stop showing a timer at max rank', async t => {
  const f = fixture(t);
  f.values.sub = 'train'; await f.run();
  assert.match(f.events.at(-1)[1].content, /1\/20.*\n92 HP · 12 power · 3 more drills/);
  f.db.prepare('UPDATE arena_training SET drills=20').run();
  f.values.member = f.members.get(ids.a).user; f.values.sub = 'profile'; await f.run();
  assert.match(f.events.at(-1)[1].content, /130 HP · 17 power.*\n.*20\/20 drills · Training complete/);
});
