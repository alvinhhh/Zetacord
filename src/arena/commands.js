'use strict';
const { randomUUID, randomInt } = require('node:crypto');
const { SlashCommandBuilder, ChannelType, MessageFlags } = require('discord.js');
const { P, fail, home, bot, noMentions } = require('../automation/safety');
const { init, atomic, locked, match, expire, live, owned, profile, drills, finish } = require('./store');
const { fighter, intact, act, TURN_MS } = require('./game');
const { board, safe } = require('./view');
const { number, time, bar } = require('../arcade/format');
const data = new SlashCommandBuilder().setName('arena').setDescription('Train collection characters and challenge another member').setDMPermission(false)
  .addSubcommand(s => s.setName('select').setDescription('Select a character you currently own').addStringOption(o => o.setName('id').setDescription('Collection character ID').setRequired(true).setMaxLength(32)))
  .addSubcommand(s => s.setName('profile').setDescription('Show selection, training and arena record').addUserOption(o => o.setName('member').setDescription('Member')))
  .addSubcommand(s => s.setName('train').setDescription('Train the selected character once per hour'))
  .addSubcommand(s => s.setName('challenge').setDescription('Challenge another member using selected characters').addUserOption(o => o.setName('member').setDescription('Opponent').setRequired(true)))
  .addSubcommand(s => s.setName('status').setDescription('Show your current or most recent arena match'))
  .addSubcommand(s => s.setName('resume').setDescription('Publish fresh controls for your current match here'))
  .addSubcommand(s => s.setName('rankings').setDescription('Show server arena rankings'));
