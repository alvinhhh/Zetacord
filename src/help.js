const {
  EmbedBuilder, PermissionsBitField, ActionRowBuilder, StringSelectMenuBuilder,
} = require('discord.js');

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
const ticketActions = new Set(['add', 'close', 'remove', 'rename', 'stafflock']);
const fields = options => options.map(o => o.required ? `<${o.name}>` : `[${o.name}]`).join(' ');
const commandOption = option => option.type === 1 || option.type === 2;
const code = value => `\`${value}\``;
const format = words => words.map(code).join(', ');
// A long prefix repeated on every shortcut can exceed a Discord field. Lookup still uses the full value.
const visiblePrefix = value => value && value.length <= 32 && !/[`\r\n]/.test(value) ? value : '';

function groupsFor(commands) {
  const groups = new Map();
  for (const [name, command] of commands) {
    const group = groups.get(command.section) || [];
    group.push(name);
    groups.set(command.section, group);
  }
  return groups;
}

// An adjacent transposition counts as one typo. Only compare a command or subcommand at a time.
function distance(a, b) {
  let previous;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        next[j] = Math.min(next[j], previous[j - 2] + 1);
    }
    previous = row;
    row = next;
  }
  return row[b.length];
}

function suggestion(input, choices) {
  if (input.length < 2 || input.length > 35) return '';
  let best = Math.min(3, Math.max(1, Math.floor(input.length / 3)));
  const matches = new Set();
  for (const [name, target] of choices) {
    if (Math.abs(name.length - input.length) > best) continue;
    const score = distance(input, name);
    if (score > best || (input.length === 2 && name !== input[1] + input[0])) continue;
    if (score < best) matches.clear();
    best = score;
    matches.add(target);
  }
  return matches.size ? ` Did you mean ${[...matches].slice(0, 3).map(code).join(' or ')}?` : '';
}

function select(id, placeholder, options) {
  const menu = new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).addOptions(options);
  return new ActionRowBuilder().addComponents(menu);
}

// A guide page has no viewer-specific data. Keep only known pages from
// the static catalog and give each reply independent Discord builders.
const guides = new WeakMap();
function help(guild, context, query = '', classic = aliases, sectionOnly = false) {
  if (classic !== aliases || query.length > 100 || context.commands !== require('./catalog').commands)
    return buildPage(guild, context, query, classic, sectionOnly);
  const { prefix, color } = context.config.client;
  const signature = JSON.stringify([guild.id, guild.name, guild.iconURL?.(), prefix, color]);
  let guide = guides.get(context.commands);
  if (guide?.signature !== signature)
    guides.set(context.commands, guide = { signature, pages: new Map() });
  const key = (sectionOnly ? 'section:' : 'command:') + query;
  const cached = guide.pages.get(key);
  if (cached) {
    const page = JSON.parse(cached);
    page.embeds = page.embeds.map(data => new EmbedBuilder(data));
    page.components = page.components.map(data => new ActionRowBuilder(data));
    return page;
  }
  const page = buildPage(guild, context, query, classic, sectionOnly);
  if (page.embeds) {
    if (guide.pages.size >= 48) guide.pages.delete(guide.pages.keys().next().value);
    guide.pages.set(key, JSON.stringify(page));
  }
  return page;
}

function buildPage(guild, context, query, classic, sectionOnly) {
  const { config, commands } = context;
  const { prefix: configured, color } = config.client;
  const prefix = visiblePrefix(configured);
  const embed = new EmbedBuilder().setColor(color);
  const music = require('./music');
  const { shortcuts: games } = require('./game-shortcuts');
  const shortcuts = new Map(Object.entries(classic));
  if (configured) {
    for (const action of music.standalone)
      shortcuts.set(action, `music ${Object.hasOwn(music.aliases, action) ? music.aliases[action] : action}`);
    for (const [shortcut, [root, sub]] of Object.entries(games)) shortcuts.set(shortcut, `${root} ${sub}`);
  }
  const groups = groupsFor(commands);
  const sectionNames = new Set([...groups.keys()].map(section => section.toLowerCase()));
  const helpKeywords = new Set(['classic', 'all', 'more', 'cl']);
  const isKnownToken = (token, full) =>
    commands.has(token) || shortcuts.has(token) || ticketActions.has(token) ||
    sectionNames.has(full) || helpKeywords.has(full);
  let key = query.trim();
  const normalizedRaw = key.toLowerCase().replace(/\s+/g, ' ');
  const first = normalizedRaw.split(' ', 1)[0];
  if (!sectionOnly && configured && key.startsWith(configured) && !isKnownToken(first, normalizedRaw)) {
    const stripped = key.slice(configured.length).trim();
    const strippedNorm = stripped.replace(/^\//, '').toLowerCase().replace(/\s+/g, ' ');
    const strippedFirst = strippedNorm.split(' ', 1)[0];
    if (strippedNorm && isKnownToken(strippedFirst, strippedNorm)) key = stripped;
  }
  key = key.replace(/^\//, '').trim().toLowerCase().replace(/\s+/g, ' ');
  const group = [...groups.keys()].find(section => section.toLowerCase() === key);
  const category = group && (sectionOnly || !commands.has(key)) ? group : null;
  const components = [select('help:section', 'Choose a category', [
    { label: 'All commands', value: 'all' },
    ...[...groups].map(([section, names]) => ({
      label: section, value: section, default: section === category,
      description: `${names.length} command${names.length === 1 ? '' : 's'}`,
    })),
  ])];
  const payload = { embeds: [embed], components, allowedMentions: { parse: [] } };
  const notice = content => ({ content, components, allowedMentions: { parse: [] } });
  const detailMenu = (items, parent = '') => select('help:command', parent ? 'Choose a subcommand' : 'Choose a command',
    items.map(({ name, description }) => ({ label: '/' + parent + name, value: parent + name, description })));

  if (!key || ['classic', 'all', 'more'].includes(key)) {
    embed.setTitle(`${guild.name} · Command guide`);
    for (const [section, names] of groups) embed.addFields({ name: section, value: format(names.sort()) });
    embed.setFooter({ text: `${commands.size} commands · ${prefix ? prefix + 'help <command>' : '/help command'} for usage` });
    return payload;
  }
  if (category) {
    const items = groups.get(category).sort().map(name => commands.get(name).data);
    embed.setTitle(category);
    for (const item of items) {
      const short = prefix && category === 'General'
        ? Object.keys(classic).filter(a => classic[a] === item.name).map(a => prefix + a) : [];
      embed.addFields({ name: '/' + item.name + (short.length ? ' · ' + short.join(', ') : ''), value: item.description });
    }
    components.push(detailMenu(items));
    return payload;
  }
  if (key === 'cl') return notice('Use `/ticket close` in a support ticket or `/changelog` for announcements.');

  const resolved = shortcuts.get(key) || (ticketActions.has(key) ? `ticket ${key}` : key);
  const [root, ...path] = resolved.split(' ');
  if (configured && root === 'music' && Object.hasOwn(music.aliases, path[0])) path[0] = music.aliases[path[0]];
  const cmd = commands.get(root);
  if (!cmd) {
    const choices = new Map([...commands.keys()].map(name => [name, '/' + name]));
    for (const [alias, target] of shortcuts) {
      if (commands.has(target.split(' ')[0])) choices.set(alias, '/' + target);
    }
    return notice(`Unknown command.${suggestion(root, choices)} Choose a category below.`);
  }
  const data = cmd.data.toJSON();
  let options = data.options || [];
  let description = data.description;
  let name = root;
  for (const part of path) {
    const subs = options.filter(commandOption);
    const item = subs.find(o => o.name === part);
    if (!item) {
      const choices = subs.map(o => [o.name, `/${name} ${o.name}`]);
      if (subs.length) components.push(detailMenu(subs, name + ' '));
      return notice(`Unknown subcommand.${suggestion(part, choices)} See ${code(`/help ${name}`)} for usage.`);
    }
    options = item.options || [];
    description = item.description;
    name += ' ' + item.name;
  }
  const subs = options.filter(commandOption);
  const usage = subs.length ? `/${name} <subcommand>` : `/${name} ${fields(options)}`.trim();
  const direct = prefix && cmd.section === 'General';
  embed.setTitle(`Command: ${code(direct ? prefix + name : '/' + name)}`).setDescription(description);
  const icon = guild.iconURL?.();
  if (icon) embed.setThumbnail(icon);
  const lines = [code(usage)];
  if (direct) lines.push(code(`${prefix}${name} ${fields(options)}`.trim()));
  if (prefix && root === 'music' && path.length === 1 && !subs.length) {
    // The text player treats the entire query as one argument, without a separate source option.
    const args = fields(options.filter(o => o.name !== 'source'));
    const action = path[0];
    lines.push(code(`${prefix}music ${action} ${args}`.trim()));
    if (music.standalone.has(action)) lines.push(code(`${prefix}${action} ${args}`.trim()));
  }
  const gamesForCommand = Object.entries(games).filter(([, [r, sub]]) => `${r} ${sub}` === name);
  if (prefix) for (const [alias, [, , option, fixed]] of gamesForCommand) {
    lines.push(code(prefix + alias + (option && !fixed ? ` [${option}]` : '')) + (fixed ? ` · ${fixed} ${option}` : ''));
  }
  embed.addFields({ name: 'Usage', value: lines.join('\n') }, { name: 'Category', value: cmd.section, inline: true });
  if (prefix) {
    const matches = [...shortcuts].filter(([alias, target]) => target === name && (root !== 'music' || alias !== path[0]))
      .map(([alias]) => prefix + alias);
    if (matches.length) {
      const redirect = !direct && root !== 'music' && !gamesForCommand.length;
      const hint = redirect ? '\nThese point to the slash command.' :
        name === 'music loop' ? '\nRepeats the queue.' : name === 'music seek' ? '\nRestarts the current track.' : '';
      embed.addFields({ name: 'Prefix aliases', value: format(matches) + hint, inline: true });
    }
    if (!path.length) {
      const related = [...shortcuts].filter(([, target]) => target.startsWith(root + ' ')).map(([alias]) => prefix + alias);
      if (related.length) embed.addFields({ name: root === 'ticket' ? 'Slash command shortcuts' : 'Prefix shortcuts', value: format(related) });
    }
  }
  if (subs.length) {
    embed.addFields({ name: 'Subcommands', value: format(subs.map(o => o.name)) });
    components.push(detailMenu(subs, name + ' '));
  }
  if (root === 'giveaway' && (!path.length || path[0] === 'reroll'))
    embed.addFields({ name: 'Message menu', value: 'Open **Apps → Reroll giveaway** on the giveaway announcement.' });
  if (data.default_member_permissions)
    embed.addFields({
      name: 'Default permissions',
      value: new PermissionsBitField(BigInt(data.default_member_permissions)).toArray()
        .map(value => value.replace(/([a-z])([A-Z])/g, '$1 $2').replace('Manage Guild', 'Manage Server')).join(', ') || 'Administrator',
    });
  if (subs.length || options.length) embed.setFooter({ text: '<required> · [optional]' });
  return payload;
}

module.exports = { help, aliases, visiblePrefix };
