const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { PermissionFlagsBits: P, PermissionsBitField, MessageFlags } = require('discord.js');
const feature = require('../src/engagement');
const store = require('../src/engagement/store');

let db; let serial;
beforeEach(() => { db = new DatabaseSync(':memory:'); store.init(db); serial = 0; });
afterEach(() => db.close());
const allPermissions = P.ManageGuild | P.ViewChannel | P.SendMessages | P.EmbedLinks;
function interaction(action, values = {}, permissions = allPermissions) {
  const replies = [];
  const i = { id: `i${++serial}`, guildId: 'g', channelId: 'channel', user: { id: 'alice' },
    guild: { id: 'g', roles: { async fetch(id) { return { id }; } } }, channel: { isThread: () => false },
    memberPermissions: new PermissionsBitField(permissions), appPermissions: new PermissionsBitField(allPermissions),
    options: { getSubcommand: () => action, getString: key => values[key] ?? null, getInteger: key => values[key] ?? null,
      getRole: key => values[key] ?? null, getBoolean: key => values[key] ?? null },
    async showModal(modal) { i.replied = true; replies.push({ modal: modal.toJSON() }); },
    async deferReply(options) { i.deferred = true; replies.push({ defer: true, ...options }); },
    async reply(options) { i.replied = true; replies.push(options); },
    async editReply(options) { replies.push(options); }, async fetchReply() { return { id: `message-${i.id}` }; }, replies };
  return i;
}
async function execute(i) {
  await feature.commands.find(command => command.data.name === 'giveaway').execute(i, { db });
  return i.replies.at(-1);
}
async function wizard(role) {
  const i = interaction('wizard', role ? { 'required-role': { id: role } } : {});
  await execute(i); return i;
}
function submit(open, fields = {}) {
  const i = interaction('');
  i.customId = open.replies[0].modal.custom_id; i.isModalSubmit = () => true;
  i.fields = { getTextInputValue: key => ({ prize: 'Prize', minutes: '60', winners: '1', ...fields })[key] };
  return i;
}

test('wizard opens a three-field modal without deferring and stores actor/channel/expiry binding', async () => {
  const i = await wizard('123');
  assert.equal(i.deferred, undefined); assert.equal(i.replies.length, 1);
  assert.equal(i.replies[0].modal.title, 'Create giveaway');
  assert.equal(i.replies[0].modal.components.length, 3);
  const row = db.prepare("SELECT * FROM engagement_receipts WHERE action='giveaway:wizard'").get();
  assert.equal(row.user_id, 'alice');
  const form = JSON.parse(row.result);
  assert.equal(form.channel, 'channel'); assert.equal(form.requiredRole, '123');
  assert.ok(form.expiresAt > Date.now());
  const schema = feature.commands.find(command => command.data.name === 'giveaway').data.toJSON();
  assert.ok(schema.options.length <= 25);
});

