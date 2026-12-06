'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const feature = require('../src/voice-links');
const { store } = require('../src/voice-links/store');
const ids = { guild: '100000000000000001', actor: '100000000000000002', user: '100000000000000003', bot: '100000000000000004', voice: '100000000000000005', text: '100000000000000006', voice2: '100000000000000007', text2: '100000000000000008' };
const all = () => new PermissionsBitField(P.Administrator);
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path); feature.init(db); let closed = false; t.after(() => { if (!closed) db.close(); });
  const events = [], values = {}, guild = { id: ids.guild, ownerId: '100000000000000099', voiceStates: { cache: new Collection() } };
  const member = (id, permissions) => ({ id, guild, user: { id, bot: false }, permissions });
  const actor = member(ids.actor, all()), caller = member(ids.user, new PermissionsBitField([P.ViewChannel, P.Connect])), me = member(ids.bot, all()); me.user.bot = true;
  const members = new Map([[actor.id, actor], [caller.id, caller], [me.id, me]]);
  guild.members = { async fetch({ user }) { const member = members.get(user); if (!member) throw Object.assign(new Error('unknown'), { code: 10007 }); return member; }, async fetchMe() { return me; } };
  function channel(id, type) {
    const c = { id, type, guild, guildId: guild.id, denied: new Set(), permissionOverwrites: { cache: new Collection() },
      permissionsFor(member) { return c.denied.has(member.id) ? new PermissionsBitField() : all(); } };
    c.permissionOverwrites.edit = async (user, options) => {
      events.push(['edit', id, user, options]);
      const before = c.permissionOverwrites.cache.get(user); let allow = before?.allow.bitfield ?? 0n, deny = before?.deny.bitfield ?? 0n;
      for (const [key, value] of Object.entries(options)) { const permission = P[key]; allow &= ~permission; deny &= ~permission; if (value === true) allow |= permission; if (value === false) deny |= permission; }
      c.permissionOverwrites.cache.set(user, { id: user, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny), type: 1 });
      return c;
    };
    c.permissionOverwrites.delete = async user => { events.push(['delete', id, user]); c.permissionOverwrites.cache.delete(user); return c; };
    if (type === ChannelType.GuildText) c.permissionOverwrites.cache.set(guild.id, { id: guild.id, allow: new PermissionsBitField(), deny: new PermissionsBitField(P.ViewChannel) });
    return c;
  }
  const voice = channel(ids.voice, ChannelType.GuildVoice), text = channel(ids.text, ChannelType.GuildText), voice2 = channel(ids.voice2, ChannelType.GuildVoice), text2 = channel(ids.text2, ChannelType.GuildText);
  const channels = new Map([voice, text, voice2, text2].map(c => [c.id, c]));
  guild.channels = { async fetch(id) { return channels.get(id) ?? null; } };
  const client = { user: me.user, guilds: { cache: new Map([[guild.id, guild]]), async fetch() { return guild; } } };
  const context = { db, client, config: { server: { id: guild.id } } };
  const interaction = { guild, guildId: guild.id, user: actor.user, options: { getSubcommand: () => values.sub ?? 'set', getChannel: key => values[key] ?? (key === 'voice' ? voice : text), getString: key => values[key] ?? ids.voice }, async deferReply() { this.deferred = true; }, async editReply(p) { events.push(['reply', p]); } };
  const connect = (channelId, user = caller.id) => { if (channelId) guild.voiceStates.cache.set(user, { channelId }); else guild.voiceStates.cache.delete(user); };
  const link = (v = voice, dest = text) => db.prepare('INSERT INTO voice_text_links(guild_id,voice_id,text_id,actor_id) VALUES(?,?,?,?)').run(guild.id, v.id, dest.id, actor.id);
  return { db, events, values, guild, actor, caller, me, members, voice, text, voice2, text2, channels, context, interaction, connect, link,
    run: () => feature.commands[0].execute(interaction, context), reconcile: () => feature.reconcile(guild, context), close: () => { db.close(); closed = true; } };
}
const overwrite = (allow = 0n, deny = 0n) => ({ allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny), type: 1 });
test('voice link schema has server permission defaults and serializes', () => {
  const schema = feature.commands[0].data.toJSON(); assert.equal(schema.name, 'voicelink'); assert.equal(schema.default_member_permissions, String(P.ManageChannels)); assert.equal(schema.dm_permission, false);
  assert.deepEqual(schema.options.map(s => s.name), ['set', 'remove', 'list', 'reconcile']);
});
test('join grants view/history only, leave deletes the newly introduced empty overwrite', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await f.reconcile();
  let current = f.text.permissionOverwrites.cache.get(ids.user); assert.equal(current.allow.bitfield, P.ViewChannel | P.ReadMessageHistory); assert.equal(current.allow.has(P.SendMessages), false);
  assert.equal(store(f.db).entry(ids.guild, ids.text, ids.user).state, 'active');
  f.connect(null); await f.reconcile(); assert.equal(f.text.permissionOverwrites.cache.has(ids.user), false); assert.equal(store(f.db).access(ids.guild).length, 0);
});
test('existing allow/deny overwrite is restored exactly, preserving unrelated administrator edits', async t => {
  const f = fixture(t); const before = overwrite(P.AttachFiles, P.ViewChannel | P.SendMessages); f.text.permissionOverwrites.cache.set(ids.user, before);
  f.link(); f.connect(ids.voice); await f.reconcile();
  await f.text.permissionOverwrites.edit(ids.user, { AddReactions: false });
  f.connect(null); await f.reconcile(); const current = f.text.permissionOverwrites.cache.get(ids.user);
  assert.equal(current.allow.bitfield, P.AttachFiles); assert.equal(current.deny.bitfield, P.ViewChannel | P.SendMessages | P.AddReactions);
});
test('voice moves restore the old link before granting the new destination', async t => {
  const f = fixture(t); f.link(); f.link(f.voice2, f.text2); f.connect(ids.voice); await f.reconcile(); f.events.length = 0;
  f.connect(ids.voice2); await feature.voiceStateUpdate({ channelId: ids.voice }, { channelId: ids.voice2, guild: f.guild }, f.context);
  const mutations = f.events.filter(e => ['edit', 'delete'].includes(e[0])); assert.equal(mutations[0][0], 'delete'); assert.equal(mutations[0][1], ids.text); assert.equal(mutations[1][1], ids.text2);
});
test('restart restores captured overwrite for members who left while offline', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-voice-links-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = fixture(t, path); first.text.permissionOverwrites.cache.set(ids.user, overwrite(P.AddReactions, P.ViewChannel)); first.link(); first.connect(ids.voice); await first.reconcile();
  const current = first.text.permissionOverwrites.cache.get(ids.user); first.close();
  const next = fixture(t, path); next.text.permissionOverwrites.cache.set(ids.user, current); await feature.ready(next.context.client, next.context);
  const restored = next.text.permissionOverwrites.cache.get(ids.user); assert.equal(restored.allow.bitfield, P.AddReactions); assert.equal(restored.deny.bitfield, P.ViewChannel); assert.equal(store(next.db).access(ids.guild).length, 0);
});
test('lost creator permissions restore temporary access even while the member remains connected', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await f.reconcile(); f.actor.permissions = new PermissionsBitField(); await f.reconcile();
  assert.equal(f.text.permissionOverwrites.cache.has(ids.user), false); assert.match(store(f.db).link(ids.guild, ids.voice).last_error, /permission/);
});
test('configuration rejects ordinary actors, hidden/public destination, inaccessible voice and bot actors', async t => {
  const f = fixture(t); f.actor.permissions = new PermissionsBitField(); await assert.rejects(f.run(), /permission/); f.actor.permissions = all();
  f.text.denied.add(ids.actor); await assert.rejects(f.run(), /configuring member/); f.text.denied.clear();
  f.text.permissionOverwrites.cache.delete(ids.guild); await assert.rejects(f.run(), /explicitly deny/); f.text.permissionOverwrites.cache.set(ids.guild, overwrite(0n, P.ViewChannel));
  f.voice.denied.add(ids.actor); await assert.rejects(f.run(), /voice channel/); f.voice.denied.clear();
  f.actor.user.bot = true; await assert.rejects(f.run(), /Bots/); assert.equal(store(f.db).links(ids.guild).length, 0);
});
test('bots and members without current voice access never receive overwrites', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice, ids.bot); f.connect(ids.voice); f.voice.denied.add(ids.user); await f.reconcile();
  assert.equal(store(f.db).access(ids.guild).length, 0); assert.equal(f.events.filter(e => e[0] === 'edit').length, 0);
});
test('failed revocation retains durable recovery state and retries after permission repair', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await f.reconcile(); f.connect(null); f.text.denied.add(ids.bot); await f.reconcile();
  const row = store(f.db).entry(ids.guild, ids.text, ids.user); assert.equal(row.state, 'restore'); assert.match(row.last_error, /bot/);
  f.text.denied.clear(); await feature.tick(f.context.client, f.context); assert.equal(store(f.db).access(ids.guild).length, 0); assert.equal(f.text.permissionOverwrites.cache.has(ids.user), false);
});
test('ambiguous failed grant restores its captured original permissions on a later leave', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); const original = f.text.permissionOverwrites.edit;
  f.text.permissionOverwrites.edit = async (...args) => { await original(...args); throw Object.assign(new Error('private-token'), { code: 50013 }); };
  await f.reconcile(); let row = store(f.db).entry(ids.guild, ids.text, ids.user); assert.equal(row.state, 'pending'); assert.equal(row.last_error, 'Discord action failed (50013).');
  f.text.permissionOverwrites.edit = original; f.connect(null); await f.reconcile(); assert.equal(f.text.permissionOverwrites.cache.has(ids.user), false); assert.equal(store(f.db).access(ids.guild).length, 0);
});
test('parallel reconciles coalesce, avoid recapturing granted permissions and restore correctly', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await Promise.all([f.reconcile(), f.reconcile(), f.reconcile()]);
  assert.equal(f.events.filter(e => e[0] === 'edit').length, 1); assert.equal(store(f.db).entry(ids.guild, ids.text, ids.user).before_allow, '0');
  f.connect(null); await Promise.all([f.reconcile(), f.reconcile()]); assert.equal(f.events.filter(e => e[0] === 'delete').length, 1);
});
test('link setup, uniqueness, list, removal and bot-permission restoration failure are reviewable', async t => {
  const f = fixture(t); f.connect(ids.voice); await f.run(); assert.equal(store(f.db).links(ids.guild).length, 1);
  await assert.rejects(f.run(), /already has/);
  f.values.sub = 'list'; await f.run(); assert.match(f.events.at(-1)[1].content, /enabled/);
  f.values.sub = 'remove'; f.text.denied.add(ids.bot); await f.run(); assert.equal(store(f.db).link(ids.guild, ids.voice).enabled, 0); assert.match(f.events.at(-1)[1].content, /pending/);
  f.text.denied.clear(); await f.reconcile(); assert.equal(store(f.db).links(ids.guild).length, 0);
});
test('deleted voice or text channels do not prevent authorized cleanup of stale links', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await f.reconcile(); f.channels.delete(ids.voice); f.channels.delete(ids.text);
  f.values.sub = 'remove'; await f.run(); assert.equal(store(f.db).links(ids.guild).length, 0); assert.equal(store(f.db).access(ids.guild).length, 0);
});
test('leaving during an in-flight grant schedules a follow-up restoration', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); const original = f.text.permissionOverwrites.edit; let followup;
  f.text.permissionOverwrites.edit = async (...args) => { const result = await original(...args); f.connect(null); followup = feature.voiceStateUpdate({ channelId: ids.voice }, { channelId: null, guild: f.guild }, f.context); return result; };
  await f.reconcile(); await followup; assert.equal(store(f.db).access(ids.guild).length, 0); assert.equal(f.text.permissionOverwrites.cache.has(ids.user), false);
});

