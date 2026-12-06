'use strict';

const C = require('./common');
const metrics = ['messages', 'joins', 'leaves', 'voice_minutes'];
const initialized = new WeakMap();
const epochs = new WeakMap();
function epoch(ctx) { return epochs.get(ctx.db) || 0; }
function live(ctx) { let set = initialized.get(ctx.db); if (!set) initialized.set(ctx.db, set = new Set()); return set; }
function record(ctx, guild, metric, amount, at = Date.now(), event = null) {
  if (!metrics.includes(metric) || !Number.isFinite(amount) || amount <= 0) return false;
  ctx.db.exec('SAVEPOINT sm_activity_record');
  try {
    if (event && !ctx.db.prepare('INSERT OR IGNORE INTO sm_activity_seen VALUES(?,?,?)').run(guild, event, at).changes) {
      ctx.db.exec('RELEASE sm_activity_record'); return false;
    }
    ctx.db.prepare('INSERT INTO sm_series VALUES(?,?,?,?) ON CONFLICT(guild,day,metric) DO UPDATE SET value=value+excluded.value')
      .run(guild, new Date(at).toISOString().slice(0, 10), metric, amount);
    ctx.db.prepare('INSERT INTO sm_totals VALUES(?,?,?) ON CONFLICT(guild,metric) DO UPDATE SET value=value+excluded.value').run(guild, metric, amount);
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
  ctx.db.prepare('DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(member.guild.id, member.id);
  if (!member.user.bot && Number.isFinite(member.joinedTimestamp)) record(ctx, member.guild.id, 'leaves', 1, now, `leave:${member.id}:${member.joinedTimestamp}`);
}
function flush(row, ctx, now) {
  if (now <= row.started) return;
  // Split sessions at UTC midnight. Never infer time before the current process's baseline.
  let start = row.started;
  while (start < now) {
    const midnight = Date.parse(new Date(start).toISOString().slice(0, 10)) + 86400000;
    const end = Math.min(now, midnight);
    record(ctx, row.guild, 'voice_minutes', (end - start) / 60000, start);
    start = end;
  }
  ctx.db.prepare('UPDATE sm_voice_sessions SET started=? WHERE guild=? AND member=?').run(now, row.guild, row.member);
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
    const row = ctx.db.prepare('SELECT * FROM sm_voice_sessions WHERE guild=? AND member=?').get(guild.id, id);
    if (row) {
      // If a previously public channel became restricted, discard the unflushed interval.
      const channel = await guild.channels.fetch(row.channel).catch(() => null);
      if (generation !== epoch(ctx)) return;
      if (C.publicChannel(channel, guild, true)) flush(row, ctx, now);
      ctx.db.prepare('DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(guild.id, id);
    }
    if (await eligible(after) && generation === epoch(ctx)) ctx.db.prepare('INSERT OR REPLACE INTO sm_voice_sessions VALUES(?,?,?,?)').run(guild.id, id, after.channelId, now);
  });
}
async function ready(guild, ctx, now = Date.now()) {
  const generation = epoch(ctx) + 1;
  epochs.set(ctx.db, generation);
  live(ctx).delete(guild.id);
  ctx.db.prepare('DELETE FROM sm_voice_sessions WHERE guild=?').run(guild.id);
  for (const state of guild.voiceStates?.cache?.values() || []) {
    if (await eligible(state) && generation === epoch(ctx)) ctx.db.prepare('INSERT OR REPLACE INTO sm_voice_sessions VALUES(?,?,?,?)').run(guild.id, state.id, state.channelId, now);
  }
  if (generation === epoch(ctx)) live(ctx).add(guild.id);
}
function suspend(ctx) {
  epochs.set(ctx.db, epoch(ctx) + 1);
  live(ctx).delete(ctx.config.server.id);
  ctx.db.prepare('DELETE FROM sm_voice_sessions WHERE guild=?').run(ctx.config.server.id);
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx);
  const guild = interaction.guild;
  const metric = interaction.options.getString('metric', true);
  const threshold = interaction.options.getInteger('threshold', true);
  if (!metrics.includes(metric) || !Number.isSafeInteger(threshold) || threshold < 1) C.fail('Select a metric and a positive whole-number threshold.');
  if (interaction.options.getSubcommand() === 'remove') {
    ctx.db.prepare('DELETE FROM sm_milestones WHERE guild=? AND metric=? AND threshold=?').run(guild.id, metric, threshold);
    return 'Milestone removed.';
  }
  const channel = interaction.options.getChannel('channel', true);
  await C.targetChannel(guild, channel.id, { actor, publicOnly: true });
  if (ctx.db.prepare('SELECT count(*) AS n FROM sm_milestones WHERE guild=?').get(guild.id).n >= 20 && !ctx.db.prepare('SELECT 1 FROM sm_milestones WHERE guild=? AND metric=? AND threshold=?').get(guild.id, metric, threshold)) C.fail('At most 20 milestones can be configured.');
  ctx.db.prepare(`INSERT INTO sm_milestones(guild,metric,threshold,channel) VALUES(?,?,?,?)
    ON CONFLICT(guild,metric,threshold) DO UPDATE SET channel=excluded.channel`).run(guild.id, metric, threshold, channel.id);
  return 'Milestone saved. It will post once when the recorded total reaches the threshold.';
}
function series(ctx, guild, metric, days, now = Date.now()) {
  const since = new Date(now - (days - 1) * 86400000).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  return ctx.db.prepare('SELECT day,value FROM sm_series WHERE guild=? AND metric=? AND day>=? AND day<=? ORDER BY day').all(guild, metric, since, today);
}
async function report(interaction, ctx, now = Date.now()) {
  await C.staff(interaction, ctx);
  const metric = interaction.options.getString('metric', true);
  const days = interaction.options.getInteger('days') || 7;
  const rows = series(ctx, interaction.guild.id, metric, days, now);
  const total = ctx.db.prepare('SELECT value FROM sm_totals WHERE guild=? AND metric=?').get(interaction.guild.id, metric)?.value || 0;
  if (interaction.options.getString('format')==='chart') {
    const {createCanvas}=require('@napi-rs/canvas');
    const canvas=createCanvas(800,330), drawing=canvas.getContext('2d');
    const dayMs=86400000, first=Math.floor(now/dayMs)*dayMs-(days-1)*dayMs;
    const values=new Map(rows.map(r=>[r.day,r.value]));
    const max=Math.max(1,...values.values());
    drawing.fillStyle='#182337';drawing.fillRect(0,0,800,330);
    drawing.fillStyle='#fff';drawing.font='26px sans-serif';
    drawing.fillText(metric.replace('_',' ')+' · '+days+' days',32,44);
    drawing.font='16px sans-serif';drawing.fillText('Daily peak '+Number(max===1&&!rows.length?0:max.toFixed(2)),32,75);
    const width=736/days;
    for(let index=0;index<days;index++) {
      const date=new Date(first+index*dayMs).toISOString().slice(0,10);
      const height=(values.get(date)||0)/max*160;
      drawing.fillStyle='#94d5cc';drawing.fillRect(32+index*width,260-height,Math.max(1,width-3),height);
    }
    drawing.fillStyle='#fff';drawing.fillRect(32,260,736,1);
    const start=new Date(first).toISOString().slice(0,10),end=new Date(now).toISOString().slice(0,10);
    drawing.fillText(start,32,295);drawing.textAlign='right';drawing.fillText(end+' UTC',768,295);
    return {files:[{name:'activity.png',attachment:canvas.toBuffer('image/png'),description:metric+' daily totals from '+start+' to '+end+'; recorded total '+Number(total.toFixed(2))}]};
  }
  return `${metric}: ${Number(total.toFixed(2))} recorded total. UTC daily totals (${days} days):\n${rows.map(row => `${row.day}: ${Number(row.value.toFixed(2))}`).join('\n') || 'No recorded activity.'}`.slice(0, 1950);
}
async function tick(client, ctx, now) {
  const guildId = ctx.config.server.id;
  const guild = await client.guilds.fetch(guildId);
  if (live(ctx).has(guildId)) {
    const generation = epoch(ctx);
    for (const old of ctx.db.prepare('SELECT * FROM sm_voice_sessions WHERE guild=?').all(guildId)) {
      await C.serial(ctx.db, `voice:${guildId}:${old.member}`, async () => {
        const row = ctx.db.prepare('SELECT * FROM sm_voice_sessions WHERE guild=? AND member=?').get(guildId, old.member);
        if (!row) return;
        const state = guild.voiceStates?.cache?.get(row.member);
        const allowed = state?.channelId === row.channel && await eligible(state);
        if (generation !== epoch(ctx)) return;
        if (allowed) flush(row, ctx, now);
        else ctx.db.prepare('DELETE FROM sm_voice_sessions WHERE guild=? AND member=?').run(guildId, row.member);
      });
    }
  }
  const milestones = ctx.db.prepare(`SELECT m.* FROM sm_milestones m JOIN sm_totals t ON t.guild=m.guild AND t.metric=m.metric
    WHERE m.guild=? AND m.announced=0 AND m.due<=? AND t.value>=m.threshold LIMIT 10`).all(guildId, now);
  for (const row of milestones) {
    try {
      const channel = await C.targetChannel(guild, row.channel, { publicOnly: true });
      if (!ctx.db.prepare('SELECT 1 FROM sm_milestones WHERE guild=? AND metric=? AND threshold=? AND announced=0 AND channel=?').get(guildId, row.metric, row.threshold, row.channel)) continue;
      await channel.send({ content: `Activity milestone: ${row.threshold} ${row.metric.replace('_', ' ')} recorded.`, allowedMentions: { parse: [] } });
      ctx.db.prepare('UPDATE sm_milestones SET announced=1 WHERE guild=? AND metric=? AND threshold=?').run(guildId, row.metric, row.threshold);
    } catch { ctx.db.prepare('UPDATE sm_milestones SET due=? WHERE guild=? AND metric=? AND threshold=?').run(now + 600000, guildId, row.metric, row.threshold); }
  }
  ctx.db.prepare('DELETE FROM sm_series WHERE guild=? AND day<?').run(guildId, new Date(now - 90 * 86400000).toISOString().slice(0, 10));
  ctx.db.prepare('DELETE FROM sm_activity_seen WHERE guild=? AND created<?').run(guildId, now - 3 * 86400000);
  ctx.db.prepare('DELETE FROM sm_invite_results WHERE guild=? AND created<?').run(guildId, now - 30 * 86400000);
}

module.exports = { metrics, record, message, memberAdd, memberRemove, ready, voiceStateUpdate, configure, report, series, tick, suspend };
