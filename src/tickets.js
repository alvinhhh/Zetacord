'use strict';

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType,
  MessageFlags, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, botMember, channel, member } = require('./administration/common');

const types = {
  general: { label: 'General Support', prefix: 'ticket', emoji: '📋', format: 'Minecraft Username:\nQuestion:' },
  purchase: { label: 'Purchase Support', prefix: 'purchase', emoji: '💰', format: 'Minecraft Username:\nTransaction ID:\nIssue:' },
  appeal: { label: 'Ban Appeal', prefix: 'appeal', emoji: '🔨', format: 'Minecraft Username:\nPunisher:\nBan Reason:\nAppeal:' },
  report: { label: 'Player Report', prefix: 'report', emoji: '🕵️', format: 'Minecraft Username:\nTheir Minecraft Username:\nReason:\nEvidence:' },
};
const noMentions = { parse: [] };
const locks = new Set();
async function locked(key, execute) {
  if (locks.has(key)) fail('This ticket is already being updated. Try again.');
  locks.add(key);
  try { return await execute(); } finally { locks.delete(key); }
}

function trackedTicket(c, guildId, channelId) {
  if (!c.db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ticket_panel_channels'").get()) return null;
  return c.db.prepare('SELECT * FROM ticket_panel_channels WHERE guild_id=? AND channel_id=?').get(guildId, channelId);
}

function ticketChannel(i, c) {
  const guild = inGuild(i, c);
  const target = i.channel;
  const tracked = target && trackedTicket(c, guild.id, target.id);
  const routed = tracked && tracked.owner_id === target.topic;
  const legacy = c.config.category?.tickets && target?.parentId === c.config.category.tickets;
  if (target?.guildId !== guild.id || target.type !== ChannelType.GuildText ||
      (!legacy && !routed) || !/^\d{17,20}$/.test(target.topic || '')) {
    fail('Use this command in a ticket channel in the configured tickets category.');
  }
  if (!target.permissionsFor(i.member)?.has([P.ViewChannel, P.SendMessages])) fail('You cannot manage this ticket channel.');
  return target;
}

async function botCanManage(target) {
  const bot = await botMember(target.guild);
  if (!target.permissionsFor(bot)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels, P.ManageRoles])) {
    fail('The bot needs View Channel, Send Messages, Read Message History, Manage Channels and Manage Roles in the ticket.');
  }
}

