'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { PermissionFlagsBits: P, PermissionsBitField, ChannelType } = require('discord.js');
const calendar = require('../src/automation/calendar');
const automation = require('../src/automation');
const { store } = require('../src/automation/store');
const ids = { guild: '100000000000000001', actor: '100000000000000002', bot: '100000000000000003', channel: '100000000000000004' };
const ms = iso => Date.parse(iso), iso = value => new Date(value).toISOString();
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path); automation.init(db); let closed = false; t.after(() => { if (!closed) db.close(); });
  const events = [], values = {}, guild = { id: ids.guild, name: 'Example' }, all = () => new PermissionsBitField(P.Administrator);
  const actor = { id: ids.actor, user: { id: ids.actor }, permissions: all() }, me = { id: ids.bot, user: { id: ids.bot, bot: true }, permissions: all() };
  guild.members = { async fetch() { return actor; }, async fetchMe() { return me; } };
  const channel = { id: ids.channel, guildId: guild.id, type: ChannelType.GuildText, denied: new Set(), permissionsFor(member) { return this.denied.has(member.id) ? new PermissionsBitField() : all(); }, async send(payload) { events.push(['send', payload]); return { id: 'sent' }; } };
  guild.channels = { async fetch() { return channel; } };
  const client = { user: me.user, guilds: { cache: new Map([[guild.id, guild]]), async fetch() { return guild; } } };
  const context = { db, client, config: { server: { id: guild.id } } };
  const interaction = { guild, guildId: guild.id, user: actor.user,
    options: { getSubcommand: () => values.sub ?? 'calendar', getString: key => values[key] ?? null, getInteger: key => values[key] ?? null, getChannel: () => channel },
    async deferReply() { this.deferred = true; }, async editReply(p) { events.push(['reply', p]); } };
  const put = (name, spec, now, interval = 0) => store(db).put(guild.id, 'timedpost', name, actor.id, { channel: channel.id, template: '@everyone {server}', ...(spec ? { calendar: spec } : {}) }, interval, now);
  return { db, events, values, guild, actor, me, channel, context, interaction, client, put, command: () => automation.commands.find(c => c.data.name === 'timedpost').execute(interaction, context), close: () => { db.close(); closed = true; } };
}
const sent = f => f.events.filter(e => e[0] === 'send');
test('calendar validation accepts canonical IANA zones/weekdays and rejects cron/offset/time errors', () => {
  assert.deepEqual(calendar.weekdays('FRI,mon,wed,mon'), [1, 3, 5]); assert.equal(calendar.normalize({ time: '09:00', timezone: 'UTC' }).weekdays.length, 7);
  for (const value of [{ time: '9:00', timezone: 'UTC' }, { time: '24:00', timezone: 'UTC' }, { time: '10:60', timezone: 'UTC' }, { time: '09:00', timezone: '+01:00' }, { time: '09:00', timezone: 'Unknown/Place' }, { time: '09:00', timezone: 'UTC', weekdays: [] }, { time: '09:00', timezone: 'UTC', weekdays: [0] }]) assert.throws(() => calendar.normalize(value));
  assert.throws(() => calendar.weekdays('* * * * *')); assert.throws(() => calendar.weekdays('mon,holiday'));
});
test('daily/weekday schedules select a strictly future local occurrence across year/leap boundaries', () => {
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'UTC' }, ms('2026-12-06T08:59:59Z'))), '2026-12-06T09:00:00.000Z');
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'UTC' }, ms('2026-12-06T09:00:00Z'))), '2026-12-07T09:00:00.000Z');
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'UTC', weekdays: [1] }, ms('2026-12-31T10:00:00Z'))), '2027-01-04T09:00:00.000Z');
  assert.equal(iso(calendar.next({ time: '12:00', timezone: 'UTC' }, ms('2028-02-28T13:00:00Z'))), '2028-02-29T12:00:00.000Z');
});
test('fractional IANA offsets and opposite sides of the date line use local weekdays', () => {
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'Asia/Kathmandu' }, ms('2026-12-06T00:00:00Z'))), '2026-12-06T03:15:00.000Z');
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'Pacific/Kiritimati', weekdays: [1] }, ms('2026-12-06T12:00:00Z'))), '2026-12-06T19:00:00.000Z');
});
test('spring-forward gaps are skipped, including a weekly schedule whose next selected day is missing', () => {
  assert.equal(iso(calendar.next({ time: '02:30', timezone: 'America/Los_Angeles' }, ms('2026-03-08T08:00:00Z'))), '2026-03-09T09:30:00.000Z');
  assert.equal(iso(calendar.next({ time: '02:30', timezone: 'America/Los_Angeles', weekdays: [7] }, ms('2026-03-07T20:00:00Z'))), '2026-03-15T09:30:00.000Z');
});
test('fall-back folds use the first occurrence only even when next is requested between both occurrences', () => {
  const schedule = { time: '01:30', timezone: 'America/Los_Angeles' };
  assert.equal(iso(calendar.next(schedule, ms('2026-11-01T07:00:00Z'))), '2026-11-01T08:30:00.000Z');
  assert.equal(iso(calendar.next(schedule, ms('2026-11-01T08:30:00Z'))), '2026-11-02T09:30:00.000Z');
  assert.equal(iso(calendar.next(schedule, ms('2026-11-01T08:45:00Z'))), '2026-11-02T09:30:00.000Z');
});
test('half-hour transitions and an entirely skipped calendar date follow the same gap/fold policy', () => {
  assert.equal(iso(calendar.next({ time: '01:45', timezone: 'Australia/Lord_Howe' }, ms('2026-04-04T14:50:00Z'))), '2026-04-05T15:15:00.000Z');
  assert.equal(iso(calendar.next({ time: '02:15', timezone: 'Australia/Lord_Howe' }, ms('2026-10-03T14:00:00Z'))), '2026-10-04T15:15:00.000Z');
  assert.equal(iso(calendar.next({ time: '09:00', timezone: 'Pacific/Apia' }, ms('2011-12-29T23:00:00Z'))), '2011-12-30T19:00:00.000Z');
});
test('timedpost calendar adds no command root, validates schema ordering, saves without immediately sending', async t => {
  const f = fixture(t), command = automation.commands.find(c => c.data.name === 'timedpost').data.toJSON();
  assert.deepEqual(command.options.map(o => o.name), ['set', 'calendar', 'remove', 'list']);
  for (const sub of command.options) { let optional = false; for (const option of sub.options ?? []) { if (!option.required) optional = true; else assert.equal(optional, false); } }
  Object.assign(f.values, { name: 'office', time: '09:00', timezone: 'America/Los_Angeles', weekdays: 'mon,tue,wed,thu,fri', text: 'Office hours in {server}' });
  await f.command(); const row = store(f.db).get(ids.guild, 'timedpost', 'office'); assert.equal(row.interval_ms, 0); assert.deepEqual(row.data.calendar.weekdays, [1, 2, 3, 4, 5]); assert.ok(row.next_ms > Date.now()); assert.equal(sent(f).length, 0);
  const stamp = Math.ceil(row.next_ms / 1000);
  assert.ok(f.events.at(-1)[1].content.includes(`<t:${stamp}:F> (<t:${stamp}:R>)`));
  f.values.sub = 'list'; await f.command(); assert.match(f.events.at(-1)[1].content, /09:00 America\/Los_Angeles/); assert.match(f.events.at(-1)[1].content, /next/);
  assert.ok(f.events.at(-1)[1].content.includes(`<t:${stamp}:F> (<t:${stamp}:R>)`));
});
test('calendar configuration and delivery use the same fresh guild/channel/bot permission checks', async t => {
  const f = fixture(t); Object.assign(f.values, { name: 'office', time: '09:00', timezone: 'UTC', text: 'Office hours' });
  f.actor.permissions = new PermissionsBitField(); await assert.rejects(f.command(), /permission/); f.actor.permissions = new PermissionsBitField(P.Administrator);
  f.channel.denied.add(ids.actor); await assert.rejects(f.command(), /permission/); f.channel.denied.clear();
  f.put('office', { time: '09:00', timezone: 'UTC' }, ms('2026-12-06T08:00:00Z')); f.channel.denied.add(ids.bot);
  await automation.tick(f.client, f.context, ms('2026-12-06T09:00:00Z')); assert.equal(sent(f).length, 0); assert.match(store(f.db).get(ids.guild, 'timedpost', 'office').last_error, /permission/); assert.equal(iso(store(f.db).get(ids.guild, 'timedpost', 'office').next_ms), '2026-12-07T09:00:00.000Z');
});
test('calendar jobs persist through restart and one overdue send jumps over missed occurrences', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-calendar-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = fixture(t, path); first.put('daily', { time: '09:00', timezone: 'UTC' }, ms('2026-12-01T08:00:00Z')); first.close();
  const next = fixture(t, path), now = ms('2026-12-06T10:00:00Z'); await automation.tick(next.client, next.context, now); await automation.tick(next.client, next.context, now);
  assert.equal(sent(next).length, 1); assert.equal(iso(store(next.db).get(ids.guild, 'timedpost', 'daily').next_ms), '2026-12-07T09:00:00.000Z'); assert.deepEqual(sent(next)[0][1].allowedMentions, { parse: [], repliedUser: false });
});
test('claiming a repeated wall time before restart prevents delivery at its second occurrence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-calendar-fold-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = fixture(t, path); first.put('fold', { time: '01:30', timezone: 'America/Los_Angeles' }, ms('2026-11-01T07:00:00Z'));
  const row = store(first.db).get(ids.guild, 'timedpost', 'fold'); assert.equal(store(first.db).claim(row, ms('2026-11-01T08:30:00Z')), true); first.close();
  const next = fixture(t, path); await automation.tick(next.client, next.context, ms('2026-11-01T09:30:00Z')); assert.equal(sent(next).length, 0);
});
test('concurrent calendar ticks and stale claims cannot duplicate delivery', async t => {
  const f = fixture(t); f.put('daily', { time: '09:00', timezone: 'UTC' }, ms('2026-12-06T08:00:00Z'));
  const row = store(f.db).get(ids.guild, 'timedpost', 'daily'), now = ms('2026-12-06T09:00:00Z'); await Promise.all([automation.tick(f.client, f.context, now), automation.tick(f.client, f.context, now)]);
  assert.equal(sent(f).length, 1); assert.equal(store(f.db).claim(row, now), false);
});
test('interval timedposts remain usable and can replace or be replaced by the same named calendar job', async t => {
  const f = fixture(t), now = ms('2026-12-06T08:00:00Z'); f.put('same', null, now, 300000); await automation.tick(f.client, f.context, now + 300000); assert.equal(sent(f).length, 1);
  f.put('same', { time: '09:00', timezone: 'UTC' }, now); assert.equal(store(f.db).get(ids.guild, 'timedpost', 'same').interval_ms, 0);
  f.put('same', null, now, 600000); const row = store(f.db).get(ids.guild, 'timedpost', 'same'); assert.equal(row.data.calendar, undefined); assert.equal(row.next_ms, now + 600000);
});
test('failed calendar delivery advances once and does not block a different due interval job', async t => {
  const f = fixture(t), now = ms('2026-12-06T08:00:00Z'); f.put('a-calendar', { time: '09:00', timezone: 'UTC' }, now); f.put('b-interval', null, now, 3600000);
  let attempt = 0; f.channel.send = async p => { if (!attempt++) throw Object.assign(new Error('private-request'), { code: 50013 }); f.events.push(['send', p]); };
  await automation.tick(f.client, f.context, now + 3600000); assert.equal(sent(f).length, 1); assert.equal(store(f.db).get(ids.guild, 'timedpost', 'a-calendar').last_error, 'Discord action failed (50013).');
});

test('daily wall-clock posts retain their local hour over 23-hour and 25-hour days', () => {
  const schedule = { time: '09:00', timezone: 'America/Los_Angeles' };
  const spring = ms('2026-03-07T17:00:00Z'), fall = ms('2026-10-31T16:00:00Z');
  assert.equal(calendar.next(schedule, spring) - spring, 23 * 3600000);
  assert.equal(calendar.next(schedule, fall) - fall, 25 * 3600000);
});
test('job replacement while fetching permissions invalidates an already claimed calendar delivery', async t => {
  const f = fixture(t), now = ms('2026-12-06T08:00:00Z'); f.put('same', { time: '09:00', timezone: 'UTC' }, now);
  const original = f.guild.members.fetch; f.guild.members.fetch = async () => { f.put('same', null, now + 3600000, 300000); f.guild.members.fetch = original; return original(); };
  await automation.tick(f.client, f.context, now + 3600000); assert.equal(sent(f).length, 0); assert.equal(store(f.db).get(ids.guild, 'timedpost', 'same').interval_ms, 300000);
});
