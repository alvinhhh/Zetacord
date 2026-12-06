const {
  EmbedBuilder,
  PermissionsBitField,
  ActionRowBuilder,
  StringSelectMenuBuilder,
} = require('discord.js');

const ticketActions = new Set(['add', 'close', 'remove', 'rename', 'stafflock']);
const format = (words) => words.map((w) => `\`${w}\``).join(', ');
const fields = (options) => options.map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`)).join(' ');

function groupsFor(commands) {
  const groups = new Map();
  for (const [name, command] of commands) {
    const group = groups.get(command.section) || [];
    group.push(name);
    groups.set(command.section, group);
  }
  return groups;
}

function help(guild, context, query = '', aliases = {}, sectionOnly = false) {
  const { config, commands } = context;
  const prefix = config.client.prefix;
  const embed = new EmbedBuilder().setColor(config.client.color);
  let key = query.trim();
  if (prefix && key.startsWith(prefix)) key = key.slice(prefix.length);
  key = key.replace(/^\//, '').trim().toLowerCase();
  const groups = groupsFor(commands);
  const group = [...groups.keys()].find((section) => section.toLowerCase() === key);
  if (!key || ['classic', 'all', 'more'].includes(key)) {
    embed.setTitle(`${guild.name} · Command guide`);
    for (const [section, names] of groups) embed.addFields({ name: section, value: format(names.sort()) });
    embed.setFooter({
      text: prefix
        ? `${commands.size} commands · ${prefix}help <command> for usage`
        : `${commands.size} commands · /help command for usage`,
    });
    const menu = new StringSelectMenuBuilder()
      .setCustomId('help:section')
      .setPlaceholder('Choose a category')
      .addOptions([...groups.keys()].map((section) => ({ label: section, value: section })));
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)] };
  }
  if (group && (sectionOnly || !commands.has(key))) {
    embed.setTitle(group);
    for (const name of groups.get(group).sort())
      embed.addFields({ name: '/' + name, value: commands.get(name).data.description });
    return { embeds: [embed] };
  }
  if (key === 'cl')
    return { content: 'Choose changelog for announcements or ticket close for support tickets.' };
  const music = require('./music');
  const musicName =
    prefix && music.standalone.has(key)
      ? Object.hasOwn(music.aliases, key)
        ? music.aliases[key]
        : key
      : null;
  const { shortcuts: games } = require('./game-shortcuts');
  const gameName = prefix && Object.hasOwn(games, key) ? games[key].slice(0, 2).join(' ') : null;
  const resolved =
    gameName || (Object.hasOwn(aliases, key) ? aliases[key] : musicName ? 'music ' + musicName : key);
  const [root, ...path] = (ticketActions.has(resolved) ? 'ticket ' + resolved : resolved).split(/\s+/);
  const cmd = commands.get(root);
  if (!cmd) return { content: 'Unknown command. Use /help to browse the command guide.' };
  const data = cmd.data.toJSON();
  let options = data.options || [];
  let description = data.description;
  for (const name of path) {
    const item = options.find((o) => [1, 2].includes(o.type) && o.name === name);
    if (!item) return { content: `Unknown subcommand. Use help ${root}.` };
    options = item.options || [];
    description = item.description;
  }
  const name = [root, ...path].join(' ');
  const old = root === 'ticket' && ticketActions.has(path[0]) ? path[0] : root;
  const section = cmd.section;
  const prefixLookup =
    prefix &&
    ['help', 'avatar', 'botinfo', 'membercount', 'ip', 'rules', 'serverinfo', 'store', 'userinfo'].includes(
      root,
    );
  const subcommands = options.filter((o) => [1, 2].includes(o.type));
  const usage = subcommands.length
    ? '/' + name + ' <subcommand>'
    : ('/' + name + ' ' + fields(options)).trim();
  embed.setTitle(`Command: \`${prefixLookup ? prefix + old : '/' + name}\``).setDescription(description);
  if (guild.iconURL?.()) embed.setThumbnail(guild.iconURL());
  const lines = ['`' + usage + '`'];
  if (prefix && root === 'music' && music.standalone.has(path[0]))
    lines.push('`' + prefix + path[0] + ' ' + fields(options) + '`');
  if (prefixLookup)
    lines.push(
      '`' +
        prefix +
        old +
        ({ help: ' [command]', userinfo: ' [member]', avatar: ' [member]' }[old] || '') +
        '`',
    );
  embed.addFields(
    { name: 'Usage', value: lines.join('\n') },
    { name: 'Category', value: section, inline: true },
  );
  const shortcuts = Object.keys(aliases).filter((a) => aliases[a] === resolved && a !== old);
  shortcuts.push(...Object.keys(games).filter((k) => games[k].slice(0, 2).join(' ') === name));
  if (prefix && shortcuts.length)
    embed.addFields({
      name: 'Prefix aliases',
      value: format(shortcuts.map((a) => prefix + a)),
      inline: true,
    });
  if (subcommands.length)
    embed.addFields({ name: 'Subcommands', value: format(subcommands.map((o) => o.name)) });
  if (root === 'giveaway' && (!path.length || path[0] === 'reroll'))
    embed.addFields({ name: 'Message menu', value: 'Open **Apps → Reroll giveaway** on the giveaway announcement.' });
  if (data.default_member_permissions)
    embed.addFields({
      name: 'Default permissions',
      value:
        new PermissionsBitField(BigInt(data.default_member_permissions)).toArray().join(', ') ||
        'Administrator',
    });
  embed.setFooter({ text: 'Angle brackets mark required arguments. Square brackets mark optional ones.' });
  return { embeds: [embed] };
}

module.exports = { help };
