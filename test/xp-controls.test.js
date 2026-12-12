const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { PermissionFlagsBits: P, PermissionsBitField, MessageFlags } = require('discord.js');
const store = require('../src/engagement/store');
const feature = require('../src/engagement');

let db; let serial;
beforeEach(() => { db = new DatabaseSync(':memory:'); store.init(db); serial = 0; });
afterEach(() => db.close());
const change = fn => store.transaction(db, fn);
function enrolled(user = 'alice', guild = 'g') { store.configureXP(db, guild, true, 10, 15000); store.optIn(db, guild, user, true); }
function interaction(action, values = {}, permissions = P.ManageGuild) {
  const replies = [];
  const i = { id: `i${++serial}`, guildId: 'g', user: { id: 'staff' }, guild: { id: 'g', members: { async fetch() { return { id: 'alice' }; } } },
    memberPermissions: new PermissionsBitField(permissions),
    options: { getSubcommand: () => action, getUser: key => values[key] ?? null, getRole: key => values[key] ?? null,
      getChannel: key => values[key] ?? null, getNumber: key => values[key] ?? null, getInteger: key => values[key] ?? null, getBoolean: key => values[key] ?? null },
    async deferReply(data) { i.deferred = true; replies.push(data); }, async editReply(data) { replies.push(data); },
    async reply(data) { replies.push(data); }, replies };
  return i;
}
async function execute(i) {
  await feature.commands.find(command => command.data.name === 'xp').execute(i, { db });
  return i.replies.at(-1);
}

test('XP controls retain existing schemas, enrollment, balances and timestamps across initialization', () => {
  enrolled(); store.earnXP(db, 'g', 'alice', 1000);
  db.prepare("UPDATE engagement_members SET coins=42,points=9 WHERE guild_id='g' AND user_id='alice'").run();
  const before = { ...store.member(db, 'g', 'alice') };
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('engagement_members','engagement_settings') ORDER BY name").all();
  store.init(db);
  assert.deepEqual({ ...store.member(db, 'g', 'alice') }, before);
  assert.deepEqual(db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('engagement_members','engagement_settings') ORDER BY name").all(), schema);
  assert.equal(store.voiceSettings(db, 'g').enabled, 0); assert.equal(store.xpRules(db, 'g').length, 0);
});

test('moderator XP adjustments require enrollment, preserve cooldown and other balances, and respect bounds', () => {
  assert.throws(() => change(() => store.adjustXP(db, 'g', 'alice', 20)), /enroll/);
  enrolled(); store.earnXP(db, 'g', 'alice', 1000);
  const adjusted = change(() => store.adjustXP(db, 'g', 'alice', 100));
  assert.equal(adjusted.xp, 110); assert.equal(adjusted.level, 1); assert.equal(adjusted.previousLevel, 0);
  assert.equal(store.member(db, 'g', 'alice').last_xp, 1000);
  assert.equal(store.earnXP(db, 'g', 'alice', 1001), null);
  change(() => store.adjustXP(db, 'g', 'alice', -110));
  assert.equal(store.member(db, 'g', 'alice').xp, 0);
  for (const amount of [-1, 0, 1.5, store.MAX + 1]) assert.throws(() => change(() => store.adjustXP(db, 'g', 'alice', amount)), store.InputError);
  change(() => store.adjustXP(db, 'g', 'alice', store.MAX));
  assert.throws(() => change(() => store.adjustXP(db, 'g', 'alice', 1)), /stay between/);
  assert.equal(store.member(db, 'g', 'alice').points, 0); assert.equal(store.member(db, 'g', 'alice').coins, 0);
  assert.throws(() => change(() => store.adjustXP(db, 'other', 'alice', 1)), /enroll/);
});

test('XP adjust command checks permissions and bots, is private and replay safe, and never enrolls a member', async () => {
  enrolled(); const values = { member: { id: 'alice', bot: false }, amount: 100 };
  const denied = interaction('adjust', values, 0n);
  assert.match((await execute(denied)).content, /Manage Server/);
  assert.equal(denied.replies[0].flags, MessageFlags.Ephemeral);
  const i = interaction('adjust', values); await execute(i); await execute(i);
  assert.equal(store.member(db, 'g', 'alice').xp, 100);
  const receipt = db.prepare("SELECT * FROM engagement_receipts WHERE action='xp:adjust'").get();
  assert.equal(receipt.user_id, 'staff'); assert.equal(JSON.parse(receipt.result).user, 'alice');
  const bot = interaction('adjust', { ...values, member: { id: 'bot', bot: true } });
  assert.match((await execute(bot)).content, /person/);
  const noEnrollment = interaction('adjust', { ...values, member: { id: 'bob' } });
  assert.match((await execute(noEnrollment)).content, /enroll/);
  assert.equal(store.member(db, 'g', 'bob').opted_in, 0);
});

test('role, channel and parent exclusions override multipliers without consuming message cooldown', () => {
  enrolled();
  change(() => store.configureXPRule(db, 'g', 'role', 'blocked', { excluded: true, factor: 10 }));
  change(() => store.configureXPRule(db, 'g', 'channel', 'excluded', { excluded: true }));
  const facts = { channelId: 'normal', roles: ['blocked'] };
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, facts), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { channelId: 'excluded', roles: [] }), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { channelId: 'thread', parentId: 'excluded', roles: [] }), null);
  assert.equal(store.member(db, 'g', 'alice').last_xp, null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { channelId: 'normal', roles: [] }).xp, 10);
  assert.equal(store.xpRules(db, 'other').length, 0);
});

