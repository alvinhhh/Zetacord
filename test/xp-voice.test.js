const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const store = require('../src/engagement/store');
const voice = require('../src/engagement/voice');
const feature = require('../src/engagement');

let db; let guild; let client;
beforeEach(() => {
  db = new DatabaseSync(':memory:'); store.init(db); store.configureVoiceXP(db, 'g', true, 10);
  guild = { id: 'g', afkChannelId: 'afk', voiceStates: { cache: new Map() } };
  client = { guilds: { cache: new Map([['g', guild]]) }, isReady: () => true };
});
afterEach(() => { voice.suspend({ db }); db.close(); });
function member(user, channel = 'voice', extra = {}) {
  store.optIn(db, 'g', user, true);
  const state = { id: user, guild, channelId: channel, channel: { parentId: 'category' },
    member: { user: { id: user, bot: false }, roles: { cache: new Map() } }, ...extra };
  guild.voiceStates.cache.set(user, state); return state;
}
const xp = user => store.member(db, 'g', user).xp;
const tick = now => voice.tick(client, { db }, now);
function transition(user, patch, now) {
  const old = guild.voiceStates.cache.get(user); const next = { ...old, ...patch };
  guild.voiceStates.cache.set(user, next); voice.voiceStateUpdate(old, next, { db }, now); return next;
}

test('voice hooks are exported, voice is independently opt-in, and complete observed minutes credit once', () => {
  for (const name of ['ready', 'suspend', 'resume', 'voiceStateUpdate']) assert.equal(typeof feature[name], 'function');
  member('alice'); member('bob'); voice.ready(client, { db }, 0);
  assert.equal(xp('alice'), 0); tick(30000); assert.equal(xp('alice'), 0);
  tick(60000); assert.equal(xp('alice'), 10); assert.equal(xp('bob'), 10);
  tick(60000); tick(30000); assert.equal(xp('alice'), 10);
  store.configureXP(db, 'g', true); assert.equal(store.earnXP(db, 'g', 'alice', 60000).xp, 25);
  tick(120000); assert.equal(xp('alice'), 35);
});

test('leaving settles known time for both peers, then disconnect time and duplicate events earn nothing', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0);
  transition('bob', { channelId: null }, 65000);
  assert.equal(xp('alice'), 10); assert.equal(xp('bob'), 10);
  transition('bob', { channelId: null }, 65000); tick(1000000);
  assert.equal(xp('alice'), 10); assert.equal(xp('bob'), 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_voice_sessions').get().n, 0);
});

test('deafening resets incomplete intervals; undeafening needs a fresh complete eligible minute', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0);
  transition('bob', { selfDeaf: true }, 40000); tick(80000);
  assert.equal(xp('alice'), 0); assert.equal(xp('bob'), 0);
  transition('bob', { selfDeaf: false }, 100000); tick(159999);
  assert.equal(xp('alice'), 0); tick(160000);
  assert.equal(xp('alice'), 10); assert.equal(xp('bob'), 10);
});

test('bots, deaf members, AFK rooms, suppressed stage members and opted-out peers cannot supply eligibility', () => {
  for (const patch of [
    { member: { user: { id: 'bob', bot: true } } }, { serverDeaf: true }, { deaf: true }, { selfDeaf: true }, { suppress: true }
  ]) {
    guild.voiceStates.cache.clear(); member('alice'); member('bob', 'voice', patch);
    voice.ready(client, { db }, 0); tick(60000); assert.equal(xp('alice'), 0);
  }
  guild.voiceStates.cache.clear(); member('alice', 'afk'); member('bob', 'afk');
  voice.ready(client, { db }, 0); tick(60000); assert.equal(xp('alice'), 0);
  guild.voiceStates.cache.clear(); member('alice'); member('bob'); store.optIn(db, 'g', 'bob', false);
  voice.ready(client, { db }, 0); tick(60000); assert.equal(xp('alice'), 0);
});