test('wizard enforces Manage Server and user/bot posting permissions before showing a modal', async () => {
  for (const permissions of [0n, P.ManageGuild]) {
    const i = interaction('wizard', {}, permissions); await execute(i);
    assert.equal(i.replies.at(-1).flags, MessageFlags.Ephemeral);
    assert.equal(i.replies.at(-1).modal, undefined);
  }
  const i = interaction('wizard'); i.appPermissions = new PermissionsBitField(0n);
  assert.match((await execute(i)).content, /bot cannot post/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM engagement_receipts WHERE action='giveaway:wizard'").get().n, 0);
});

test('valid modal submit creates one public giveaway with existing receipts and retry path', async () => {
  const open = await wizard('123'); const i = submit(open, { prize: '@everyone **Prize**', minutes: '120', winners: '3' });
  assert.equal(await feature.component(i, { db }), true);
  assert.equal(i.replies[0].defer, true); assert.equal(i.replies[0].flags, undefined);
  const row = store.giveaway(db, 'g', open.id);
  assert.equal(row.message_id, `message-${i.id}`); assert.equal(row.winner_count, 3);
  assert.equal(row.displayed_version, 1); assert.equal(store.giveawayOptions(db, 'g', open.id).required_role_id, '123');
  assert.ok(!i.replies.at(-1).content.includes('@everyone'));
  assert.deepEqual(i.replies.at(-1).allowedMentions, { parse: [] });
  const replay = submit(open); await feature.component(replay, { db });
  assert.equal(replay.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(replay.replies[0].content, /already created/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 1);
});

test('modal submissions reject mismatched actors/channels/guilds, expiration and lost permissions privately', async () => {
  const open = await wizard();
  const cases = [
    i => { i.user.id = 'bob'; }, i => { i.channelId = 'other'; },
    i => { i.guildId = 'other'; i.guild.id = 'other'; },
    i => { i.memberPermissions = new PermissionsBitField(P.ViewChannel | P.SendMessages); },
    i => { i.appPermissions = new PermissionsBitField(0n); }
  ];
  for (const patch of cases) {
    const i = submit(open); patch(i); await feature.component(i, { db });
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
    assert.equal(i.deferred, undefined);
  }
  db.prepare("UPDATE engagement_receipts SET result=json_set(result,'$.expiresAt',0) WHERE interaction_id=?").run(open.id);
  const expired = submit(open); await feature.component(expired, { db });
  assert.match(expired.replies[0].content, /expired/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 0);
});

test('invalid form values and deleted required roles cannot create public announcements', async () => {
  const open = await wizard('123');
  for (const fields of [{ prize: ' ' }, { minutes: '0' }, { minutes: '43201' }, { minutes: '1e3' }, { minutes: '-1' }, { winners: '0' }, { winners: '21' }, { winners: '1.5' }]) {
    const i = submit(open, fields); await feature.component(i, { db });
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral); assert.equal(i.deferred, undefined);
  }
  const deleted = submit(open); deleted.guild.roles.fetch = async () => null;
  await feature.component(deleted, { db }); assert.match(deleted.replies[0].content, /no longer exists/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 0);
});

test('giveaway defaults validate colors, labels and single Unicode emoji and stay server-scoped', () => {
  store.configureGiveaways(db, 'g', { color: '#123abc', label: 'Join draw', emoji: '🎉' });
  assert.deepEqual(store.giveawaySettings(db, 'g'), { color: 0x123abc, button_label: 'Join draw', button_emoji: '🎉' });
  assert.deepEqual(store.giveawaySettings(db, 'other'), { color: null, button_label: 'Enter giveaway', button_emoji: null });
  for (const changes of [{ color: 'red' }, { color: '#abcdefg' }, { label: ' ' }, { label: 'bad\nlabel' }, { label: 'x'.repeat(81) },
    { emoji: 'word' }, { emoji: '🎉🎉' }, { emoji: '<:custom:123>' }, { reset: true, label: 'bad' }])
    assert.throws(() => store.configureGiveaways(db, 'g', changes), store.InputError);
  store.configureGiveaways(db, 'g', { color: 'none', emoji: 'none' });
  assert.equal(store.giveawaySettings(db, 'g').color, null); assert.equal(store.giveawaySettings(db, 'g').button_emoji, null);
  store.configureGiveaways(db, 'g', { reset: true });
  assert.equal(store.giveawaySettings(db, 'g').button_label, 'Enter giveaway');
});

test('defaults apply to new giveaways only, persist across init, and preserve legacy announcement payloads', async () => {
  const old = interaction('start', { prize: 'Old', minutes: 1 }); await execute(old);
  // An announcement created before style support has no snapshot row.
  db.prepare('DELETE FROM engagement_giveaway_styles WHERE giveaway_id=?').run(old.id);
  const legacy = old.replies.at(-1);
  assert.equal(legacy.embeds, undefined); assert.equal(legacy.components[0].components[0].data.label, 'Enter giveaway');
  await execute(interaction('settings', { color: '00ff00', label: 'Join draw', emoji: '🎉' }));
  store.init(db);
  const current = interaction('start', { prize: 'Styled', minutes: 1 }); await execute(current);
  const display = current.replies.at(-1);
  assert.equal(display.content, ''); assert.equal(display.embeds[0].color, 0x00ff00);
  assert.match(display.embeds[0].description, /Styled/);
  assert.equal(display.components[0].components[0].data.label, 'Join draw');
  assert.equal(display.components[0].components[0].data.emoji.name, '🎉');
  await execute(interaction('settings', { reset: true }));
  assert.equal(store.giveawayStyle(db, 'g', current.id).color, 0x00ff00);
  assert.equal(store.giveawayStyle(db, 'g', old.id).color, null);
  const info = await execute(interaction('info', { id: current.id })); assert.match(info.content, /Styled/);
});

test('settings are permission-checked and replay safe; colored forms require Embed Links again at submit', async () => {
  const denied = interaction('settings', { label: 'bad' }, 0n);
  assert.match((await execute(denied)).content, /Manage Server/);
  const settings = interaction('settings', { color: 'ffffff' }); await execute(settings); await execute(settings);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM engagement_receipts WHERE action='giveaway:settings'").get().n, 1);
  const open = await wizard(); const i = submit(open);
  i.appPermissions = new PermissionsBitField(P.ViewChannel | P.SendMessages);
  await feature.component(i, { db }); assert.match(i.replies[0].content, /Embed Links/);
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  const missingEmbed = interaction('start', { prize: 'Prize', minutes: 1 }); missingEmbed.appPermissions = i.appPermissions;
  assert.match((await execute(missingEmbed)).content, /Embed Links/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 0);
});

test('failed colored modal announcement edits retry durably after permission recovery without another giveaway', async () => {
  store.configureGiveaways(db, 'g', { color: '112233' });
  const open = await wizard(); const i = submit(open); let attempts = 0;
  i.editReply = async data => { attempts++; if (attempts === 1) throw new Error('lost response'); i.replies.push(data); };
  await feature.component(i, { db });
  const original = store.giveaway(db, 'g', open.id);
  assert.equal(original.displayed_version, 0); assert.equal(original.delivery_attempts, 1);
  assert.match(i.replies.at(-1).content, /pending/);
  let allowed = false; const edits = [];
  const client = { user: { id: 'bot' }, channels: { async fetch() { return { guildId: 'g', messages: { async fetch(id) {
    assert.equal(id, original.message_id);
    return { author: { id: 'bot' }, async edit(data) {
      if (!allowed) throw Object.assign(new Error('missing Embed Links'), { code: 50013 }); edits.push(data);
    } };
  } } }; } } };
  await feature.tick(client, { db }, original.delivery_at);
  const failed = store.giveaway(db, 'g', open.id); assert.equal(failed.delivery_attempts, 2);
  store.init(db); allowed = true;
  await feature.tick(client, { db }, failed.delivery_at);
  assert.equal(edits.length, 1); assert.equal(edits[0].embeds[0].color, 0x112233);
  assert.equal(store.giveaway(db, 'g', open.id).displayed_version, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 1);
});
