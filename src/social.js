const { SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const { fail, channel } = require('./administration/common');

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS birthdays (
    guild TEXT,user TEXT,month INTEGER,day INTEGER,announced INTEGER,PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS birthday_channels (guild TEXT PRIMARY KEY,channel TEXT);
    CREATE TABLE IF NOT EXISTS reputation (guild TEXT,giver TEXT,receiver TEXT,day INTEGER,PRIMARY KEY(guild,giver,day))`);
}
const birthday = new SlashCommandBuilder()
  .setName('birthday')
  .setDescription('Opt in to a server birthday announcement')
  .addSubcommand((s) =>
    s
      .setName('set')
      .setDescription('Share your birthday month and day in this server')
      .addIntegerOption((o) =>
        o.setName('month').setDescription('Month (1–12)').setMinValue(1).setMaxValue(12).setRequired(true),
      )
      .addIntegerOption((o) =>
        o.setName('day').setDescription('Day of month').setMinValue(1).setMaxValue(31).setRequired(true),
      ),
  )
  .addSubcommand((s) => s.setName('remove').setDescription('Remove your birthday'))
  .addSubcommand((s) => s.setName('upcoming').setDescription('Show the next ten birthdays'))
  .addSubcommand((s) =>
    s
      .setName('channel')
      .setDescription('Set or disable the birthday channel (Manage Server)')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Announcement channel; omit to disable')
          .addChannelTypes(ChannelType.GuildText),
      ),
  );
const reputation = new SlashCommandBuilder()
  .setName('reputation')
  .setDescription('Give a member reputation')
  .addSubcommand((s) =>
    s
      .setName('give')
      .setDescription('Give a member one point, once per UTC day')
      .addUserOption((o) => o.setName('member').setDescription('Member').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('show')
      .setDescription('View reputation')
      .addUserOption((o) => o.setName('member').setDescription('Member')),
  )
  .addSubcommand((s) => s.setName('leaderboard').setDescription('Top ten members by reputation'));
const quiet = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
function nextBirthday(month, day, today) {
  const year = new Date(today).getUTCFullYear();
  for (let y = year; y <= year + 8; y++) {
    const date = Date.UTC(y, month - 1, day);
    if (date >= today && new Date(date).getUTCMonth() === month - 1) return date;
  }
}
async function birthdays(i, c) {
  const g = i.guildId,
    user = i.user.id,
    sub = i.options.getSubcommand(),
    db = c.db;
  if (sub === 'channel') {
    if (!i.memberPermissions.has(P.ManageGuild)) fail('Manage Server is required.');
    const dest = i.options.getChannel('channel');
    if (!dest) {
      db.prepare('DELETE FROM birthday_channels WHERE guild=?').run(g);
      return i.reply(quiet('Birthday announcements disabled.'));
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await channel(i, c, dest.id);
    db.prepare(
      'INSERT INTO birthday_channels VALUES(?,?) ON CONFLICT(guild) DO UPDATE SET channel=excluded.channel',
    ).run(g, dest.id);
    return i.editReply('Birthday announcements enabled in <#' + dest.id + '>.');
  }
  if (sub === 'remove') {
    db.prepare('DELETE FROM birthdays WHERE guild=? AND user=?').run(g, user);
    return i.reply(quiet('Birthday removed.'));
  }
  if (sub === 'set') {
    const m = i.options.getInteger('month', true),
      d = i.options.getInteger('day', true),
      sample = new Date(Date.UTC(2000, m - 1, d));
    if (d < 1 || sample.getUTCMonth() !== m - 1) fail('Enter a valid month and day.');
    db.prepare(
      'INSERT INTO birthdays VALUES(?,?,?,?,NULL) ON CONFLICT(guild,user) DO UPDATE SET month=excluded.month,day=excluded.day',
    ).run(g, user, m, d);
    return i.reply(quiet('Birthday saved. Use /birthday remove to withdraw.'));
  }
  const today = Math.floor(Date.now() / 86400000) * 86400000;
  const rows = db
    .prepare('SELECT user,month,day FROM birthdays WHERE guild=?')
    .all(g)
    .map((r) => ({ ...r, date: nextBirthday(r.month, r.day, today) }))
    .sort((a, b) => a.date - b.date)
    .slice(0, 10);
  return i.reply(
    quiet(
      rows.map((r) => '<@' + r.user + '> · <t:' + r.date / 1000 + ':D>').join('\n') ||
        'No upcoming birthdays.',
    ),
  );
}
async function rep(i, c) {
  const action = i.options.getSubcommand(),
    g = i.guildId,
    db = c.db;
  if (action === 'leaderboard') {
    const rows = db
      .prepare(
        'SELECT receiver,COUNT(*) AS n FROM reputation WHERE guild=? GROUP BY receiver ORDER BY n DESC,receiver LIMIT 10',
      )
      .all(g);
    return i.reply(
      quiet(
        rows.map((r, k) => k + 1 + '. <@' + r.receiver + '> · ' + r.n).join('\n') ||
          'No reputation points yet.',
      ),
    );
  }
  const member = i.options.getUser('member') ? i.options.getMember('member') : i.member;
  if (!member || member.user.bot) fail('Choose a member of this server.');
  if (action === 'give') {
    if (i.user.id === member.id) fail('Choose another member.');
    const added = db
      .prepare('INSERT OR IGNORE INTO reputation VALUES(?,?,?,?)')
      .run(g, i.user.id, member.id, Math.floor(Date.now() / 86400000));
    if (!added.changes) fail('You have already given reputation today.');
  }
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM reputation WHERE guild=? AND receiver=?')
    .get(g, member.id);
  return i.reply(quiet('<@' + member.id + '> · ' + row.n + ' reputation'));
}
function memberRemove(member, c) {
  c.db.prepare('DELETE FROM birthdays WHERE guild=? AND user=?').run(member.guild.id, member.id);
}
async function tick(client, c, now) {
  const g = c.config.server.id,
    d = new Date(now),
    year = d.getUTCFullYear();
  const dest = c.db.prepare('SELECT channel FROM birthday_channels WHERE guild=?').get(g);
  if (!dest) return;
  const target = client.guilds.cache.get(g)?.channels.cache.get(dest.channel);
  if (!target?.isSendable()) return;
  const due = c.db
    .prepare('SELECT user FROM birthdays WHERE guild=? AND month=? AND day=? AND announced IS NOT ? LIMIT 20')
    .all(g, d.getUTCMonth() + 1, d.getUTCDate(), year);
  for (const { user } of due) {
    try {
      await target.guild.members.fetch({ user, force: true });
    } catch (error) {
      if (error.code === 10007) c.db.prepare('DELETE FROM birthdays WHERE guild=? AND user=?').run(g, user);
      continue;
    }
    if (
      !c.db
        .prepare('SELECT 1 FROM birthdays WHERE guild=? AND user=? AND month=? AND day=?')
        .get(g, user, d.getUTCMonth() + 1, d.getUTCDate())
    )
      continue;
    await target.send({
      content: 'Happy birthday, <@' + user + '>!',
      allowedMentions: { users: [user], parse: [] },
      nonce: require('node:crypto')
        .createHash('sha256')
        .update([g, user, year].join(':'))
        .digest('hex')
        .slice(0, 24),
      enforceNonce: true,
    });
    c.db.prepare('UPDATE birthdays SET announced=? WHERE guild=? AND user=?').run(year, g, user);
  }
}
module.exports = {
  init,
  tick,
  memberRemove,
  nextBirthday,
  commands: [
    { data: birthday, execute: birthdays },
    { data: reputation, execute: rep },
  ],
};