async function createTicket(guild, user, c, kind, routing) {
  if (!routing && !types[kind]) fail('Select a valid ticket type.');
  return locked(`open:${guild.id}:${user.id}`, async () => {
    const owner = await member(guild, user.id);
    const categoryId = routing?.categoryId || c.config.category?.tickets;
    if (!categoryId) fail('The tickets category is not configured.');
    // Fetch the server channels so existing tickets are found after restarts and cache misses.
    const all = await guild.channels.fetch();
    const category = all.get(categoryId);
    if (!category || category.guildId !== guild.id || category.type !== ChannelType.GuildCategory) fail('The configured tickets category was not found.');
    if (routing) {
      const tracked = c.db.prepare('SELECT channel_id FROM ticket_panel_channels WHERE guild_id=? AND owner_id=?').all(guild.id, user.id);
      const trackedIds = new Set(tracked.map(row => row.channel_id));
      const existing = [...all.values()].filter(target => target?.type === ChannelType.GuildText && target.topic === user.id &&
        (trackedIds.has(target.id) || (c.config.category?.tickets && target.parentId === c.config.category.tickets)));
      if (existing.length >= routing.limit) fail(`You have reached the ${routing.limit} open ticket limit. Close an existing ticket before opening another.`);
    } else {
      const existing = all.find(target => target?.parentId === categoryId && target.topic === user.id);
      if (existing) return `You already have an open ticket: <#${existing.id}>.`;
    }
    const supportId = routing?.supportId || c.config.role?.support;
    const support = supportId && await guild.roles.fetch(supportId);
    if (!support || support.id === guild.id) fail('Configure a support role other than @everyone.');
    const bot = await botMember(guild);
    if (support.id === bot.id || !category.permissionsFor(bot)?.has([P.ManageChannels, P.ManageRoles])) {
      fail('The bot needs Manage Channels and Manage Roles in the tickets category.');
    }
    if (routing) routing.validate();
    const type = routing ? { prefix: routing.id, label: routing.label } : types[kind];
    const suffix = (owner.displayName || user.username || user.id).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 65) || user.id;
    const target = await guild.channels.create({
      name: `${type.prefix}-${suffix}`, type: ChannelType.GuildText, parent: categoryId, topic: user.id,
      reason: `${type.label} requested by ${user.tag || user.id}`,
      permissionOverwrites: [
        { id: guild.id, deny: [P.ViewChannel] },
        { id: owner.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks] },
        { id: support.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory] },
        { id: bot.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.EmbedLinks, P.AttachFiles, P.ManageChannels, P.ManageRoles] },
      ],
    });
    if (routing) {
      try {
        c.db.prepare('INSERT INTO ticket_panel_channels(guild_id,channel_id,panel_id,owner_id,support_role_id) VALUES (?,?,?,?,?)')
          .run(guild.id, target.id, routing.id, user.id, support.id);
      } catch (error) {
        // No answers are posted if persistence fails; remove the empty channel when possible.
        await target.delete('Ticket routing could not be saved.').catch(() => {});
        throw error;
      }
    }
    // If the initial post fails, retain the private ticket; the next open points to it.
    const introduction = embed(c).setTitle(type.label).setTimestamp();
    if (routing?.answers.length) introduction.addFields(routing.answers.map(answer => ({ name: answer.label, value: answer.value })));
    if (!routing) introduction.setDescription('Describe the issue below.').addFields({ name: 'Format', value: type.format });
    await target.send({ content: `<@${owner.id}> <@&${support.id}>`, allowedMentions: { users: [owner.id], roles: [support.id] },
      embeds: [introduction],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`zeta:ticket:close:${target.id}`)
        .setLabel('Close ticket').setStyle(ButtonStyle.Danger))] });
    return `Ticket created: <#${target.id}>.`;
  });
}

async function transcript(target) {
  const pages = [];
  let before;
  let count = 0;
  let bytes = 0;
  // Bound the upload to fit a standard Discord attachment. Never delete on truncation.
  while (true) {
    const page = await target.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!page.size) break;
    const ordered = [...page.values()].sort((a, b) => a.id === b.id ? 0 : BigInt(a.id) > BigInt(b.id) ? 1 : -1);
    const lines = ordered.map(message => {
      const attachments = [...(message.attachments?.values() || [])].map(file => `Attachment: ${file.name || 'file'} ${file.url}`).join('\n');
      const embeds = (message.embeds || []).map(value => JSON.stringify(value.toJSON ? value.toJSON() : value)).join('\n');
      return `[${new Date(message.createdTimestamp).toISOString()}] ${message.author?.tag || 'Unknown'} (${message.author?.id || 'unknown'}) [${message.id}]\n${message.content || ''}${attachments ? `\n${attachments}` : ''}${embeds ? `\n${embeds}` : ''}\n`;
    });
    const chunk = lines.join('\n');
    pages.unshift(chunk);
    count += page.size;
    bytes += Buffer.byteLength(chunk);
    if (count > 10000 || bytes > 7_000_000) fail('The transcript exceeds the upload limit. Export this ticket manually before closing it. The ticket was retained.');
    const next = ordered[0].id;
    if (before === next) fail('Transcript pagination did not advance. The ticket was retained.');
    before = next;
    if (page.size < 100) break;
  }
  return Buffer.from(`Ticket: ${target.name} (${target.id})\nOwner: ${target.topic}\nMessages: ${count}\n\n${pages.join('\n')}`);
}

