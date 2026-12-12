'use strict';
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits: P } = require('discord.js');
const { admin, home, fresh, operator, name, fail, noMentions } = require('./automation/safety');
const { parse } = require('./macros/schema');
const { init, atomic, get, list, put, remove, cleanup } = require('./macros/store');
const { execute } = require('./macros/engine');
const { privateLists } = require('./automation/lists');
const { number, relative } = require('./engagement/display');
const named = d => d.addStringOption(o => o.setName('name').setDescription('Macro name').setRequired(true).setMaxLength(32));
const sub = (d, key, description, build) => d.addSubcommand(s => { s.setName(key).setDescription(description); build?.(s); return s; });
const data = new SlashCommandBuilder().setName('macro').setDescription('Run and manage declarative text macros').setDMPermission(false);
sub(data, 'run', 'Run a named macro privately', d => { named(d); d.addStringOption(o => o.setName('arguments').setDescription('Up to 20 whitespace-separated arguments').setMaxLength(500)); });
sub(data, 'list', 'List macros available to you');
sub(data, 'set', 'Create or replace a macro (Manage Server)', d => { named(d); d.addStringOption(o => o.setName('json').setDescription('Declarative macro JSON; see docs/macros.md').setRequired(true).setMaxLength(6000)); });
sub(data, 'show', 'Download macro configuration (Manage Server)', named);
sub(data, 'remove', 'Remove a macro and its variables (Manage Server)', named);
const allowed = (row, member) => !row.spec.roles.length || row.spec.roles.some(role => member.roles.cache.has(role));
async function caller(i) {
  const member = await fresh(i.guild, i.user.id);
  const channel = await i.guild.channels.fetch(i.channelId, { force: true });
  if (member.user.bot || !channel || channel.guildId !== i.guildId || !channel.permissionsFor(member)?.has([P.ViewChannel, channel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages])) fail('Use macros in a channel where you can view and send messages.');
  return member;
}
const lists = privateLists('macro', {
  async available(i, context) {
    const member = await caller(i), db = context.db;
    const visible = list(db, i.guildId).filter(row => allowed(row, member));
    const timers = db.prepare('SELECT macro,next_ms FROM macro_cooldowns WHERE guild=? AND user=? AND next_ms>?').all(i.guildId, i.user.id, Date.now());
    const cooldowns = new Map(timers.map(r => [r.macro, r.next_ms]));
    return { title: 'Available macros', empty: 'No macros available here. Staff can create one with `/macro set`.',
      rows: visible.map(r => `\`${r.name}\` · ${cooldowns.has(r.name) ? `available ${relative(cooldowns.get(r.name))}` : `${number(r.spec.cooldownSeconds)}s cooldown`}`),
      hint: 'Use `/macro run` with a name from this list.' };
  },
});
const commands = [{ data, async execute(i, context) {
  if (!home(i.guild, context)) fail('Use macros in the configured server.');
  init(context.db);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const db = context.db, action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'available');
  const member = await caller(i);
  const key = name(i.options.getString('name'));
  if (action === 'run') {
    const row = get(db, i.guildId, key);
    if (!row || !allowed(row, member)) fail('Macro unavailable. Check `/macro list` for names you can use here.');
    try { const author = await operator(i.guild, row.actor); if (author.user.bot) fail('The macro author is unavailable.'); }
    catch (error) { if (error.code === 10007) fail('The macro author is no longer in this server.'); throw error; }
    const invoker = await fresh(i.guild, i.user.id);
    const currentChannel = await i.guild.channels.fetch(i.channelId, { force: true });
    if (invoker.user.bot || !allowed(row, invoker) || !currentChannel || currentChannel.guildId !== i.guildId || !currentChannel.permissionsFor(invoker)?.has([P.ViewChannel, currentChannel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages])) fail('Macro unavailable.');
    const content = execute(db, row, { id: i.id, createdTimestamp: i.createdTimestamp, guild: i.guild, user: invoker.user, arguments: i.options.getString('arguments') ?? '' });
    return i.editReply({ content, allowedMentions: noMentions });
  }
  await admin(i, context);
  const row = get(db, i.guildId, key);
  if (action === 'show') {
    if (!row) fail('Macro not found. Check the name with `/macro list`.');
    return i.editReply({ content: `\`${key}\` · ${number(row.spec.cooldownSeconds)}s cooldown · ${row.spec.roles.length ? row.spec.roles.map(id => `<@&${id}>`).join(', ') : 'all members'}`, files: [{ attachment: Buffer.from(JSON.stringify(row.spec, null, 2)), name: 'macro.json' }], allowedMentions: noMentions });
  }
  if (action === 'remove') {
    await admin(i, context); const removed = remove(db, i.guildId, key);
    return i.editReply({ content: removed ? `Removed \`${key}\` and its stored variables.` : 'Macro not found. Check `/macro list`.', allowedMentions: noMentions });
  }
  if (action !== 'set') fail('Unknown macro action.');
  const spec = parse(i.options.getString('json'));
  for (const role of spec.roles) if (!await i.guild.roles.fetch(role)) fail(`Role \`${role}\` no longer exists. Update \`roles\` in the macro JSON.`);
  const actor = await admin(i, context); if (actor.user.bot) fail('Bots cannot author macros.');
  atomic(db, () => put(db, i.guildId, key, i.user.id, spec));
  return i.editReply({ content: `Saved \`${key}\` · ${number(spec.cooldownSeconds)}s cooldown\nRun with \`/macro run name:${key}\`.`, allowedMentions: noMentions });
} }];
function tick(client, context, now = Date.now()) { cleanup(context.db, now); }
module.exports = { commands, init, tick, component: lists.component };