test('moving channels does not carry partial time and makes the old lone peer ineligible', () => {
  member('alice'); member('bob'); member('carol', 'second'); voice.ready(client, { db }, 0);
  transition('alice', { channelId: 'second' }, 40000); tick(100000);
  assert.equal(xp('alice'), 10); assert.equal(xp('carol'), 10); assert.equal(xp('bob'), 0);
});

test('gateway suspension and reconnect discard partial time and never credit the offline gap', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0); tick(30000);
  voice.suspend({ db }); tick(3000000); assert.equal(xp('alice'), 0);
  voice.resume(client, { db }, 3000000); tick(3030000); assert.equal(xp('alice'), 0);
  tick(3060000); assert.equal(xp('alice'), 10);
});

test('startup clears old persisted cursors; unready clients and long heartbeat gaps cannot accrue time', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0); tick(30000);
  store.init(db); voice.ready(client, { db }, 3000000); tick(3060000); assert.equal(xp('alice'), 10);
  client.isReady = () => false; tick(3090000);
  client.isReady = () => true; tick(4000000); assert.equal(xp('alice'), 10);
  voice.resume(client, { db }, 4000000); tick(4200000); assert.equal(xp('alice'), 10);
  tick(4260000); assert.equal(xp('alice'), 20);
});

test('voice uses shared exclusion and multiplier policy; configuration changes discard old partial intervals', () => {
  const alice = member('alice'); member('bob'); alice.member.roles.cache.set('double', {});
  store.transaction(db, () => store.configureXPRule(db, 'g', 'role', 'double', { factor: 2 }));
  store.transaction(db, () => store.configureXPRule(db, 'g', 'channel', 'voice', { factor: 1.5 }));
  voice.ready(client, { db }, 0); tick(60000);
  assert.equal(xp('alice'), 30); assert.equal(xp('bob'), 15);
  tick(90000); store.transaction(db, () => store.configureXPRule(db, 'g', 'channel', 'voice', { excluded: true }));
  tick(120000); assert.equal(xp('alice'), 30);
  store.transaction(db, () => store.configureXPRule(db, 'g', 'channel', 'voice', { excluded: false }));
  tick(150000); tick(180000); assert.equal(xp('alice'), 30);
  tick(210000); assert.equal(xp('alice'), 60);
  store.configureVoiceXP(db, 'g', true, 20); tick(240000); tick(300000);
  assert.equal(xp('alice'), 120);
});

test('withdrawing and reenrolling cannot claim prior voice time; zero or capped XP is safe', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0); tick(30000);
  store.optIn(db, 'g', 'bob', false); tick(60000); assert.equal(xp('alice'), 0);
  store.optIn(db, 'g', 'bob', true); tick(90000);
  db.prepare("UPDATE engagement_members SET xp=? WHERE user_id='alice'").run(store.MAX - 1);
  tick(150000); assert.equal(xp('alice'), store.MAX); assert.equal(xp('bob'), 10);
  tick(210000); assert.equal(xp('alice'), store.MAX);
});

test('role loss at a periodic observation does not apply the old multiplier to an uncertain interval', () => {
  const alice = member('alice'); member('bob'); alice.member.roles.cache.set('double', {});
  store.transaction(db, () => store.configureXPRule(db, 'g', 'role', 'double', { factor: 2 }));
  voice.ready(client, { db }, 0); tick(30000);
  alice.member.roles.cache.clear(); tick(60000); assert.equal(xp('alice'), 0);
  tick(120000); assert.equal(xp('alice'), 10);
});

test('configured server scope prevents voice XP in other guilds', () => {
  member('alice'); member('bob');
  const context = { db, config: { server: { id: 'other' } } };
  voice.ready(client, context, 0); voice.tick(client, context, 60000);
  assert.equal(xp('alice'), 0); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_voice_sessions').get().n, 0);
});

test('a guild disappearing from the live cache drops its cursors before any reappearance', () => {
  member('alice'); member('bob'); voice.ready(client, { db }, 0); tick(30000);
  client.guilds.cache.delete('g'); tick(40000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_voice_sessions').get().n, 0);
  client.guilds.cache.set('g', guild); tick(60000); tick(90000); assert.equal(xp('alice'), 0);
  tick(120000); assert.equal(xp('alice'), 10);
});
