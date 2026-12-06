const { EmbedBuilder, MessageFlags, SlashCommandBuilder } = require('discord.js');
const { help } = require('./help');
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
const aliases = {
  '?': 'help', av: 'avatar', ui: 'userinfo', si: 'serverinfo', mc: 'membercount',
  info: 'botinfo', bi: 'botinfo', server: 'ip', shop: 'store', rule: 'rules',
  bugreport: 'bug', suggestion: 'suggest', eval: 'admin', desc: 'description',
  dm: 'directmessage', em: 'embed', gra: 'grant', img: 'image', msg: 'message',
  ne: 'notificationembed', poll: 'polls', react: 'reaction', rev: 'revoke', up: 'update',
  ch: 'clearhistory', hist: 'history', l: 'lock', clear: 'purge', sb: 'softban', ul: 'unlock',
  move: 'movement', re: 'regionembed', te: 'ticketembed',
  goaway: 'kick', slap: 'warn', stfu: 'mute', unstfu: 'unmute', fuckoff: 'ban', unfuckoff: 'unban',
  add: 'ticket add', close: 'ticket close', remove: 'ticket remove', rem: 'ticket remove',
  rename: 'ticket rename', ren: 'ticket rename', stafflock: 'ticket stafflock', sl: 'ticket stafflock',
};
const field = (name, value) => ({ name, value: String(value), inline: true });
const date = timestamp => timestamp ? `<t:${Math.floor(timestamp / 1000)}:D>` : 'Unknown';

function info(name, guild, member, { config, client, commands }) {
  const embed = new EmbedBuilder().setColor(config.client.color);
  switch (name) {
    case 'avatar': {
      const url = member.displayAvatarURL({ size: 1024 });
      embed.setTitle(`${member.displayName}’s avatar`).setImage(url).setURL(url);
      break;
    }
    case 'userinfo': {
      const roles = member.roles.cache.sorted((a, b) => b.position - a.position)
        .filter(role => role.id !== guild.id).map(role => role.toString());
      embed.setTitle(member.user.tag).setThumbnail(member.displayAvatarURL()).addFields(
        field('Display name', member.displayName), field('User ID', member.id),
        field('Account created', date(member.user.createdTimestamp)), field('Joined', date(member.joinedTimestamp)),
        { name: 'Roles', value: roles.join(' ').slice(0, 1024) || 'None' },
      );
      break;
    }
    case 'serverinfo':
      embed.setTitle(guild.name).setThumbnail(guild.iconURL()).addFields(
        field('Owner', `<@${guild.ownerId}>`), field('Members', guild.memberCount),
        field('Channels', guild.channels.cache.size), field('Roles', guild.roles.cache.size - 1),
        field('Boost level', guild.premiumTier), field('Created', date(guild.createdTimestamp)),
        field('Preferred locale', guild.preferredLocale),
      );
      break;
    case 'botinfo':
      embed.setTitle('Zetacord').setURL('https://github.com/alvinhhh/Zetacord')
        .setDescription('A community bot forked from Multicord by uypn.')
        .addFields(field('Version', version), field('Servers', client.guilds.cache.size),
          field('Cached users', client.users.cache.size), field('Cached channels', client.channels.cache.size));
      break;
    case 'membercount':
      return { content: `${guild.memberCount} member${guild.memberCount === 1 ? '' : 's'}` };
    default: {
      const label = { ip: 'Server address', store: 'Store', rules: 'Rules' }[name];
      let value = config.server[name]?.trim();
      if (!value) return { content: `${label} has not been configured.` };
      if (name !== 'ip' && !/^https?:\/\//i.test(value)) value = 'https://' + value;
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
      const selected = i.options.getUser('member');
      const member = selected ? i.options.getMember('member') : i.member;
      const reply = member ? info(name, i.guild, member, context) : { content: 'Choose a member of this server.' };
      await i.reply({ ...reply, flags: MessageFlags.Ephemeral });
    },
  };
});

async function handleMessage(message, context) {
  const { client, config } = context;
  if (!message.content || message.author.bot || !message.member) return;
  const content = message.content.trim();
  if (content === `<@${client.user.id}>` || content === `<@!${client.user.id}>`) {
    await message.channel.send(config.client.prefix ? `My prefix is \`${config.client.prefix}\`. Use \`${config.client.prefix}help\` for commands.` : 'Use /help for commands.');
    return;
  }
  const prefix = config.client.prefix;
  if (!prefix || !content.startsWith(prefix)) return;
  const [input, ...args] = content.slice(prefix.length).trim().split(/\s+/);
  const key = input.toLowerCase();
  let name = Object.hasOwn(aliases, key) ? aliases[key] : key;
  if (key === 'cl') {
    name = config.category.tickets && message.channel.parentId === config.category.tickets ? 'ticket close' : 'changelog';
  }
  if (name === 'help') return message.channel.send(help(message.guild, context, args.join(' '), aliases));
  if (!Object.hasOwn(descriptions, name)) {
    if (context.commands.has(name.split(' ')[0])) await message.channel.send(`Use /${name} in the command picker.`);
    return;
  }
  let target = message.member;
  if (args.length && ['avatar', 'userinfo'].includes(name)) {
    const raw = args.join(' ');
    const id = raw.match(/^(?:<@!?(\d+)>|(\d+))$/);
    target = id ? await message.guild.members.fetch(id[1] || id[2]).catch(() => null)
      : message.guild.members.cache.find(m => m.user.username.toLowerCase().includes(raw.toLowerCase()));
    if (!target) {
      await message.channel.send(`Member not found. Choose a member with /${name}.`);
      return;
    }
  }
  await message.channel.send(info(name, message.guild, target, context));
}
async function component(i,c) {
  if (i.customId !== 'help:section' || !i.isStringSelectMenu()) return false;
  await i.reply({...help(i.guild,c,i.values[0],aliases,true),flags:MessageFlags.Ephemeral});
  return true;
}
module.exports = { commands, handleMessage, aliases, component };