async function channel(guild, id) {
  const c = await guild.channels.fetch(id, { force: true });
  if (!c || c.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type)) fail('Use the arena in a server text or announcement channel.');
  if (!c.permissionsFor(await bot(guild))?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) fail('The bot needs View Channel, Send Messages and Embed Links here.');
  return c;
}
async function member(guild, user, c) {
  const m = await guild.members.fetch({ user, force: true });
  if (m.user.bot || !c.permissionsFor(m)?.has([P.ViewChannel, P.SendMessages])) fail('Arena players must be human members who can view and send messages here.');
  return m;
}
function selected(db, guild, user) {
  const p = profile(db, guild, user), card = p?.card && owned(db, guild, user, p.card);
  if (!card) fail('Both players must select a character they currently own with /arena select.');
  return { card, fighter: fighter(card, drills(db, guild, user, card.id).drills) };
}
function brief(i, content) { return i.editReply({ content: content.slice(0, 2000), allowedMentions: noMentions }); }
function mutation(i, db, action, fn) {
  // Legacy callers without Discord interaction IDs keep their existing behavior.
  if (typeof i.id !== 'string' || !i.id) return atomic(db, fn);
  const request = JSON.stringify(action === 'select' ? i.options.getString('id').toLowerCase() : action === 'challenge' ? i.options.getUser('member', true).id : null);
  return atomic(db, () => {
    const stored = db.prepare('SELECT * FROM arena_command_receipts WHERE guild=? AND interaction=?').get(i.guildId, i.id);
    if (stored) {
      if (stored.user !== i.user.id || stored.channel !== i.channelId || stored.action !== action || stored.request !== request) fail('This command ID has already been used.');
      return JSON.parse(stored.result);
    }
    const result = fn();
    db.prepare('INSERT INTO arena_command_receipts VALUES(?,?,?,?,?,?,?,?)').run(i.guildId, i.id, i.user.id, i.channelId, action, request, JSON.stringify(result), Date.now());
    return result;
  });
}
async function post(i, context, row) {
  // A retry may arrive after the match advanced or its board was already delivered.
  expire(context.db, row.guild, Date.now());
  row = match(context.db, row.id);
  if (!['pending', 'active'].includes(row.state)) return i.editReply({ ...board(row), components: [] });
  if (row.message) return brief(i, `Arena board: https://discord.com/channels/${row.guild}/${row.channel}/${row.message}`);
  // Persist before delivery; resume can safely bind a new board after an uncertain send.
  const c = await channel(i.guild, row.channel);
  const sent = await c.send(board(row));
  expire(context.db, row.guild, Date.now());
  const changed = context.db.prepare('UPDATE arena_matches SET message=? WHERE id=? AND version=? AND message IS NULL').run(sent.id, row.id, row.version);
  if (!changed.changes) {
    // The new message has no authority over this match. Disable its visible controls when possible.
    await sent.edit?.({ components: [] }).catch(() => {});
    const current = match(context.db, row.id);
    if (current.message && ['pending', 'active'].includes(current.state)) return brief(i, `Arena board: https://discord.com/channels/${current.guild}/${current.channel}/${current.message}`);
    return i.editReply({ ...board(current), components: [] });
  }
  await brief(i, `Arena board: https://discord.com/channels/${row.guild}/${row.channel}/${sent.id}`);
}
function recent(db, guild, user, now) {
  return live(db, guild, user, now) ?? db.prepare('SELECT * FROM arena_matches WHERE guild=? AND (a=? OR b=?) ORDER BY created DESC,rowid DESC LIMIT 1').get(guild, user, user);
}
async function execute(i, context) {
  if (!home(i.guild, context)) fail('Use the arena in the configured server.');
  init(context.db);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  return locked(context.db, i.guildId, async () => {
    const db = context.db, now = Date.now(), action = i.options.getSubcommand(), c = await channel(i.guild, i.channelId);
    await member(i.guild, i.user.id, c);
    if (action === 'rankings') {
      const rows = db.prepare('SELECT * FROM arena_rankings WHERE guild=? ORDER BY points DESC,wins DESC,user LIMIT 10').all(i.guildId);
      return brief(i, rows.length ? ['**Arena rankings** · 3 points per win · 1 per draw',
        ...rows.map((r, n) => `${n + 1}. <@${r.user}> · **${number(r.points)}** · ${number(r.wins)}W ${number(r.losses)}L ${number(r.draws)}D`)].join('\n') :
        'No ranked arena matches. Select a character with \`/arena select\` and invite a player with \`/arena challenge\`.');
    }
    if (action === 'profile') {
      const user = i.options.getUser('member')?.id ?? i.user.id, p = profile(db, i.guildId, user), card = p?.card && owned(db, i.guildId, user, p.card);
      const training = card ? drills(db, i.guildId, user, card.id) : null;
      const keys = card ? db.prepare('SELECT points FROM card_preferences WHERE guild=? AND user=? AND card=?').get(i.guildId, user, card.id)?.points ?? 0 : 0;
      const rank = db.prepare('SELECT * FROM arena_rankings WHERE guild=? AND user=?').get(i.guildId, user);
      const lines = [`**Arena profile** · <@${user}>`];
      if (card) {
        const stats = fighter(card, training.drills);
        const next = training.drills >= 20 ? 'Training complete' : training.train_at > now ? `Next drill ${time(training.train_at)}` : 'Drill ready';
        lines.push(`**${safe(card.name)}** · \`${card.id}\` · ${stats.max} HP · ${stats.power} power`,
          `${bar(training.drills, 20)} ${training.drills}/20 drills · ${next}`, `Collection keys: ${number(Math.max(0, Number(keys) || 0))}`);
      } else lines.push('No owned character selected. Use an ID from \`/collection view\` with \`/arena select\`.');
      lines.push(`${number(rank?.points ?? 0)} points · ${number(rank?.wins ?? 0)}W ${number(rank?.losses ?? 0)}L ${number(rank?.draws ?? 0)}D`);
      return brief(i, lines.join('\n'));
    }
    if (action === 'select') {
      const id = i.options.getString('id').toLowerCase();
      const reply = mutation(i, db, action, () => {
        if (live(db, i.guildId, i.user.id, now)) fail('Finish or decline your current match before changing selection.');
        if (!owned(db, i.guildId, i.user.id, id)) fail('Select a character you currently own in this server.');
        db.prepare('INSERT INTO arena_profiles(guild,user,card) VALUES(?,?,?) ON CONFLICT(guild,user) DO UPDATE SET card=excluded.card').run(i.guildId, i.user.id, id);
        return `Selected \`${id}\`. Train with \`/arena train\` or invite another player with \`/arena challenge\`.`;
      });
      return brief(i, reply);
    }
    if (action === 'train') {
      const result = mutation(i, db, action, () => {
        if (live(db, i.guildId, i.user.id, now)) fail('Training is unavailable during a pending or active match.');
        const { card } = selected(db, i.guildId, i.user.id), training = drills(db, i.guildId, i.user.id, card.id);
        if (training.drills >= 20) fail('This character has completed all 20 drills.');
        if (training.train_at > now) fail(`Next drill <t:${Math.ceil(training.train_at / 1000)}:R>.`);
        db.prepare('INSERT INTO arena_training(guild,user,card,drills,train_at) VALUES(?,?,?,1,?) ON CONFLICT(guild,user,card) DO UPDATE SET drills=drills+1,train_at=excluded.train_at').run(i.guildId, i.user.id, card.id, now + 3600000);
        return training.drills + 1;
      });
      const stats = fighter({ name: '' }, result);
      const next = result === 20 ? 'Training complete.' : `${4 - result % 4} more drill${result % 4 === 3 ? '' : 's'} to +1 power.`;
      return brief(i, `**Drill complete** · ${bar(result, 20)} ${result}/20\n${stats.max} HP · ${stats.power} power · ${next}`);
    }
    if (action === 'challenge') {
      const target = i.options.getUser('member', true);
      if (target.id === i.user.id || target.bot) fail('Choose another human server member.');
      await member(i.guild, target.id, c);
      const row = mutation(i, db, action, () => {
        if (live(db, i.guildId, i.user.id, now) || live(db, i.guildId, target.id, now)) fail('One of these members already has a pending or active match.');
        if ((profile(db, i.guildId, i.user.id)?.challenge_at ?? 0) > now) fail('Wait one minute between challenges.');
        if (db.prepare("SELECT count(*) AS n FROM arena_matches WHERE guild=? AND state IN ('pending','active')").get(i.guildId).n >= 100) fail('The arena has 100 live matches. Wait for a match to finish.');
        const a = selected(db, i.guildId, i.user.id), b = selected(db, i.guildId, target.id), id = randomUUID().replaceAll('-', '');
        db.prepare(`INSERT INTO arena_matches(id,guild,channel,a,b,card_a,card_b,state,next_user,combat,created,expires)
          VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?)`).run(id, i.guildId, i.channelId, i.user.id, target.id, a.card.id, b.card.id, i.user.id,
          JSON.stringify({ a: a.fighter, b: b.fighter }), now, now + 300000);
        db.prepare('UPDATE arena_profiles SET challenge_at=? WHERE guild=? AND user=?').run(now + 60000, i.guildId, i.user.id);
        return match(db, id);
      });
      return post(i, context, row);
    }
    if (action === 'resume') {
      const refreshed = mutation(i, db, action, () => {
        const row = recent(db, i.guildId, i.user.id, now);
        if (!row || !['pending', 'active'].includes(row.state)) fail('This match has ended. Use /arena status.');
        if (row.channel !== i.channelId) fail(`Resume this match in <#${row.channel}>.`);
        if (row.resume_at + 30000 > now) fail('Wait 30 seconds before publishing another arena board.');
        if (!intact(db, row)) return finish(db, row, null, 'Character ownership changed. Match closed without ranking changes.', now, false);
        db.prepare('UPDATE arena_matches SET version=version+1,message=NULL,resume_at=? WHERE id=? AND version=?').run(now, row.id, row.version);
        return match(db, row.id);
      });
      return post(i, context, refreshed);
    }
    const row = atomic(db, () => recent(db, i.guildId, i.user.id, now));
    if (!row) return brief(i, 'No arena match. Select a character and use /arena challenge.');
    if (action === 'status') return i.editReply({ ...board(row), components: [] });
    fail('Unknown arena action.');
  });
}
async function participants(guild, row, c) {
  try { await member(guild, row.a, c); await member(guild, row.b, c); return true; }
  catch (error) { if (error.expose || error.code === 10007) return false; throw error; }
}
async function component(i, context) {
  if (!i.customId?.startsWith('arena:')) return false;
  if (!home(i.guild, context)) fail('Use the arena in the configured server.');
  const parsed = /^arena:([a-f0-9]{32}):(\d{1,8}):([a-z]+)$/.exec(i.customId);
  if (!parsed) fail('This arena control is invalid.');
  init(context.db);
  await i.deferUpdate();
  return locked(context.db, i.guildId, async () => {
    const [, id, version, action] = parsed, db = context.db, now = Date.now();
    const row = atomic(db, () => { expire(db, i.guildId, now); return match(db, id); });
    if (!row || row.guild !== i.guildId || row.channel !== i.channelId || row.message !== i.message?.id || row.version !== Number(version) || !['pending', 'active'].includes(row.state)) fail('This arena control is out of date. Use /arena status or /arena resume.');
    if (![row.a, row.b].includes(i.user.id)) fail('Only these two arena players can use this control.');
    if (row.state === 'pending' && ((['accept', 'decline'].includes(action) && i.user.id !== row.b) || (action === 'withdraw' && i.user.id !== row.a))) fail('This challenge control belongs to the other player.');
    if (row.state === 'active' && row.next_user !== i.user.id) fail('Wait for your turn.');
    const c = await channel(i.guild, row.channel), valid = await participants(i.guild, row, c);
    const updated = atomic(db, () => {
      const current = match(db, row.id);
      if (current.version !== row.version || current.message !== row.message || current.expires <= Date.now()) fail('This arena control expired or changed. Use /arena status.');
      if (!valid || !intact(db, current)) return finish(db, current, null, 'Player access or character ownership changed. Match closed without ranking changes.', now, false);
      if (current.state === 'pending') {
        if (['decline', 'withdraw'].includes(action)) return finish(db, current, null, action === 'decline' ? 'Challenge declined.' : 'Challenge withdrawn.', now, false);
        if (action !== 'accept') fail('Unknown challenge control.');
        db.prepare("UPDATE arena_matches SET state='active',next_user=?,version=version+1,expires=?,result='The duel begins.' WHERE id=? AND version=?").run(randomInt(2) ? current.a : current.b, now + TURN_MS, current.id, current.version);
        return match(db, current.id);
      }
      return act(db, current, i.user.id, action, now);
    });
    await i.editReply(board(updated)); return true;
  });
}
module.exports = { commands: [{ data, execute }], component };
