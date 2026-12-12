const { createCanvas } = require('@napi-rs/canvas');
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, GatewayIntentBits } = require('discord.js');
const { fail, permitted } = require('./administration/common');
const { rank, progress } = require('./engagement/store');
const { number, clip, clean } = require('./engagement/display');

const hex = /^#[0-9a-f]{6}$/i;
const defaults = { background: '#192536', accent: '#92D6CC' };

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS rankcard_styles (
    guild TEXT, user TEXT, background TEXT NOT NULL, accent TEXT NOT NULL, PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS welcome_styles(guild TEXT PRIMARY KEY,background TEXT NOT NULL,accent TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS guild_appearance (
    guild TEXT PRIMARY KEY, color TEXT, prefix TEXT, activity TEXT)`);
}

function applyAppearance(client, config, settings) {
  if (settings?.prefix != null) config.client.prefix = settings.prefix;
  if (settings?.color) config.client.color = settings.color;
  if (settings?.activity != null)
    client.user.setPresence({ activities: [{ name: settings.activity || '/help' }] });
}

function ready(client, { db, config }) {
  applyAppearance(
    client,
    config,
    db.prepare('SELECT * FROM guild_appearance WHERE guild=?').get(config.server.id),
  );
}

function luminance(background) {
  const rgb = background
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16) / 255);
  const linear = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrast(color) {
  return luminance(color) > 0.179 ? '#000000' : '#FFFFFF';
}

function rounded(ctx, x, y, width, height, color) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, Math.min(width, height) / 2);
  ctx.fillStyle = color;
  ctx.fill();
}

// Measure the ink as well as the advance. Accents, emoji and italic glyphs can
// extend beyond the nominal text box. Never squeeze or split a grapheme.
function label(ctx, value, x, center, width, height, size, minimum, weight = 'bold', right = false) {
  const text = String(value).replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').replace(/\s+/gu, ' ').trim() || '…';
  const measure = candidate => {
    const m = ctx.measureText(candidate);
    const left = Math.max(0, m.actualBoundingBoxLeft);
    return { left, width: left + Math.max(m.width, m.actualBoundingBoxRight),
      top: m.actualBoundingBoxAscent, height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent };
  };
  let shown = text;
  for (let px = size; ; px = Math.max(minimum, px - 2)) {
    ctx.font = `${weight} ${px}px "Helvetica Neue", Arial, sans-serif`;
    const fits = str => {
      const box = measure(str);
      return box.width <= width && box.height <= height;
    };
    if (fits(shown)) break;
    if (px > minimum) continue;
    let low = 1, high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(clip(text, mid))) low = mid;
      else high = mid - 1;
    }
    shown = low === text.length ? '…' : clip(text, low);
    break;
  }
  const box = measure(shown);
  ctx.fillText(shown, x + box.left + (right ? width - box.width : 0), Math.round(center + box.top - box.height / 2));
}

function cardBase(style, height) {
  const canvas = createCanvas(800, height);
  const ctx = canvas.getContext('2d');
  const ink = contrast(style.background);
  const lights = [luminance(style.background), luminance(style.accent)].sort((a, b) => a - b);
  const accent = (lights[1] + 0.05) / (lights[0] + 0.05) >= 3 ? style.accent : ink;
  ctx.fillStyle = style.background;
  ctx.fillRect(0, 0, 800, height);
  ctx.save();
  ctx.globalAlpha = 0.09;
  ctx.strokeStyle = style.accent;
  ctx.lineWidth = 3;
  for (let r = 58; r <= 310; r += 36) {
    ctx.beginPath();
    ctx.arc(792, -110, r, 0, Math.PI);
    ctx.stroke();
  }
  ctx.restore();
  ctx.fillStyle = ink;
  return { canvas, ctx, ink, accent };
}

function renderCard(name, data, style = defaults) {
  const { canvas, ctx, ink, accent } = cardBase(style, 256);
  const { remaining, fraction, toCap } = progress(data);
  const goal = toCap ? 'cap' : `level ${number(data.level + 1)}`;
  for (let n = 0; n < 3; n++) rounded(ctx, 38 + n * 9, 46 - n * 6, 6, 10 + n * 6, accent);
  ctx.fillStyle = ink;
  label(ctx, `Level ${number(data.level)}`, 77, 44, 290, 30, 24, 18);
  const rankText = `Rank #${number(data.position)}`;
  ctx.font = 'bold 21px "Helvetica Neue", Arial, sans-serif';
  const badge = Math.min(330, Math.ceil(ctx.measureText(rankText).width) + 36);
  rounded(ctx, 762 - badge, 23, badge, 42, style.accent);
  ctx.fillStyle = contrast(style.accent);
  label(ctx, rankText, 780 - badge, 44, badge - 36, 26, 21, 16);
  ctx.fillStyle = ink;
  label(ctx, name, 38, 110, 724, 66, 54, 34);
  label(ctx, `${number(data.xp)} XP`, 38, 175, 290, 30, 24, 18);
  label(ctx, remaining ? `${number(remaining)} XP to ${goal}` : 'XP cap reached', 346, 175, 416, 30, 22, 18, 'normal', true);
  ctx.globalAlpha = 0.19;
  rounded(ctx, 38, 204, 724, 18, ink);
  ctx.globalAlpha = 1;
  if (fraction > 0) {
    ctx.clip();
    rounded(ctx, 38, 204, Math.max(1, Math.round(724 * fraction)), 18, accent);
  }
  return canvas.toBuffer('image/png');
}

const rankcard = new SlashCommandBuilder()
  .setName('rankcard')
  .setDescription('View or style an XP rank card')
  .addSubcommand((s) =>
    s
      .setName('show')
      .setDescription('Show an enrolled member’s rank card')
      .addUserOption((o) => o.setName('member').setDescription('Member')),
  )
  .addSubcommand((s) =>
    s
      .setName('style')
      .setDescription('Set your rank card colors')
      .addStringOption((o) =>
        o.setName('background').setDescription('Background hex color, such as #192536').setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('accent').setDescription('Accent hex color, such as #92D6CC').setRequired(true),
      ),
  );

async function showCard(i, { db }) {
  const styling = i.options.getSubcommand() === 'style';
  if (styling) {
    const bg = i.options.getString('background', true),
      accent = i.options.getString('accent', true);
    if (!hex.test(bg)) fail('Use a six-digit background color such as #192536.');
    if (!hex.test(accent)) fail('Use a six-digit accent color such as #92D6CC.');
    db.prepare(
      'INSERT INTO rankcard_styles VALUES(?,?,?,?) ON CONFLICT(guild,user) DO UPDATE SET background=excluded.background,accent=excluded.accent',
    ).run(i.guildId, i.user.id, bg, accent);
  }
  const target = !styling && i.options.getUser('member') ? i.options.getMember('member') : i.member;
  if (!target) fail('Choose a member of this server.');
  const data = rank(db, i.guildId, target.id);
  if (styling && !data.opted_in)
    return i.reply({ content: 'Colors saved. Use `/xp enroll` to join the leaderboard and view your card with `/rankcard show`.',
      flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (!data.opted_in) fail(target.id === i.user?.id ? 'You have not joined the XP leaderboard. Use `/xp enroll` to create a rank card.' : 'This member has not joined the XP leaderboard.');
  const style =
    db.prepare('SELECT * FROM rankcard_styles WHERE guild=? AND user=?').get(i.guildId, target.id) ??
    defaults;
  const { remaining, toCap } = progress(data);
  const description = `${target.displayName} · Rank ${number(data.position)} · Level ${number(data.level)} · ${number(data.xp)} XP · ` +
    (remaining ? `${number(remaining)} XP to ${toCap ? 'the cap' : 'the next level'}` : 'XP cap reached');
  await i.reply({
    ...(styling ? { content: 'Rank card colors saved.' } : {}),
    files: [{ attachment: renderCard(target.displayName, data, style), name: 'rank.png', description }],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

const appearance = new SlashCommandBuilder()
  .setName('appearance')
  .setDescription('Customize Zetacord')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand((s) =>
    s
      .setName('settings')
      .setDescription('Set the prefix, embed color or bot activity')
      .addStringOption((o) => o.setName('prefix').setDescription('Prefix shortcut, or off').setMaxLength(8))
      .addStringOption((o) => o.setName('color').setDescription('Embed color, such as #5865F2'))
      .addStringOption((o) =>
        o.setName('activity').setDescription('Activity shown in the member list').setMaxLength(100),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('nickname')
      .setDescription('Change the bot nickname for this server')
      .addStringOption((o) =>
        o.setName('name').setDescription('New nickname').setRequired(true).setMaxLength(32),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('image')
      .setDescription('Set the bot account avatar or banner (bot owner)')
      .addStringOption((o) =>
        o
          .setName('kind')
          .setDescription('Profile image')
          .setRequired(true)
          .addChoices({ name: 'Avatar', value: 'avatar' }, { name: 'Banner', value: 'banner' }),
      )
      .addAttachmentOption((o) =>
        o.setName('image').setDescription('PNG, JPEG, GIF or WebP under 5 MiB').setRequired(true),
      ),
  );

appearance.addSubcommand((s) =>
  s
    .setName('welcome')
    .setDescription('Configure an illustrated welcome card for the welcome channel')
    .addBooleanOption((o) => o.setName('enabled').setDescription('Include a welcome card').setRequired(true))
    .addStringOption((o) => o.setName('background').setDescription('Background hex color'))
    .addStringOption((o) => o.setName('accent').setDescription('Accent hex color')),
);
function welcomeCard(db, member) {
  const style = db?.prepare('SELECT * FROM welcome_styles WHERE guild=?').get(member.guild.id);
  if (!style) return null;
  const { canvas, ctx, ink, accent } = cardBase(style, 240);
  label(ctx, `Welcome to ${member.guild.name}`, 38, 46, 724, 34, 26, 20);
  label(ctx, member.displayName, 38, 118, 724, 76, 58, 34);
  rounded(ctx, 38, 189, 34, 6, accent);
  ctx.fillStyle = ink;
  const count = Number(member.guild.memberCount);
  label(ctx, Number.isSafeInteger(count) && count > 0 ? `Member #${number(count)}` : 'New member', 85, 192, 650, 30, 23, 18, 'normal');
  return {
    attachment: canvas.toBuffer('image/png'),
    name: 'welcome.png',
    description: member.displayName + ' joined ' + member.guild.name,
  };
}
async function changeAppearance(i, c) {
  permitted(i, c, PermissionFlagsBits.ManageGuild);
  const action = i.options.getSubcommand();
  if (action === 'welcome') {
    if (!i.options.getBoolean('enabled', true)) {
      c.db.prepare('DELETE FROM welcome_styles WHERE guild=?').run(i.guildId);
      return i.reply({ content: 'Welcome cards disabled.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    if (!c.config.channel.welcome) fail('Configure channel.welcome first.');
    const bg = i.options.getString('background') || defaults.background,
      accent = i.options.getString('accent') || defaults.accent;
    if (!hex.test(bg)) fail('Use a six-digit background color such as #192536.');
    if (!hex.test(accent)) fail('Use a six-digit accent color such as #92D6CC.');
    c.db
      .prepare(
        'INSERT INTO welcome_styles VALUES(?,?,?) ON CONFLICT(guild) DO UPDATE SET background=excluded.background,accent=excluded.accent',
      )
      .run(i.guildId, bg, accent);
    return i.reply({
      content: 'Welcome card enabled.',
      files: [welcomeCard(c.db, i.member)],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
  if (action === 'settings') {
    let prefix = i.options.getString('prefix');
    const color = i.options.getString('color'),
      activity = i.options.getString('activity')?.trim() ?? null;
    if (prefix === null && color === null && activity === null)
      fail('Choose a prefix, color or activity to update.');
    if (prefix === 'off') prefix = '';
    if (prefix && /[\s<@>\/]/.test(prefix)) fail('Choose a prefix without spaces, slashes, @ or angle brackets.');
    if (prefix && !c.client.options.intents.has(GatewayIntentBits.MessageContent))
      fail('Prefix shortcuts require the Message Content intent. Use slash commands until the bot operator enables it.');
    if (color !== null && !hex.test(color)) fail('Use a six-digit hex color such as #5865F2.');
    c.db
      .prepare(
        `INSERT INTO guild_appearance VALUES(?,?,?,?) ON CONFLICT(guild) DO UPDATE SET
      color=coalesce(excluded.color,color),prefix=coalesce(excluded.prefix,prefix),activity=coalesce(excluded.activity,activity)`,
      )
      .run(i.guildId, color, prefix, activity);
    applyAppearance(c.client, c.config, { prefix, color, activity });
    const changes = [prefix !== null && (prefix ? `Prefix · **${clean(prefix)}**` : 'Prefix shortcuts off'),
      color && `Embed color · ${color}`, activity !== null && `Activity · ${clean(activity || '/help')}`];
    return i.reply({ content: changes.filter(Boolean).join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (action === 'nickname') {
    await i.guild.members.me.setNickname(i.options.getString('name', true));
    return i.editReply({ content: 'Nickname updated.', allowedMentions: { parse: [] } });
  }
  if (i.user.id !== c.config.client.owner) fail('Only the configured bot owner can edit account images.');
  const file = i.options.getAttachment('image', true);
  const { bytes: image } = await require('./attachments').readImage(file, 5);
  if (i.options.getString('kind', true) === 'avatar') await c.client.user.setAvatar(image);
  else await c.client.user.setBanner(image);
  await i.editReply({ content: 'Profile image updated.', allowedMentions: { parse: [] } });
}
module.exports = {
  init,
  ready,
  renderCard,
  welcomeCard,
  commands: [
    { data: rankcard, execute: showCard },
    { data: appearance, execute: changeAppearance },
  ],
};
