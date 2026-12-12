'use strict';

const C = require('./common');
const baselines = new WeakMap();
const pending = new WeakMap();
const epochs = new WeakMap();
const paused = new WeakSet();
function epoch(ctx) { return epochs.get(ctx.db) || 0; }
function live(ctx) { let set = baselines.get(ctx.db); if (!set) baselines.set(ctx.db, set = new Set()); return set; }
async function snapshot(guild) {
  if (!C.has(await C.me(guild), C.P.ManageGuild)) throw new Error('Invite access unavailable.');
  const invites = await guild.invites.fetch();
  const rows = [...invites.values()].map(invite => ({ code: invite.code, uses: invite.uses, inviter: invite.inviter?.id || null }));
  if (guild.vanityURLCode) {
    const vanity = await guild.fetchVanityData();
    rows.push({ code: '$vanity', uses: vanity.uses, inviter: null });
  }
  if (rows.some(row => !Number.isSafeInteger(row.uses) || row.uses < 0)) throw new Error('Incomplete invite snapshot.');
  return rows;
}
function save(ctx, guild, rows, now) {
  ctx.db.exec('SAVEPOINT sm_invite_snapshot');
  try {
    ctx.db.prepare('DELETE FROM sm_invites WHERE guild=?').run(guild);
    for (const row of rows) ctx.db.prepare('INSERT INTO sm_invites VALUES(?,?,?,?)').run(guild, row.code, row.uses, row.inviter);
    ctx.db.prepare('INSERT INTO sm_invite_state VALUES(?,1,?) ON CONFLICT(guild) DO UPDATE SET healthy=1,updated=excluded.updated').run(guild, now);
    ctx.db.exec('RELEASE sm_invite_snapshot');
  } catch (error) { ctx.db.exec('ROLLBACK TO sm_invite_snapshot; RELEASE sm_invite_snapshot'); throw error; }
}
async function ready(guild, ctx, now = Date.now()) {
  const generation = epoch(ctx) + 1;
  epochs.set(ctx.db, generation);
  return C.serial(ctx.db, `invites:${guild.id}`, async () => {
    live(ctx).delete(guild.id);
    try {
      const rows = await snapshot(guild);
      if (epoch(ctx) !== generation) return;
      save(ctx, guild.id, rows, now); live(ctx).add(guild.id); paused.delete(ctx.db);
    }
    catch { ctx.db.prepare('INSERT INTO sm_invite_state VALUES(?,0,?) ON CONFLICT(guild) DO UPDATE SET healthy=0,updated=excluded.updated').run(guild.id, now); }
  });
}
async function memberAdd(member, ctx, now = Date.now()) {
  if (!C.scoped(member.guild, ctx) || member.user.bot || !Number.isFinite(member.joinedTimestamp)) return null;
  const guild = member.guild;
  let counts = pending.get(ctx.db);
  if (!counts) pending.set(ctx.db, counts = new Map());
  counts.set(guild.id, (counts.get(guild.id) || 0) + 1);
  return C.serial(ctx.db, `invites:${guild.id}`, async () => {
    const existing = ctx.db.prepare('SELECT * FROM sm_invite_results WHERE guild=? AND member=? AND joined=?').get(guild.id, member.id, member.joinedTimestamp);
    if (existing) return existing;
    let status = 'unknown', reason = 'snapshot_unavailable', code = null, inviter = null;
    const state = ctx.db.prepare('SELECT * FROM sm_invite_state WHERE guild=?').get(guild.id);
    const previous = ctx.db.prepare('SELECT * FROM sm_invites WHERE guild=?').all(guild.id);
    const generation = epoch(ctx);
    try {
      if (paused.has(ctx.db)) throw new Error('Gateway disconnected.');
      const rows = await snapshot(guild);
      if (generation !== epoch(ctx)) throw new Error('Gateway baseline changed.');
      if (state?.healthy && live(ctx).has(guild.id)) {
        const before = new Map(previous.map(row => [row.code, row]));
        const after = new Map(rows.map(row => [row.code, row]));
        const changes = rows.filter(row => row.uses > (before.get(row.code)?.uses ?? 0));
        const missing = previous.some(row => !after.has(row.code));
        const reset = rows.some(row => before.has(row.code) && row.uses < before.get(row.code).uses);
        if ((counts.get(guild.id) || 0) > 1) { status = 'ambiguous'; reason = 'concurrent_joins'; }
        else if (!missing && !reset && changes.length === 1 && before.has(changes[0].code) && changes[0].uses - before.get(changes[0].code).uses === 1) {
          const changed = changes[0];
          status = changed.code === '$vanity' ? 'vanity' : 'attributed';
          reason = changed.code === '$vanity' ? 'vanity_increment' : 'single_increment';
          code = changed.code; inviter = changed.inviter;
        } else if (changes.length || missing || reset) { status = 'ambiguous'; reason = missing ? 'deleted_or_expired_invite' : reset ? 'counter_reset' : 'multiple_or_unobserved_uses'; }
        else reason = 'no_observed_increment';
      } else reason = 'baseline_unavailable';
      save(ctx, guild.id, rows, now);
      live(ctx).add(guild.id);
      // A lagging counter may belong to this unknown join; never carry that uncertainty into attribution of the next join.
      if (reason === 'no_observed_increment') {
        live(ctx).delete(guild.id);
        ctx.db.prepare('UPDATE sm_invite_state SET healthy=0 WHERE guild=?').run(guild.id);
      }
    } catch {
      live(ctx).delete(guild.id);
      ctx.db.prepare('UPDATE sm_invite_state SET healthy=0,updated=? WHERE guild=?').run(now, guild.id);
    }
    ctx.db.prepare('INSERT INTO sm_invite_results VALUES(?,?,?,?,?,?,?,?)').run(guild.id, member.id, member.joinedTimestamp, status, code, inviter, reason, now);
    return { status, code, inviter, reason };
  }).finally(() => counts.set(guild.id, counts.get(guild.id) - 1));
}
function suspend(ctx) {
  epochs.set(ctx.db, epoch(ctx) + 1);
  paused.add(ctx.db);
  live(ctx).delete(ctx.config.server.id);
  ctx.db.prepare('UPDATE sm_invite_state SET healthy=0 WHERE guild=?').run(ctx.config.server.id);
}
async function inviteCreate(invite, ctx) {
  if (!C.scoped(invite.guild, ctx) || !Number.isSafeInteger(invite.uses) || invite.uses !== 0) return;
  return C.serial(ctx.db, `invites:${invite.guild.id}`, async () => {
    if (live(ctx).has(invite.guild.id)) ctx.db.prepare('INSERT OR IGNORE INTO sm_invites VALUES(?,?,?,?)').run(invite.guild.id, invite.code, invite.uses, invite.inviter?.id || null);
  });
}
const reasons = {
  concurrent_joins: 'Several members joined at once.',
  deleted_or_expired_invite: 'An invite disappeared or expired.',
  counter_reset: 'An invite counter reset.',
  multiple_or_unobserved_uses: 'Invite uses changed without a unique match.',
  no_observed_increment: 'No invite counter increased.',
  baseline_unavailable: 'No earlier count was available to compare.',
  snapshot_unavailable: 'Invite counts were unavailable.',
};
function attribution(row) {
  if (row.status === 'attributed') {
    const inviter = row.inviter ? ` · Inviter <@${row.inviter}>` : ' · Inviter unknown';
    return `**Likely match**${inviter} · One invite gained a use.`;
  }
  if (row.status === 'vanity') return '**Server invite** · The custom invite gained a use.';
  const status = row.status === 'ambiguous' ? 'Ambiguous' : 'Unknown';
  return `**${status}** · ${Object.hasOwn(reasons, row.reason) ? reasons[row.reason] : 'No reliable invite match.'}`;
}
async function report(interaction, ctx) {
  await C.staff(interaction, ctx);
  const member = interaction.options.getUser('member', true);
  const rows = ctx.db.prepare('SELECT * FROM sm_invite_results WHERE guild=? AND member=? ORDER BY joined DESC LIMIT 5').all(interaction.guild.id, member.id);
  if (!rows.length) return 'No recorded joins for that member. Check again after their next join. Records are kept for 30 days.';
  const lines = rows.map(row => {
    const joined = Math.floor(row.joined / 1000);
    return `<t:${joined}:f> · <t:${joined}:R>\n${attribution(row)}`;
  });
  return `**Recent joins · <@${member.id}>**\n${lines.join('\n\n')}`;
}

module.exports = { ready, memberAdd, inviteCreate, report, suspend, attribution };
