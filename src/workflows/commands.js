'use strict';
const { SlashCommandBuilder, ChannelType, MessageFlags } = require('discord.js');
const { store } = require('./store');
const { parse, workflow, embed, renderEmbed } = require('./schema');
const { validateReferences } = require('./runtime');
const { P, fail, admin, name, target, noMentions, respond } = require('../automation/safety');
const { privateLists } = require('../automation/lists');
const { clean, number } = require('../engagement/display');
const commands = [], locks = new WeakMap();
const named = d => d.addStringOption(o => o.setName('name').setDescription('Configuration name').setRequired(true).setMaxLength(32));
const json = d => d.addStringOption(o => o.setName('json').setDescription('JSON configuration; see docs/workflows.md').setRequired(true).setMaxLength(6000));
const sub = (d, key, description, build) => d.addSubcommand(s => { s.setName(key).setDescription(description); build?.(s); return s; });
function command(key, description, build, execute) {
  const data = new SlashCommandBuilder().setName(key).setDescription(description).setDefaultMemberPermissions(P.ManageGuild).setDMPermission(false);
  build(data);
  commands.push({ data, async execute(i, context) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await admin(i, context);
    await execute(i, context);
  } });
}
function workflowLine(row) {
  const { event, actions, cooldownSeconds } = row.spec;
  const destinations = actions.map(a => a.role ? `${a.type} <@&${a.role}>` : `${a.type} <#${a.channel}>`);
  return `\`${row.name}\` · ${row.enabled ? 'enabled' : 'disabled'} · ${number(cooldownSeconds)}s cooldown\n${event} → ${destinations.join(' · ')}`;
}
function embedLine(row) {
  const { channel, messageId } = row.spec;
  const status = messageId ? `[View message](https://discord.com/channels/${row.guild_id}/${channel}/${messageId})` :
    'No message ID saved. Check the channel before using `/managedembed delete` to clear this record.';
  return `\`${row.name}\` · <#${channel}> · ${status}`;
}
function listing(kind, title, empty, line, hint) {
  return async (i, context) => {
    const rows = store(context.db).list(i.guildId, kind).map(row =>
      line(row) + (row.last_error ? `\nLast error · ${clean(row.last_error)}` : ''));
    return { title, empty, rows, hint };
  };
}
const lists = privateLists('workflow', {
  rule: listing('rule', 'Workflows', 'No workflows configured yet. Use `/workflow set` with a name and JSON containing an `event` and 1–3 `actions`.',
    workflowLine, 'Download a configuration with `/workflow show`.'),
  embed: listing('embed', 'Managed embeds', 'No saved embeds. Use `/managedembed create` with a channel, a name and JSON such as `{"title":"Rules"}`.',
    embedLine, 'Use `/managedembed edit` to replace a message.'),
}, (i, context) => admin(i, context));
command('workflow', 'Manage event workflows', d => {
  sub(d, 'set', 'Create or replace a workflow', x => { named(x); json(x); });
  sub(d, 'show', 'Show a workflow configuration', named);
  sub(d, 'list', 'List workflows and failures');
  sub(d, 'enable', 'Enable or disable a workflow', x => { named(x); x.addBooleanOption(o => o.setName('enabled').setDescription('Enabled').setRequired(true)); });
  sub(d, 'remove', 'Remove a workflow', named);
}, async (i, context) => {
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'rule');
  const key = name(i.options.getString('name')), row = db.get(i.guildId, 'rule', key);
  if (!row && action !== 'set') fail('Workflow not found. Check the name with `/workflow list`.');
  if (action === 'show') return i.editReply({ content: workflowLine(row), files: [{ attachment: Buffer.from(JSON.stringify(row.spec, null, 2)), name: 'workflow.json' }], allowedMentions: noMentions });
  if (action === 'remove') {
    await admin(i, context);
    if (!db.remove(row)) fail('The workflow changed. Check `/workflow list` before removing it.');
    return respond(i, `Removed workflow \`${key}\`.`);
  }
  const spec = action === 'set' ? parse(i.options.getString('json'), workflow) : row?.spec;
  if (!spec) fail('Workflow not found.');
  const actor = await admin(i, context);
  const enabled = action === 'set' ? true : i.options.getBoolean('enabled');
  if (enabled) await validateReferences(i.guild, actor, spec);
  await admin(i, context);
  const saved = db.put(i.guildId, 'rule', key, i.user.id, spec, enabled);
  return respond(i, `Saved ${workflowLine(saved)}`);
});
async function ownedMessage(channel, row, context) {
  if (!row.spec.messageId) fail('No message was recorded. Delete this configuration before recreating it.');
  const message = await channel.messages.fetch({ message: row.spec.messageId, force: true });
  if (!message || message.author?.id !== context.client.user.id || message.webhookId || message.channelId !== channel.id) fail('The recorded message is not owned by this bot in this channel.');
  return message;
}
command('managedembed', 'Manage saved channel embeds', d => {
  sub(d, 'create', 'Create an embed and save its message', x => { named(x); x.addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)); json(x); });
  sub(d, 'edit', 'Replace the saved embed and update its message', x => { named(x); json(x); });
  sub(d, 'refresh', 'Render and update the recorded message', named);
  sub(d, 'delete', 'Delete the recorded message and configuration', named);
  sub(d, 'list', 'List saved embeds and failures');
}, async (i, context) => {
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'embed');
  const key = name(i.options.getString('name')), scope = `${i.guildId}:${key}`;
  let busy = locks.get(context.db); if (!busy) locks.set(context.db, busy = new Set());
  if (busy.has(scope)) fail('This embed is being updated. Try again after it finishes.');
  busy.add(scope);
  let row = db.get(i.guildId, 'embed', key);
  try {
    if (action === 'create' && row) fail(row.spec.messageId ? 'This name already exists. Use `/managedembed edit` or `/managedembed refresh`.' :
      'This name already exists without a saved message ID. Check the channel before clearing the record with `/managedembed delete`.');
    if (action !== 'create' && !row) fail('Embed not found. Check the name with `/managedembed list`.');
    const spec = ['create', 'edit'].includes(action) ? parse(i.options.getString('json'), embed) : row.spec.embed;
    const channelId = action === 'create' ? i.options.getChannel('channel', true).id : row.spec.channel;
    let actor = await admin(i, context);
    const check = () => target(i.guild, channelId, actor, [P.SendMessages, P.EmbedLinks], [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory]);
    let channel = await check(), message;
    if (action !== 'create' && row.spec.messageId) {
      try { message = await ownedMessage(channel, row, context); }
      catch (error) { if (action !== 'delete' || error.code !== 10008) throw error; }
    } else if (action !== 'create' && action !== 'delete') fail('No message was recorded. Delete this configuration before recreating it.');
    actor = await admin(i, context); channel = await check();
    if (row && !db.current(row)) fail('The configuration changed. Try again.');
    if (action === 'delete') {
      if (message) await message.delete();
      db.remove(row); return respond(i, message ? `Deleted \`${key}\` and its message in <#${channel.id}>.` :
        `Removed the \`${key}\` configuration. No channel message was deleted.`);
    }
    const payload = { content: null, embeds: [renderEmbed(spec, { event: 'embed-refresh', guild: i.guild, channel })], allowedMentions: noMentions };
    if (action === 'create') {
      // Persist intent before sending; an interrupted create is never automatically retried.
      row = db.put(i.guildId, 'embed', key, i.user.id, { channel: channel.id, embed: spec, messageId: null });
      message = await channel.send(payload);
    } else await message.edit(payload);
    const saved = db.put(i.guildId, 'embed', key, i.user.id, { channel: channel.id, embed: spec, messageId: message.id });
    return respond(i, `${action === 'create' ? 'Posted' : 'Updated'} ${embedLine(saved)}`);
  } catch (error) { if (row) db.error(row, error); throw error; }
  finally { busy.delete(scope); }
});
module.exports = { commands, component: lists.component };