test('highest matching role and channel multipliers combine, round down once and cap balances', () => {
  enrolled();
  for (const [kind, id, factor] of [['role', 'half', 0.5], ['role', 'double', 2], ['channel', 'text', 1.5], ['channel', 'category', 3]])
    change(() => store.configureXPRule(db, 'g', kind, id, { factor }));
  const facts = { channelId: 'text', parentId: 'category', roles: ['half', 'double'] };
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, facts).xp, 60);
  store.configureXP(db, 'g', true, 15, 15000);
  assert.equal(store.earnXP(db, 'g', 'alice', 16000, { channelId: 'plain', roles: ['half'] }).xp, 67);
  db.prepare("UPDATE engagement_members SET xp=? WHERE guild_id='g' AND user_id='alice'").run(store.MAX - 1);
  assert.equal(store.earnXP(db, 'g', 'alice', 31000, facts).xp, store.MAX);
});

test('missing policy context fails closed; fractional results of zero do not consume cooldown', () => {
  enrolled();
  change(() => store.configureXPRule(db, 'g', 'role', 'small', { factor: 0.1 }));
  change(() => store.configureXPRule(db, 'g', 'channel', 'small-channel', { factor: 0.1 }));
  assert.equal(store.earnXP(db, 'g', 'alice', 1000), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { channelId: 'plain' }), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { roles: [] }), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000, { channelId: 'small-channel', roles: ['small'] }), null);
  assert.equal(store.member(db, 'g', 'alice').last_xp, null);
});

test('rule fields update independently, neutral rules are removed, and invalid factors cannot corrupt configuration', () => {
  change(() => store.configureXPRule(db, 'g', 'role', 'r', { excluded: true }));
  change(() => store.configureXPRule(db, 'g', 'role', 'r', { factor: 2.25 }));
  assert.equal(store.xpRules(db, 'g')[0].excluded, 1); assert.equal(store.xpRules(db, 'g')[0].multiplier, 225);
  change(() => store.configureXPRule(db, 'g', 'role', 'r', { excluded: false }));
  assert.equal(store.xpRules(db, 'g')[0].multiplier, 225);
  for (const factor of [0, -1, 10.01, NaN, Infinity, 1.001, '2'])
    assert.throws(() => change(() => store.configureXPRule(db, 'g', 'role', 'r', { factor })), store.InputError);
  change(() => store.configureXPRule(db, 'g', 'role', 'r', { factor: 1 }));
  assert.equal(store.xpRules(db, 'g').length, 0);
  for (let index = 0; index < 100; index++) change(() => store.configureXPRule(db, 'g', 'role', `r${index}`, { excluded: true }));
  assert.throws(() => change(() => store.configureXPRule(db, 'g', 'channel', 'extra', { factor: 2 })), /100 XP rules/);
});

test('message role policies fetch current roles and skip credit on fetch failure', async () => {
  enrolled(); change(() => store.configureXPRule(db, 'g', 'role', 'blocked', { excluded: true }));
  const now = Date.now(); let failures = false;
  const guild = { id: 'g', members: { async fetch(options) {
    assert.deepEqual(options, { user: 'alice', force: true });
    if (failures) throw new Error('offline');
    return { roles: { cache: new Map([['blocked', {}]]) } };
  } } };
  const message = { guild, author: { id: 'alice' }, content: 'Hello', channelId: 'c', createdTimestamp: now,
    member: { roles: { cache: new Map() } } };
  await feature.message(message, { db }); assert.equal(store.member(db, 'g', 'alice').xp, 0);
  failures = true; let warned = false;
  await feature.message(message, { db, logger: { warn() { warned = true; } } });
  assert.equal(warned, true); assert.equal(store.member(db, 'g', 'alice').xp, 0);
});

