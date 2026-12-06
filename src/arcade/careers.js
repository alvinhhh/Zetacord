'use strict';
const { randomBytes } = require('node:crypto');
const economy = require('../engagement/store');
const arcade = require('./store');
const { HOUR } = require('./catalog');
const { requireValue: check, MAX } = economy;
const SHIFT_MS = HOUR / 2, CONFIRM_MS = 5 * 60000, PRESTIGE_MAX = 5, CYCLE_MAX = 25;
const jobs = Object.freeze({
  courier: { name: 'Reedway courier', report: 'You carried weather charts between the reed bridges.' },
  keeper: { name: 'Lantern keeper', report: 'You trimmed the lantern wicks along the northern quay.' },
  gardener: { name: 'Canal gardener', report: 'You sorted moonflower cuttings for the canal nursery.' },
});
const ranks = Object.freeze([
  { shifts: 0, name: 'Trainee' }, { shifts: 5, name: 'Practiced' }, { shifts: 12, name: 'Specialist' },
  { shifts: 20, name: 'Lead' }, { shifts: 25, name: 'Master' },
]);
const initialized = new WeakSet();
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
function init(db) {
  if (initialized.has(db)) return;
  arcade.init(db);
  db.exec(`CREATE TABLE IF NOT EXISTS arcade_careers (
    guild_id TEXT NOT NULL,user_id TEXT NOT NULL,career TEXT NOT NULL,
    cycle_shifts INTEGER NOT NULL DEFAULT 0 CHECK(cycle_shifts BETWEEN 0 AND ${CYCLE_MAX}),
    total_shifts INTEGER NOT NULL DEFAULT 0 CHECK(total_shifts BETWEEN 0 AND ${MAX}),
    prestige INTEGER NOT NULL DEFAULT 0 CHECK(prestige BETWEEN 0 AND ${PRESTIGE_MAX}),
    last_shift INTEGER,version INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(guild_id,user_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS arcade_prestige_confirmations (
    guild_id TEXT NOT NULL,user_id TEXT NOT NULL,channel_id TEXT NOT NULL,token TEXT NOT NULL,
    version INTEGER NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(guild_id,user_id)
  ) STRICT;`);
  initialized.add(db);
}
function player(db, guild, user) { return db.prepare('SELECT * FROM arcade_careers WHERE guild_id=? AND user_id=?').get(guild, user) ?? null; }
function rank(p) { return ranks.reduce((best, entry, index) => p.cycle_shifts >= entry.shifts ? index : best, 0); }
function payout(p) { return Math.min(60, 30 + rank(p) * 5 + p.prestige * 2); }
function profile(db, guild, user) {
  const p = player(db, guild, user);
  return p ? { ...p, job: jobs[p.career].name, tier: rank(p), rank: ranks[rank(p)].name, payout: payout(p), nextRankAt: ranks[rank(p) + 1]?.shifts ?? null,
    availableAt: p.last_shift === null ? null : p.last_shift + SHIFT_MS, canPrestige: p.cycle_shifts >= CYCLE_MAX && p.prestige < PRESTIGE_MAX } : null;
}
function scope(value, label) { check(typeof value === 'string' && /^[^\s\x00-\x1f]{1,100}$/.test(value), `A ${label} is required.`); }
function options(action, args) {
  check(args && typeof args === 'object' && !Array.isArray(args), 'Invalid career options.');
  const allowed = { choose: ['career'], shift: [], preview: ['channel'], prestige: ['channel', 'token'] };
  check(Object.hasOwn(allowed, action) && Object.keys(args).every(key => allowed[action].includes(key)), 'Unknown career action or options.');
  if (action === 'choose') { check(typeof args.career === 'string' && Object.hasOwn(jobs, args.career), 'Choose courier, keeper or gardener.'); return { career: args.career }; }
  if (action === 'shift') return {};
  scope(args.channel, 'channel');
  if (action === 'preview') return { channel: args.channel };
  check(typeof args.token === 'string' && /^[a-f0-9]{24}$/.test(args.token), 'Use the confirmation token from /arcade prestige.');
  return { channel: args.channel, token: args.token };
}
function perform(db, { guild, user, interaction, action, args = {}, now = Date.now() }) {
  init(db); scope(guild, 'server'); scope(user, 'member'); scope(interaction, 'Discord interaction ID');
  check(integer(now, 0, 8_000_000_000_000_000), 'Invalid action time.');
  const normalized = options(action, args);
  return economy.once(db, guild, interaction, user, `career:${action}:${JSON.stringify(normalized)}`, now, () => {
    const beforeCoins = economy.member(db, guild, user).coins;
    const beforeXP = db.prepare('SELECT xp FROM arcade_players WHERE guild_id=? AND user_id=?').get(guild, user)?.xp ?? 0;
    let p = player(db, guild, user), result = {};
    if (action === 'choose') {
      arcade.ensurePlayer(db, guild, user);
      if (!p) db.prepare('INSERT INTO arcade_careers(guild_id,user_id,career) VALUES(?,?,?)').run(guild, user, normalized.career);
      else if (p.career !== normalized.career) db.prepare('UPDATE arcade_careers SET career=?,version=version+1 WHERE guild_id=? AND user_id=?').run(normalized.career, guild, user);
      result.changed = !p || p.career !== normalized.career;
    } else {
      check(p, 'Choose a career with /arcade job first.');
      if (action === 'shift') {
        check(p.last_shift === null || now >= p.last_shift + SHIFT_MS, `Next career shift <t:${Math.ceil((p.last_shift + SHIFT_MS) / 1000)}:R>.`);
        check(p.total_shifts < MAX, 'Career lifetime-shift progress is at its limit.');
        const earned = payout(p), previousTier = rank(p);
        arcade.coins(db, guild, user, earned); arcade.xp(db, guild, user, 10);
        db.prepare('UPDATE arcade_careers SET cycle_shifts=MIN(?,cycle_shifts+1),total_shifts=total_shifts+1,last_shift=?,version=version+1 WHERE guild_id=? AND user_id=?').run(CYCLE_MAX, now, guild, user);
        result = { earned, report: jobs[p.career].report, promoted: rank(player(db, guild, user)) > previousTier };
      } else {
        check(p.cycle_shifts >= CYCLE_MAX, 'Prestige requires 25 shifts in the current career cycle.');
        check(p.prestige < PRESTIGE_MAX, 'Career prestige is already at its limit of 5.');
        if (action === 'preview') {
          const token = randomBytes(12).toString('hex');
          db.prepare(`INSERT INTO arcade_prestige_confirmations VALUES(?,?,?,?,?,?) ON CONFLICT(guild_id,user_id)
            DO UPDATE SET channel_id=excluded.channel_id,token=excluded.token,version=excluded.version,expires=excluded.expires`).run(guild, user, normalized.channel, token, p.version, now + CONFIRM_MS);
          result = { token, expires: now + CONFIRM_MS, previousPayout: payout(p), resetPayout: payout({ ...p, cycle_shifts: 0, prestige: p.prestige + 1 }) };
        } else {
          const confirm = db.prepare('SELECT * FROM arcade_prestige_confirmations WHERE guild_id=? AND user_id=?').get(guild, user);
          check(confirm && confirm.channel_id === normalized.channel && confirm.token === normalized.token && confirm.version === p.version && now < confirm.expires && now >= confirm.expires - CONFIRM_MS, 'Prestige confirmation expired, changed or belongs to another channel. Open /arcade prestige again.');
          db.prepare('UPDATE arcade_careers SET cycle_shifts=0,prestige=prestige+1,version=version+1 WHERE guild_id=? AND user_id=?').run(guild, user);
          db.prepare('DELETE FROM arcade_prestige_confirmations WHERE guild_id=? AND user_id=?').run(guild, user);
        }
      }
    }
    // Preview is a read of eligible progress plus a confirmation token, never a reward action.
    const awarded = action === 'preview' || action === 'prestige' ? [] : arcade.awardAchievements(db, guild, user, now);
    return { action, ...result, achievements: awarded, profile: profile(db, guild, user), coins: economy.member(db, guild, user).coins,
      coinDelta: economy.member(db, guild, user).coins - beforeCoins, xpGain: action === 'shift' ? (db.prepare('SELECT xp FROM arcade_players WHERE guild_id=? AND user_id=?').get(guild, user)?.xp ?? 0) - beforeXP : 0 };
  });
}
function describe(db, guild, user, now = Date.now()) {
  const p = profile(db, guild, user);
  return '**Careers**\n' + Object.entries(jobs).map(([id, job]) => `${id}: ${job.name}`).join('\n') +
    '\nChoose with `/arcade job`. All careers have the same pay; switching preserves progress and cooldown. Shifts take a 30-minute cooldown and grant up to 10 arcade XP.\n' +
    (p ? `${p.job} · ${p.rank}\nCycle shifts: ${p.cycle_shifts}/25 · Lifetime: ${p.total_shifts}\nPrestige ${p.prestige}/5 · Next shift: ${p.payout} coins${p.availableAt === null || p.availableAt <= now ? ' · Ready' : ` · <t:${Math.ceil(p.availableAt / 1000)}:R>`}\n${p.nextRankAt === null ? 'Master rank reached.' : `Next rank at ${p.nextRankAt} cycle shifts.`}${p.canPrestige ? '\nPrestige available. Use `/arcade prestige` to review its effects.' : ''}` : 'No career selected.') +
    '\nRanks advance at 5, 12, 20 and 25 shifts. Prestige resets only cycle shifts/rank and adds +2 future shift coins, up to prestige 5. Pay caps at 60 coins; `/economy work` remains separate.';
}
function text(result) {
  const p = result.profile, rewards = result.achievements.length ? `\nAchievements: ${result.achievements.map(a => `${a.name} (+${a.coins} coins)`).join(', ')}.` : '';
  if (result.action === 'preview') return `**Confirm career prestige**\nPrestige ${p.prestige} → ${p.prestige + 1}. Reset current-cycle shifts ${p.cycle_shifts} → 0 and rank ${p.rank} → Trainee.\n` +
    `Keep your career, lifetime shifts, current shift cooldown, coins, arcade/chat XP, items, pets, plots, achievements and roles.\nPermanent benefit: +2 coins per future shift, within the 60-coin cap. Next shift pay drops from ${result.previousPayout} to ${result.resetPayout} while you rebuild rank.\n` +
    `Confirm in this channel with \`/arcade prestige confirm:${result.token}\` before <t:${Math.ceil(result.expires / 1000)}:R>. A new preview, shift or career change invalidates this token.`;
  const heading = result.action === 'choose' ? `${result.changed ? 'Selected' : 'Kept'} ${p.job}.` : result.action === 'shift' ? `${result.report}\nEarned ${result.earned} server coins and ${result.xpGain} arcade XP.${result.promoted ? ` Advanced to ${p.rank}.` : ''}` : `Career prestige is now ${p.prestige}/5. Cycle shifts reset; permanent shift bonus +${p.prestige * 2} coins.`;
  return `${heading}\n${p.rank} · Cycle shifts ${p.cycle_shifts}/25 · Lifetime ${p.total_shifts}\nNext shift reward ${p.payout} coins${p.availableAt === null ? '' : ` · Available <t:${Math.ceil(p.availableAt / 1000)}:R>`}${rewards}\nServer coins: ${result.coins}`;
}
module.exports = { init, jobs, ranks, profile, payout, perform, describe, text, SHIFT_MS, CONFIRM_MS, PRESTIGE_MAX };
