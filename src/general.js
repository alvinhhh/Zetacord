const { ChannelType, EmbedBuilder, MessageFlags, escapeMarkdown, SlashCommandBuilder } = require('discord.js');
const { help, aliases, visiblePrefix } = require('./help');
const { version } = require('../package.json');

const descriptions = {
  help: 'List Zetacord commands',
  avatar: 'Show a member’s avatar',
  userinfo: 'Show a member’s profile and roles',
  serverinfo: 'Show server information',
  membercount: 'Count server members',
  botinfo: 'Show Zetacord information',
  ip: 'Show the game server address',
  rules: 'Show the server rules link',
  store: 'Show the server store link',
};
const field = (name, value) => ({ name, value: String(value), inline: true });
const count = n => Number.isFinite(n) ? n.toLocaleString('en-US') : 'Unknown';
const date = timestamp => {
  if (!Number.isFinite(timestamp)) return 'Unknown';
  const seconds = Math.floor(timestamp / 1000);
  return `<t:${seconds}:D> · <t:${seconds}:R>`;
};
const noMentions = { parse: [] };
const safeText = value => escapeMarkdown(String(value ?? ''), {
  maskedLink: true, heading: true, bulletedList: true, numberedList: true,
}).replace(/\]\(/g, ']\\(').replace(/(^|\n)(>|-#)(?=\s|$)/g, '$1\\$2');

function roleSummary(member, guild) {
  const roles = [...member.roles.cache.values()].filter(role => role.id !== guild.id)
    .sort((a, b) => b.position - a.position);
  let value = '';
  for (const [index, role] of roles.entries()) {
    const next = value + (value ? ' ' : '') + `<@&${role.id}>`;
    const remaining = roles.length - index - 1;
    const suffix = remaining ? ` · +${remaining} more` : '';
    if (next.length + suffix.length > 1024) {
      value += ` · +${remaining + 1} more`;
      break;
    }
    value = next;
  }
  return { name: `Roles (${roles.length})`, value: value || 'None' };
}

function uptime(client) {
  const ms = client.uptime ?? (client.readyTimestamp ? Date.now() - client.readyTimestamp : null);
  if (!Number.isFinite(ms) || ms < 0) return 'Unavailable';
  const seconds = Math.floor(ms / 1000);
  const units = [[Math.floor(seconds / 86400), 'd'], [Math.floor(seconds / 3600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'm'], [seconds % 60, 's']];
  return units.filter(([value]) => value).map(([value, unit]) => value + unit).join(' ') || '0s';
}

function avatar(embed, member) {
  const url = member.displayAvatarURL({ size: 1024 });
  embed.setTitle(`${safeText(member.displayName)}’s avatar`).setImage(url).setURL(url);
  if (url.includes('/embed/avatars/')) {
    embed.setDescription(`[Open default avatar](${url})`);
    return;
  }
  const animated = (member.avatar || member.user.avatar)?.startsWith('a_');
  const formats = ['png', 'webp', 'jpg'];
  if (animated) formats.push('gif');
  const links = formats.map(extension => {
    const href = member.displayAvatarURL({ extension, forceStatic: extension !== 'gif', size: 1024 });
    return `[${extension.toUpperCase()}](${href})`;
  });
  const sizes = [256, 512, 1024, 2048, 4096].map(size => `[${size}](${member.displayAvatarURL({ size })})`);
  embed.addFields({ name: 'Format · 1024 px', value: links.join(' · ') }, { name: 'Size (px)', value: sizes.join(' · ') });
}

function info(name, guild, member, { config, client, commands }) {
  const embed = new EmbedBuilder().setColor(config.client.color);
  switch (name) {
    case 'avatar':
      avatar(embed, member);
      break;
    case 'userinfo': {
      const status = { online: 'Online', dnd: 'Do not disturb', idle: 'Idle', offline: 'Offline' }[member.presence?.status];
      const badges = [member.user.bot ? 'Bot' : member.id === guild.ownerId ? 'Server owner' : 'Member',
        status, member.pending && 'Screening pending', member.premiumSinceTimestamp && 'Server booster'];
      embed.setTitle(safeText(member.user.tag || member.user.username)).setThumbnail(member.displayAvatarURL()).addFields(
        field('Display name', safeText(member.displayName)), field('User ID', `\`${member.id}\``),
        field('Status', badges.filter(Boolean).join(' · ')),
        field('Account created', date(member.user.createdTimestamp)), field('Joined', date(member.joinedTimestamp)),
        roleSummary(member, guild),
      );
      break;
    }
    case 'serverinfo': {
      const channels = [...guild.channels.cache.values()];
      const voice = channels.filter(c => [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type)).length;
      const text = channels.filter(c => [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type)).length;
      const icon = guild.iconURL?.();
      embed.setTitle(guild.name);
      if (icon) embed.setThumbnail(icon);
      embed.addFields(
        field('Owner', guild.ownerId ? `<@${guild.ownerId}>` : 'Unknown'), field('Members', count(guild.memberCount)),
        field('Roles', count(Math.max(0, guild.roles.cache.size - 1))),
        field('Channels', `${count(channels.length)} total · ${text} text · ${voice} voice`),
        field('Boost level', guild.premiumTier ? `Level ${guild.premiumTier}` : 'No level'),
        field('Preferred locale', guild.preferredLocale || 'Unknown'),
        field('Created', date(guild.createdTimestamp)),
      ).setFooter({ text: `Server ID ${guild.id}` });
      break;
    }
    case 'botinfo':
      embed.setTitle('Zetacord').setURL('https://github.com/alvinhhh/Zetacord')
        .setDescription('A community bot forked from Multicord by uypn.')
        .addFields(field('Version', version), field('Uptime', uptime(client)), field('Slash commands', count(commands.size)),
          field('Servers', count(client.guilds.cache.size)), field('Cached users', count(client.users.cache.size)),
          field('Cached channels', count(client.channels.cache.size)));
      break;
    case 'membercount':
      return { content: `${count(guild.memberCount)} member${guild.memberCount === 1 ? '' : 's'}` };
    default: {
      const label = { ip: 'Server address', store: 'Store', rules: 'Rules' }[name];
      let value = config.server[name]?.trim();
      if (!value) return { content: `${label} unavailable. Ask a server manager to set it up.` };
      if (name !== 'ip' && !/^https?:\/\//i.test(value)) value = 'https://' + value;
      if (value.length > 4096) return { content: `${label} is too long to display. Ask a server manager to check it.` };
      embed.setTitle(label).setDescription(value);
    }
  }
  return { embeds: [embed] };
}

const commands = Object.entries(descriptions).map(([name, description]) => {
  const data = new SlashCommandBuilder().setName(name).setDescription(description);
  if (name === 'help') data.addStringOption(o => o.setName('command').setDescription('Command, subcommand or all').setMaxLength(100));
  if (name === 'userinfo' || name === 'avatar') {
    data.addUserOption(option => option.setName('member').setDescription('Server member'));
  }
  return {
    data,
    async execute(i, context) {
      if (name === 'help') {
        return i.reply({ ...help(i.guild, context, i.options.getString('command') || '', aliases), flags: MessageFlags.Ephemeral });
      }
      const selected = ['avatar', 'userinfo'].includes(name) && i.options.getUser('member');
      const member = selected ? i.options.getMember('member') : i.member;
      const reply = member ? info(name, i.guild, member, context) : { content: 'Choose a member of this server.' };
      await i.reply({ ...reply, allowedMentions: noMentions, flags: MessageFlags.Ephemeral });
    },
  };
});

async function handleMessage(message, context) {
  const { client, config } = context;
  if (!message.content || message.author.bot || !message.member) return;
  const content = message.content.trim();
  const prefix = config.client.prefix;
  const send = body => message.channel.send({ ...(typeof body === 'string' ? { content: body } : body), allowedMentions: noMentions });
  if (content === `<@${client.user.id}>` || content === `<@!${client.user.id}>`) {
    return send(visiblePrefix(prefix)
      ? `My prefix is \`${prefix}\`. Use \`${prefix}help\` or \`/help\` for commands.` : 'Use `/help` for commands.');
  }
  if (!prefix || !content.startsWith(prefix)) return;
  const [input, ...args] = content.slice(prefix.length).trim().split(/\s+/);
  const key = input.toLowerCase();
  let name = Object.hasOwn(aliases, key) ? aliases[key] : key;
  if (key === 'cl') {
    name = config.category?.tickets && message.channel.parentId === config.category.tickets ? 'ticket close' : 'changelog';
  }
  if (name === 'help') return send(help(message.guild, context, args.join(' '), aliases));
  if (!Object.hasOwn(descriptions, name)) {
    if (context.commands.has(name.split(' ')[0])) return send(`Use \`/${name}\` in the command picker.`);
    return;
  }
  let target = message.member;
  if (args.length && ['avatar', 'userinfo'].includes(name)) {
    const raw = args.join(' ').toLowerCase();
    const id = raw.match(/^(?:<@!?(\d+)>|(\d+))$/);
    if (id) target = await message.guild.members.fetch(id[1] || id[2]).catch(() => null);
    else {
      const members = [...message.guild.members.cache.values()];
      const exact = members.find(m => m.user.username.toLowerCase() === raw);
      const matches = exact ? [exact] : members.filter(m =>
        [m.user.username, m.displayName].some(label => label?.toLowerCase().includes(raw)));
      if (matches.length > 1) return send(`Several members match. Mention one or choose a member with \`/${name}\`.`);
      target = matches[0];
    }
    if (!target) return send(`Member not found. Choose a member with \`/${name}\`.`);
  }
  return send(info(name, message.guild, target, context));
}

async function component(i, context) {
  if (!['help:section', 'help:command'].includes(i.customId) || !i.isStringSelectMenu()) return false;
  const page = help(i.guild, context, i.values[0], aliases, i.customId === 'help:section');
  // Leave a shared prefix guide in place. Each reader gets their own private navigation.
  if (i.message?.flags?.has(MessageFlags.Ephemeral)) await i.update({ content: null, embeds: [], ...page });
  else await i.reply({ ...page, flags: MessageFlags.Ephemeral });
  return true;
}
module.exports = { commands, handleMessage, aliases, component };