test('unenrolled, disabled and cooldown messages do not issue role-policy member requests', async () => {
  change(() => store.configureXPRule(db, 'g', 'role', 'r', { factor: 2 }));
  let fetches = 0;
  const guild = { id: 'g', members: { async fetch() { fetches++; return { roles: { cache: new Map() } }; } } };
  const message = { guild, author: { id: 'alice' }, content: 'Hello', channelId: 'c', createdTimestamp: Date.now() };
  await feature.message(message, { db });
  store.optIn(db, 'g', 'alice', true); await feature.message(message, { db });
  store.configureXP(db, 'g', true);
  store.earnXP(db, 'g', 'alice', message.createdTimestamp, { roles: [], channelId: 'c' });
  await feature.message(message, { db });
  assert.equal(fetches, 0);
});

test('rule and voice commands check permissions, reject ambiguous targets and expose bounded schemas', async () => {
  const schema = feature.commands.find(command => command.data.name === 'xp').data.toJSON();
  assert.ok(schema.options.length <= 25);
  for (const action of ['adjust', 'exclude', 'multiplier', 'voice']) {
    const denied = interaction(action, {}, 0n); assert.match((await execute(denied)).content, /Manage Server/);
  }
  assert.match((await execute(interaction('exclude', { enabled: true }))).content, /exactly one/);
  assert.match((await execute(interaction('exclude', { enabled: true, role: { id: 'r' }, channel: { id: 'c' } }))).content, /exactly one/);
  const excluded = interaction('exclude', { enabled: true, role: { id: 'r' } }); await execute(excluded); await execute(excluded);
  assert.equal(store.xpRules(db, 'g').length, 1);
  assert.match((await execute(interaction('multiplier', { factor: 2, channel: { id: 'c' } }))).content, /×2/);
  await execute(interaction('multiplier', { factor: 1.25, role: { id: 'r' } }));
  assert.match((await execute(interaction('voice', { enabled: true, amount: 20 }))).content, /20 XP per eligible minute/);
  assert.equal(store.voiceSettings(db, 'g').enabled, 1);
  const rules = await execute(interaction('rules'));
  assert.match(rules.embeds[0].fields.at(-1).value, /<@&r> · excluded · ×1.25 XP saved/);
  assert.match(rules.embeds[0].fields.at(-1).value, /<#c> · ×2 XP/);
  assert.match(rules.embeds[0].fields[1].value, /20 per minute.*enrolled member/);
  assert.deepEqual(rules.allowedMentions, { parse: [] });
});

test('rank reports level-relative progress and the final cap, with personal cooldowns only for the caller', async () => {
  const check = async values => JSON.stringify((await execute(interaction('rank', values))).embeds);
  assert.match(await check(), /\/xp enroll/);
  assert.doesNotMatch(await check({ member: { id: 'alice' } }), /\/xp enroll/);
  enrolled('staff');
  store.adjustXP(db, 'g', 'staff', 1240);
  store.earnXP(db, 'g', 'staff', Date.now());
  assert.match(await check(), /1,250.*350 XP to level 4.*50% complete.*1,600 XP.*<t:\d+:R>/);
  enrolled('alice');
  store.earnXP(db, 'g', 'alice', Date.now());
  assert.doesNotMatch(await check({ member: { id: 'alice' } }), /<t:/);
  store.adjustXP(db, 'g', 'staff', store.MAX - 1250);
  assert.match(await check(), /1,000,000,000.*cap reached/);
  assert.doesNotMatch(await check(), /3,163|cooldown/);
  assert.equal(store.progress(store.rank(db, 'g', 'staff')).fraction, 1);
});

test('XP enrollment and empty rules explain disabled earning without changing opt-in', async () => {
  const rules = await execute(interaction('rules'));
  assert.match(rules.embeds[0].description, /xp enroll/);
  assert.match(rules.embeds[0].fields.at(-1).value, /xp exclude.*xp multiplier/);
  assert.equal(store.member(db, 'g', 'staff').opted_in, 0);
  const joined = await execute(interaction('enroll'));
  assert.deepEqual(joined.embeds[0].fields.map(f => f.value), ['Off', 'Off']);
  assert.match((await execute(interaction('rules', { page: 9 }))).embeds[0].fields.at(-1).value, /Page 9 is empty/);
  assert.match((await execute(interaction('rank'))).embeds[0].fields.at(-1).value, /are off/);
});
