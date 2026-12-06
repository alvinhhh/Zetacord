const { createCanvas } = require('@napi-rs/canvas');
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, GatewayIntentBits } = require('discord.js');
const { fail, permitted } = require('./administration/common');
const { rank } = require('./engagement/store');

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

function contrast(background) {
  const rgb = background
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16) / 255);
  const linear = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const light = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  return light > 0.179 ? '#000000' : '#FFFFFF';
}

function renderCard(name, data, style) {
  const canvas = createCanvas(800, 256);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = style.background;
  ctx.fillRect(0, 0, 800, 256);
  ctx.fillStyle = style.accent;
  ctx.fillRect(0, 0, 12, 256);
  ctx.fillStyle = contrast(style.background);
  ctx.font = '24px sans-serif';
  ctx.fillText('RANK ' + data.position + '     LEVEL ' + data.level, 42, 50);
  ctx.font = 'bold 46px sans-serif';
  ctx.fillText(name, 42, 121, 710);
  ctx.font = '21px sans-serif';
  ctx.fillText(data.xp.toLocaleString('en-US') + ' / ' + data.next.toLocaleString('en-US') + ' XP', 42, 178);
  const floor = 100 * data.level ** 2;
  const fraction = Math.max(0, Math.min(1, (data.xp - floor) / (data.next - floor)));
  ctx.fillRect(42, 199, 716, 16);
  ctx.fillStyle = style.background;
  ctx.fillRect(44, 201, 712, 12);
  ctx.fillStyle = style.accent;
  ctx.fillRect(44, 201, Math.round(712 * fraction), 12);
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
  if (i.options.getSubcommand() === 'style') {
    const bg = i.options.getString('background', true),
      accent = i.options.getString('accent', true);
    if (!hex.test(bg) || !hex.test(accent)) fail('Use six-digit hex colors such as #192536.');
    db.prepare(
      'INSERT INTO rankcard_styles VALUES(?,?,?,?) ON CONFLICT(guild,user) DO UPDATE SET background=excluded.background,accent=excluded.accent',
    ).run(i.guildId, i.user.id, bg, accent);
    return i.reply({ content: 'Rank card colors saved.', flags: MessageFlags.Ephemeral });
  }
  const target = i.options.getUser('member') ? i.options.getMember('member') : i.member;
  if (!target) fail('Choose a member of this server.');
  const data = rank(db, i.guildId, target.id);
  if (!data.opted_in) fail('This member has not joined the XP leaderboard.');
  const style =
    db.prepare('SELECT * FROM rankcard_styles WHERE guild=? AND user=?').get(i.guildId, target.id) ??
    defaults;
  const description =
    target.displayName + ' · Rank ' + data.position + ' · Level ' + data.level + ' · ' + data.xp + ' XP';
  await i.reply({
    files: [{ attachment: renderCard(target.displayName, data, style), name: 'rank.png', description }],
    flags: MessageFlags.Ephemeral,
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

appearance.addSubcommand(s=>s.setName('welcome').setDescription('Configure an illustrated welcome card for the welcome channel')
  .addBooleanOption(o=>o.setName('enabled').setDescription('Include a welcome card').setRequired(true))
  .addStringOption(o=>o.setName('background').setDescription('Background hex color'))
  .addStringOption(o=>o.setName('accent').setDescription('Accent hex color')));
function welcomeCard(db,member) {
  const style=db?.prepare('SELECT * FROM welcome_styles WHERE guild=?').get(member.guild.id);
  if (!style) return null;
  const canvas=createCanvas(800,240),ctx=canvas.getContext('2d');
  ctx.fillStyle=style.background;ctx.fillRect(0,0,800,240);
  ctx.fillStyle=style.accent;ctx.fillRect(0,0,12,240);
  ctx.fillStyle=contrast(style.background);ctx.font='24px sans-serif';
  ctx.fillText(member.guild.name,42,55,712);
  ctx.font='bold 48px sans-serif';ctx.fillText(member.displayName,42,133,712);
  ctx.font='23px sans-serif';ctx.fillText('Member '+Number(member.guild.memberCount).toLocaleString('en-US'),42,192);
  return {attachment:canvas.toBuffer('image/png'),name:'welcome.png',description:member.displayName+' joined '+member.guild.name};
}
async function changeAppearance(i, c) {
  permitted(i, c, PermissionFlagsBits.ManageGuild);
  const action = i.options.getSubcommand();
  if (action==='welcome') {
    if (!i.options.getBoolean('enabled',true)) {
      c.db.prepare('DELETE FROM welcome_styles WHERE guild=?').run(i.guildId);
      return i.reply({content:'Welcome cards disabled.',flags:MessageFlags.Ephemeral});
    }
    if (!c.config.channel.welcome) fail('Configure channel.welcome first.');
    const bg=i.options.getString('background')||defaults.background,accent=i.options.getString('accent')||defaults.accent;
    if (!hex.test(bg)||!hex.test(accent)) fail('Use six-digit hex colors.');
    c.db.prepare('INSERT INTO welcome_styles VALUES(?,?,?) ON CONFLICT(guild) DO UPDATE SET background=excluded.background,accent=excluded.accent').run(i.guildId,bg,accent);
    return i.reply({content:'Welcome card enabled.',files:[welcomeCard(c.db,i.member)],flags:MessageFlags.Ephemeral});
  }
  if (action === 'settings') {
    let prefix = i.options.getString('prefix');
    const color = i.options.getString('color'),
      activity = i.options.getString('activity')?.trim() ?? null;
    if (prefix === null && color === null && activity === null)
      fail('Choose a prefix, color or activity to update.');
    if (prefix === 'off') prefix = '';
    if (
      prefix &&
      (/\s|[<@>\/]/.test(prefix) || !c.client.options.intents.has(GatewayIntentBits.MessageContent))
    )
      fail('Use a prefix without spaces or mentions and enable Message Content.');
    if (color !== null && !hex.test(color)) fail('Use a six-digit hex color such as #5865F2.');
    c.db
      .prepare(
        `INSERT INTO guild_appearance VALUES(?,?,?,?) ON CONFLICT(guild) DO UPDATE SET
      color=coalesce(excluded.color,color),prefix=coalesce(excluded.prefix,prefix),activity=coalesce(excluded.activity,activity)`,
      )
      .run(i.guildId, color, prefix, activity);
    applyAppearance(c.client, c.config, { prefix, color, activity });
    return i.reply({ content: 'Settings saved.', flags: MessageFlags.Ephemeral });
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (action === 'nickname') {
    await i.guild.members.me.setNickname(i.options.getString('name', true));
    return i.editReply('Nickname updated.');
  }
  if (i.user.id !== c.config.client.owner) fail('Only the configured bot owner can edit account images.');
  const file = i.options.getAttachment('image', true);
  const url = new URL(file.url);
  if (
    url.protocol !== 'https:' ||
    !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.host) ||
    !url.pathname.startsWith('/attachments/') ||
    file.size > 5 * 1024 * 1024 ||
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.contentType)
  )
    fail('Choose a Discord image attachment under 5 MiB.');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) fail('The image attachment is unavailable.');
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > 5 * 1024 * 1024) fail('The image exceeds 5 MiB.');
    chunks.push(bytes);
  }
  const image = Buffer.concat(chunks);
  if (i.options.getString('kind', true) === 'avatar') await c.client.user.setAvatar(image);
  else await c.client.user.setBanner(image);
  await i.editReply('Profile image updated.');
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