async function closeTicket(i, c, reason) {
  permitted(i, c, P.MoveMembers);
  reason = reason.trim();
  if (!reason || reason.length > 1000) fail('Enter a close reason of 1 to 1000 characters.');
  const target = ticketChannel(i, c);
  await locked(`channel:${target.id}`, async () => {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await botCanManage(target);
    const logs = await channel(i, c, c.config.channel?.ticketlogs, { attachments: true, actorAccess: false });
    if (logs.id === target.id) fail('Ticket logs must be sent to a different channel.');
    const file = new AttachmentBuilder(await transcript(target), { name: `ticket-${target.id}.txt` });
    const record = embed(c).setTitle('Ticket Closure Requested').addFields(
      { name: 'Ticket owner', value: `<@${target.topic}>`, inline: true },
      { name: 'Ticket', value: `${target.name} (${target.id})`, inline: true },
      { name: 'Closed by', value: `<@${i.user.id}>`, inline: true },
      { name: 'Reason', value: reason },
    ).setTimestamp();
    // Await durable Discord delivery before deleting any ticket messages.
    const receipt = await logs.send({ embeds: [record], files: [file], allowedMentions: noMentions });
    try { await target.delete(`Ticket closed by ${i.user.tag}: ${reason}`.slice(0, 512)); }
    catch (error) {
      await receipt.edit({ embeds: [record.setTitle('Ticket Retained · Deletion Failed')], allowedMentions: noMentions }).catch(() => {});
      throw error;
    }
    await receipt.edit({ embeds: [record.setTitle('Ticket Closed')], allowedMentions: noMentions });
    if (trackedTicket(c, i.guild.id, target.id)) c.db.prepare('DELETE FROM ticket_panel_channels WHERE guild_id=? AND channel_id=?').run(i.guild.id, target.id);
    await reply(i, 'Ticket closed. Transcript saved.');
  });
}

