'use strict';

const C = require('./common');
const { statement } = require('../sql');
const metrics = ['messages', 'joins', 'leaves', 'voice_minutes'];
const labels = { messages: 'Messages', joins: 'Joins', leaves: 'Leaves', voice_minutes: 'Voice minutes' };
const amount = value => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
function milestone(metric, threshold) {
  const unit = labels[metric].toLowerCase();
  return `${amount(threshold)} ${threshold === 1 ? unit.slice(0, -1) : unit}`;
}
const initialized = new WeakMap();
const epochs = new WeakMap();
function epoch(ctx) { return epochs.get(ctx.db) || 0; }
function live(ctx) { let set = initialized.get(ctx.db); if (!set) initialized.set(ctx.db, set = new Set()); return set; }
function eventKey(event) {
  const match = typeof event === 'string' && /^message:([1-9]\d{16,18})$/.exec(event);
  if (match) {
    const id = BigInt(match[1]);
    if (id <= 9223372036854775807n) return id;
  }
  return typeof event === 'number' || typeof event === 'bigint' ? String(event) : event;
}
function addCounters(ctx, guild, metric, amount, at) {
  statement(ctx.db, 'INSERT INTO sm_series VALUES(?,?,?,?) ON CONFLICT(guild,day,metric) DO UPDATE SET value=value+excluded.value')
    .run(guild, new Date(at).toISOString().slice(0, 10), metric, amount);
  statement(ctx.db, 'INSERT INTO sm_totals VALUES(?,?,?) ON CONFLICT(guild,metric) DO UPDATE SET value=value+excluded.value').run(guild, metric, amount);
}
function record(ctx, guild, metric, amount, at = Date.now(), event = null) {
  if (!metrics.includes(metric) || !Number.isFinite(amount) || amount <= 0) return false;
  ctx.db.exec('SAVEPOINT sm_activity_record');
  try {
    if (event && !statement(ctx.db, 'INSERT OR IGNORE INTO sm_activity_seen VALUES(?,?,?)').run(guild, eventKey(event), at).changes) {
      ctx.db.exec('RELEASE sm_activity_record'); return false;
    }
    addCounters(ctx, guild, metric, amount, at);
    ctx.db.exec('RELEASE sm_activity_record'); return true;
  } catch (error) { ctx.db.exec('ROLLBACK TO sm_activity_record; RELEASE sm_activity_record'); throw error; }
}
async function message(message, ctx, now = Date.now()) {
  if (!C.scoped(message.guild, ctx) || !message.author || message.author.bot || message.webhookId || message.system) return;
  const channel = await message.guild.channels.fetch(message.channelId).catch(() => null);
  if (!C.publicChannel(channel, message.guild)) return;
  record(ctx, message.guild.id, 'messages', 1, now, `message:${message.id}`);
}
function memberAdd(member, ctx, now = Date.now()) {
  if (C.scoped(member.guild, ctx) && !member.user.bot && Number.isFinite(member.joinedTimestamp)) record(ctx, member.guild.id, 'joins', 1, now, `join:${member.id}:${member.joinedTimestamp}`);
}
function memberRemove(member, ctx, now = Date.now()) {
  if (!C.scoped(member.guild, ctx)) return;
  statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(member.guild.id, member.id);
  if (!member.user.bot && Number.isFinite(member.joinedTimestamp)) record(ctx, member.guild.id, 'leaves', 1, now, `leave:${member.id}:${member.joinedTimestamp}`);
}
function flush(row, ctx, now, remove = false) {
  if (now <= row.started && !remove) return;
  // Counters and the durable cursor advance together, including across UTC midnight.
  ctx.db.exec('SAVEPOINT sm_voice_flush');
  try {
    let start = row.started;
    while (start < now) {
      const midnight = Date.parse(new Date(start).toISOString().slice(0, 10)) + 86400000;
      const end = Math.min(now, midnight);
      addCounters(ctx, row.guild, 'voice_minutes', (end - start) / 60000, start);
      start = end;
    }
    if (remove) statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(row.guild, row.member);
    else statement(ctx.db, 'UPDATE sm_voice_sessions SET started=? WHERE guild=? AND member=?').run(now, row.guild, row.member);
    ctx.db.exec('RELEASE sm_voice_flush');
  } catch (error) { ctx.db.exec('ROLLBACK TO sm_voice_flush; RELEASE sm_voice_flush'); throw error; }
}
async function eligible(state) {
  if (!state?.channelId || state.member?.user.bot || !state.member || state.suppress || state.selfDeaf || state.serverDeaf) return false;
  const channel = await state.guild.channels.fetch(state.channelId).catch(() => null);
  return C.publicChannel(channel, state.guild, true);
}
async function voiceStateUpdate(before, after, ctx, now = Date.now()) {
  const guild = after?.guild || before?.guild;
  if (!C.scoped(guild, ctx) || !live(ctx).has(guild.id)) return;
  const generation = epoch(ctx);
  const id = after.id || before.id;
  return C.serial(ctx.db, `voice:${guild.id}:${id}`, async () => {
    const row = statement(ctx.db, 'SELECT * FROM sm_voice_sessions WHERE guild=? AND member=?').get(guild.id, id);
    if (row) {
      // If a previously public channel became restricted, discard the unflushed interval.
      const channel = await guild.channels.fetch(row.channel).catch(() => null);
      if (generation !== epoch(ctx)) return;
      if (C.publicChannel(channel, guild, true)) flush(row, ctx, now, true);
      else statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(guild.id, id);
    }
    if (await eligible(after) && generation === epoch(ctx)) statement(ctx.db, 'INSERT OR REPLACE INTO sm_voice_sessions VALUES(?,?,?,?)').run(guild.id, id, after.channelId, now);
  });
}
async function ready(guild, ctx, now = Date.now()) {
  const generation = epoch(ctx) + 1;
  epochs.set(ctx.db, generation);
  live(ctx).delete(guild.id);
  statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=?').run(guild.id);
  for (const state of guild.voiceStates?.cache?.values() || []) {
    if (await eligible(state) && generation === epoch(ctx)) statement(ctx.db, 'INSERT OR REPLACE INTO sm_voice_sessions VALUES(?,?,?,?)').run(guild.id, state.id, state.channelId, now);
  }
  if (generation === epoch(ctx)) live(ctx).add(guild.id);
}
function suspend(ctx) {
  epochs.set(ctx.db, epoch(ctx) + 1);
  live(ctx).delete(ctx.config.server.id);
  statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=?').run(ctx.config.server.id);
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx);
  const guild = interaction.guild;
  const metric = interaction.options.getString('metric', true);
  const threshold = interaction.options.getInteger('threshold', true);
  if (!metrics.includes(metric) || !Number.isSafeInteger(threshold) || threshold < 1) C.fail('Select a metric and a positive whole-number threshold.');
  if (interaction.options.getSubcommand() === 'remove') {
    const removed = statement(ctx.db, 'DELETE FROM sm_milestones WHERE guild=? AND metric=? AND threshold=?').run(guild.id, metric, threshold);
    return removed.changes ? `Removed the milestone for **${milestone(metric, threshold)}**.` : `No milestone is set for **${milestone(metric, threshold)}**.`;
  }
  const channel = interaction.options.getChannel('channel', true);
  await C.targetChannel(guild, channel.id, { actor, publicOnly: true });
  if (statement(ctx.db, 'SELECT count(*) AS n FROM sm_milestones WHERE guild=?').get(guild.id).n >= 20 && !statement(ctx.db, 'SELECT 1 FROM sm_milestones WHERE guild=? AND metric=? AND threshold=?').get(guild.id, metric, threshold)) C.fail('At most 20 milestones can be configured.');
  statement(ctx.db, `INSERT INTO sm_milestones(guild,metric,threshold,channel) VALUES(?,?,?,?)
    ON CONFLICT(guild,metric,threshold) DO UPDATE SET channel=excluded.channel`).run(guild.id, metric, threshold, channel.id);
  const saved = statement(ctx.db, 'SELECT announced FROM sm_milestones WHERE guild=? AND metric=? AND threshold=?').get(guild.id, metric, threshold);
  return `**${milestone(metric, threshold)}** · <#${channel.id}>\n` + (saved.announced
    ? 'Already announced. Choose a higher threshold for a new announcement.'
    : 'Zetacord will post once when the recorded total reaches this milestone.');
}
function series(ctx, guild, metric, days, now = Date.now()) {
  const since = new Date(now - (days - 1) * 86400000).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  return statement(ctx.db, 'SELECT day,value FROM sm_series WHERE guild=? AND metric=? AND day>=? AND day<=? ORDER BY day').all(guild, metric, since, today);
}
async function report(interaction, ctx, now = Date.now()) {
  await C.staff(interaction, ctx);
  const metric = interaction.options.getString('metric', true);
  const days = interaction.options.getInteger('days') || 7;
  const rows = series(ctx, interaction.guild.id, metric, days, now);
  const total = statement(ctx.db, 'SELECT value FROM sm_totals WHERE guild=? AND metric=?').get(interaction.guild.id, metric)?.value || 0;
  const period = `${days} UTC day${days === 1 ? '' : 's'}`;
  const periodTotal = rows.reduce((sum, row) => sum + row.value, 0);
  const heading = `${labels[metric]} · ${period}`;
  const hint = metric === 'messages' ? 'Only eligible public messages count.' :
    metric === 'voice_minutes' ? 'Only eligible public voice sessions count.' : 'Bot accounts are excluded.';
  const summary = `**${heading}**\n${amount(periodTotal)} in this period · ${amount(total)} recorded overall` +
    (!rows.length ? `\nNo recorded activity in this period. ${hint}` : '');
  if (interaction.options.getString('format') === 'chart') {
    const { surface, png } = require('../drawing');
    const canvas = surface(800, 330), drawing = canvas.getContext('2d');
    const dayMs = 86400000, first = Math.floor(now / dayMs) * dayMs - (days - 1) * dayMs;
    const values = new Map(rows.map(r => [r.day, r.value]));
    const peak = Math.max(0, ...values.values());
    drawing.fillStyle = '#182337';
    drawing.fillRect(0, 0, 800, 330);
    drawing.fillStyle = '#fff';
    drawing.font = '26px sans-serif';
    drawing.fillText(heading, 32, 44);
    drawing.font = '16px sans-serif';
    drawing.fillText(`Period total ${amount(periodTotal)} · Daily peak ${amount(peak)}`, 32, 75);
    const width = 736 / days;
    const day = index => new Date(first + index * dayMs).toISOString().slice(0, 10);
    for (let index = 0; index < days; index++) {
      const value = values.get(day(index)) || 0;
      const height = value / (peak || 1) * 160;
      const barWidth = Math.min(100, width * 0.82);
      const center = 32 + (index + 0.5) * width;
      drawing.fillStyle = '#94d5cc';
      drawing.fillRect(center - barWidth / 2, 260 - height, barWidth, height);
      if (days <= 7 && value) {
        drawing.textAlign = 'center';
        drawing.fillStyle = '#fff';
        drawing.fillText(amount(value), center, 254 - height, width - 5);
      }
    }
    drawing.fillStyle = '#fff';
    drawing.fillRect(32, 260, 736, 1);
    drawing.textAlign = 'left';
    drawing.fillText(day(0), 32, 295);
    drawing.textAlign = 'right';
    if (days > 1) drawing.fillText(day(days - 1), 768, 295);
    const description = `${heading} from ${day(0)} to ${day(days - 1)}. Period total ${amount(periodTotal)}. Daily peak ${amount(peak)}.`;
    return { content: summary, files: [{ name: 'activity.png', attachment: png(canvas), description }] };
  }
  const daily = rows.map(row => `\`${row.day}\` · ${amount(row.value)}`).join('\n');
  return daily ? `${summary}\n${daily}` : summary;
}
async function tick(client, ctx, now) {
  const guildId = ctx.config.server.id;
  const guild = await client.guilds.fetch(guildId);
  if (live(ctx).has(guildId)) {
    const generation = epoch(ctx);
    for (const old of statement(ctx.db, 'SELECT * FROM sm_voice_sessions WHERE guild=?').all(guildId)) {
      await C.serial(ctx.db, `voice:${guildId}:${old.member}`, async () => {
        const row = statement(ctx.db, 'SELECT * FROM sm_voice_sessions WHERE guild=? AND member=?').get(guildId, old.member);
        if (!row) return;
        const state = guild.voiceStates?.cache?.get(row.member);
        const allowed = state?.channelId === row.channel && await eligible(state);
        if (generation !== epoch(ctx)) return;
        if (allowed) flush(row, ctx, now);
        else statement(ctx.db, 'DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(guildId, row.member);
      });
    }
  }
  const milestones = statement(ctx.db, `SELECT m.* FROM sm_milestones m JOIN sm_totals t ON t.guild=m.guild AND t.metric=m.metric
    WHERE m.guild=? AND m.announced=0 AND m.due<=? AND t.value>=m.threshold LIMIT 10`).all(guildId, now);
  for (const row of milestones) {
    try {
      const channel = await C.targetChannel(guild, row.channel, { publicOnly: true });
      if (!statement(ctx.db, 'SELECT 1 FROM sm_milestones WHERE guild=? AND metric=? AND threshold=? AND announced=0 AND channel=?').get(guildId, row.metric, row.threshold, row.channel)) continue;
      await channel.send({ content: `**Activity milestone** · ${milestone(row.metric, row.threshold)} recorded.`, allowedMentions: { parse: [] } });
      statement(ctx.db, 'UPDATE sm_milestones SET announced=1 WHERE guild=? AND metric=? AND threshold=?').run(guildId, row.metric, row.threshold);
    } catch { statement(ctx.db, 'UPDATE sm_milestones SET due=? WHERE guild=? AND metric=? AND threshold=?').run(now + 600000, guildId, row.metric, row.threshold); }
  }
  statement(ctx.db, 'DELETE FROM sm_series WHERE guild=? AND day<?').run(guildId, new Date(now - 90 * 86400000).toISOString().slice(0, 10));
  statement(ctx.db, 'DELETE FROM sm_activity_seen WHERE guild=? AND created<?').run(guildId, now - 3 * 86400000);
  statement(ctx.db, 'DELETE FROM sm_invite_results WHERE guild=? AND created<?').run(guildId, now - 30 * 86400000);
}

module.exports = { metrics, record, message, memberAdd, memberRemove, ready, voiceStateUpdate, configure, report, series, tick, suspend };