test('bounded reconciliation rotates through skipped bots and failed restorations', async t => {
  const f = fixture(t); f.link();
  const people = [];
  for (let n = 0; n < 60; n++) {
    const id = String(200000000000000000n + BigInt(n));
    const m = { ...f.caller, id, user: { id, bot: n < 50 } }; f.members.set(id, m); f.connect(ids.voice, id); people.push(m);
  }
  await f.reconcile(); assert.equal(store(f.db).access(ids.guild).length, 0);
  await f.reconcile(); assert.equal(store(f.db).access(ids.guild).length, 10);
  for (const m of people) { m.user.bot = false; } await f.reconcile(); await f.reconcile();
  assert.equal(store(f.db).access(ids.guild).length, 60);
  for (const m of people) f.connect(null, m.id);
  const original = f.text.permissionOverwrites.delete;
  const failing = new Set(people.slice(0, 50).map(m => m.id));
  f.text.permissionOverwrites.delete = async id => { if (failing.has(id)) throw Object.assign(new Error('request'), { code: 50013 }); return original(id); };
  await f.reconcile(); await f.reconcile();
  assert.equal(store(f.db).access(ids.guild).length, 50);
  f.text.permissionOverwrites.delete = original; await f.reconcile(); assert.equal(store(f.db).access(ids.guild).length, 0);
});
test('restoration keeps newly introduced unrelated member permissions instead of deleting their overwrite', async t => {
  const f = fixture(t); f.link(); f.connect(ids.voice); await f.reconcile(); await f.text.permissionOverwrites.edit(ids.user, { AttachFiles: true });
  f.connect(null); await f.reconcile(); const current = f.text.permissionOverwrites.cache.get(ids.user);
  assert.equal(current.allow.bitfield, P.AttachFiles); assert.equal(current.deny.bitfield, 0n);
});