const data = new SlashCommandBuilder().setName('ticket').setDescription('Open or manage a support ticket')
  .addSubcommand(sub => sub.setName('open').setDescription('Open a ticket').addStringOption(option => option
    .setName('type').setDescription('Ticket type').setRequired(true).addChoices(...Object.entries(types).map(([value, type]) => ({ name: type.label, value })))))
  .addSubcommand(sub => sub.setName('add').setDescription('Add a member to this ticket')
    .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(option => option.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(1000)))
  .addSubcommand(sub => sub.setName('remove').setDescription('Remove a member from this ticket')
    .addUserOption(option => option.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(option => option.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(1000)))
  .addSubcommand(sub => sub.setName('rename').setDescription('Rename this ticket')
    .addStringOption(option => option.setName('name').setDescription('Channel name').setRequired(true).setMinLength(1).setMaxLength(100)))
  .addSubcommand(sub => sub.setName('stafflock').setDescription('Remove support role access to this ticket')
    .addStringOption(option => option.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(1000)))
  .addSubcommand(sub => sub.setName('close').setDescription('Close this ticket and save a transcript')
    .addStringOption(option => option.setName('reason').setDescription('Close reason').setRequired(true).setMaxLength(1000)));

const commands = [{ data, execute: async (i, c) => {
  const guild = inGuild(i, c);
  const action = i.options.getSubcommand();
  if (action === 'open') {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    return reply(i, await createTicket(guild, i.user, c, i.options.getString('type', true)));
  }
  if (action === 'close') return closeTicket(i, c, i.options.getString('reason', true));
  permitted(i, c, action === 'stafflock' ? P.Administrator : P.MoveMembers);
  const target = ticketChannel(i, c);
  await locked(`channel:${target.id}`, async () => {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await botCanManage(target);
    const reason = i.options.getString('reason') || '';
    let description;
    if (action === 'add' || action === 'remove') {
      const subject = await member(guild, i.options.getUser('user', true).id);
      if (subject.id === c.client.user.id) fail('The bot must retain access to the ticket.');
      await target.permissionOverwrites.edit(subject.id, { ViewChannel: action === 'add', SendMessages: action === 'add', ReadMessageHistory: action === 'add' }, { reason: reason.slice(0, 512) });
      description = `${action === 'add' ? 'Added' : 'Removed'} <@${subject.id}> ${action === 'add' ? 'to' : 'from'} this ticket.`;
    } else if (action === 'rename') {
      const name = i.options.getString('name', true).trim();
      if (!name) fail('Enter a channel name.');
      await target.setName(name, `Ticket renamed by ${i.user.tag}`);
      description = `Ticket renamed to ${name}.`;
    } else if (action === 'stafflock') {
      const supportId = trackedTicket(c, guild.id, target.id)?.support_role_id || c.config.role?.support;
      const support = supportId && await guild.roles.fetch(supportId);
      if (!support || support.id === guild.id) fail('Configure a support role other than @everyone.');
      await target.permissionOverwrites.edit(support.id, { ViewChannel: false, SendMessages: false }, { reason: reason.slice(0, 512) });
      description = 'Support role access removed from this ticket.';
    } else fail('Unknown ticket action.');
    await target.send({ embeds: [embed(c).setDescription(description).addFields({ name: 'Changed by', value: `<@${i.user.id}>` },
      ...(reason ? [{ name: 'Reason', value: reason }] : []))], allowedMentions: noMentions });
    await reply(i, description);
  });
} }, { data: new SlashCommandBuilder().setName('ticketembed').setDescription('Post the ticket panel')
  .setDefaultMemberPermissions(P.Administrator), execute: async (i, c) => {
  permitted(i, c);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const target = await channel(i, c, c.config.channel?.tickets);
  await target.send({ embeds: [embed(c).setTitle('Support Tickets').setDescription('Select a ticket type.')], allowedMentions: noMentions,
    components: [new ActionRowBuilder().addComponents(Object.entries(types).map(([kind, type]) => new ButtonBuilder()
      .setCustomId(`zeta:ticket:open:${kind}`).setLabel(type.label).setEmoji(type.emoji).setStyle(ButtonStyle.Secondary)))] });
  await reply(i, `Ticket panel posted in <#${target.id}>.`);
} }];

async function component(i, c) {
  if (!i.customId?.startsWith('zeta:ticket:')) return false;
  const guild = inGuild(i, c);
  const [, , action, value, extra] = i.customId.split(':');
  if (extra) fail('Invalid ticket control.');
  if (action === 'open') {
    if (!types[value] || i.channelId !== c.config.channel?.tickets || i.message?.author?.id !== c.client.user.id) fail('Use the ticket panel in the configured tickets channel.');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await reply(i, await createTicket(guild, i.user, c, value));
  } else if (action === 'close' || action === 'close-submit') {
    permitted(i, c, P.MoveMembers);
    const target = ticketChannel(i, c);
    if (value !== target.id || (action === 'close' && i.message?.author?.id !== c.client.user.id)) fail('Use this ticket’s Close ticket button.');
    if (action === 'close') {
      const modal = new ModalBuilder().setCustomId(`zeta:ticket:close-submit:${target.id}`).setTitle('Close ticket')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Close reason')
          .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)));
      await i.showModal(modal);
    } else {
      const reason = i.fields.getTextInputValue('reason').trim();
      if (!reason || reason.length > 1000) fail('Enter a close reason of 1 to 1000 characters.');
      await closeTicket(i, c, reason);
    }
  } else fail('Invalid ticket control.');
  return true;
}

async function reaction(reaction, user, c) {
  if (user.bot) return false;
  if (reaction.partial) await reaction.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  const message = reaction.message;
  if (!message.guild || (c.config.server?.id && message.guild.id !== c.config.server.id) ||
      message.channel.id !== c.config.channel?.tickets || message.author?.id !== c.client.user.id) return false;
  const kind = Object.keys(types).find(value => types[value].emoji.replace(/\ufe0f/g, '') === reaction.emoji.name.replace(/\ufe0f/g, ''));
  if (!kind) return false;
  await reaction.users.remove(user.id);
  const result = await createTicket(message.guild, user, c, kind);
  await user.send({ content: result, allowedMentions: noMentions }).catch(() => {});
  return true;
}

module.exports = { commands, component, reaction, createTicket };
