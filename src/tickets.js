'use strict';

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType,
  MessageFlags, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, OverwriteType } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, botMember, channel, member, assertStaffAudience } = require('./administration/common');
const { body, clip, label, plain, when } = require('./administration/display');

const types = {
  general: { label: 'General Support', prefix: 'ticket', emoji: '📋', format: 'Share your Minecraft username and the question or issue.' },
  purchase: { label: 'Purchase Support', prefix: 'purchase', emoji: '💰', format: 'Include your Minecraft username, transaction ID and what went wrong. Leave out card numbers and passwords.' },
  appeal: { label: 'Ban Appeal', prefix: 'appeal', emoji: '🔨', format: 'Include your Minecraft username, who issued the ban, the reason given and why you’re appealing.' },
  report: { label: 'Player Report', prefix: 'report', emoji: '🕵️', format: 'Share both Minecraft usernames and what happened. Attach screenshots or other evidence here.' },
};
const noMentions = { parse: [] };
const messageCount = count => `${count} message${count === 1 ? '' : 's'}`;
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
  const ownerOverwrite = target?.permissionOverwrites?.cache?.get(target.topic);
  const privateLegacy = ownerOverwrite?.type === OverwriteType.Member && ownerOverwrite.allow.has(P.ViewChannel) &&
    guild.roles.everyone && target.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel) === false;
  if (target?.guildId !== guild.id || target.type !== ChannelType.GuildText ||
      Object.values(c.config.channel || {}).includes(target.id) || (tracked ? !routed : !legacy || !privateLegacy) ||
      !/^\d{17,20}$/.test(target.topic || '')) {
    fail('Use this command in a ticket channel. Check the original owner ID in the topic, the ticket category and private owner access.');
  }
  if (!target.permissionsFor(i.member)?.has([P.ViewChannel, P.SendMessages])) fail('You cannot manage this ticket channel. You need View Channel and Send Messages here.');
  return target;
}

async function botCanManage(target) {
  const bot = await botMember(target.guild);
  if (!target.permissionsFor(bot)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels, P.ManageRoles])) {
    fail('The bot needs View Channel, Send Messages, Read Message History, Manage Channels and Manage Roles in the ticket.');
  }
}

async function createTicket(guild, user, c, kind, routing) {
  if (!routing && !Object.hasOwn(types, kind)) fail('Select a valid ticket type.');
  return locked(`open:${guild.id}:${user.id}`, async () => {
    const owner = await member(guild, user.id);
    const categoryId = routing?.categoryId || c.config.category?.tickets;
    if (!categoryId) fail('The tickets category is not configured. Ask an administrator to set `category.tickets`.');
    // Fetch the server channels so existing tickets are found after restarts and cache misses.
    const all = await guild.channels.fetch();
    const category = all.get(categoryId);
    if (!category || category.guildId !== guild.id || category.type !== ChannelType.GuildCategory) fail('The configured tickets category was not found. Ask an administrator to update the ticket category.');
    if (routing) {
      const tracked = c.db.prepare('SELECT channel_id FROM ticket_panel_channels WHERE guild_id=? AND owner_id=?').all(guild.id, user.id);
      const trackedIds = new Set(tracked.map(row => row.channel_id));
      const existing = [...all.values()].filter(target => target?.type === ChannelType.GuildText && target.topic === user.id &&
        (trackedIds.has(target.id) || (c.config.category?.tickets && target.parentId === c.config.category.tickets)));
      if (existing.length >= routing.limit) {
        const visible = existing.filter(ticket => ticket.permissionsFor?.(owner)?.has(P.ViewChannel)).slice(0, 5);
        const links = visible.map(ticket => `<#${ticket.id}>`).join(', ');
        fail(`You have reached the open ticket limit (${routing.limit}). ${links ? `Continue in ${links} or ask` : 'Ask'} staff to close an existing ticket.`);
      }
    } else {
      const existing = all.find(target => target?.parentId === categoryId && target.topic === user.id);
      if (existing) return `You already have an open ticket. ${existing.permissionsFor?.(owner)?.has(P.ViewChannel)
        ? `Continue in <#${existing.id}>.` : 'Ask staff to check your access.'}`;
    }
    const supportId = routing?.supportId || c.config.role?.support;
    const support = supportId && await guild.roles.fetch(supportId);
    if (!support || support.id === guild.id) {
      fail(routing
        ? 'Ask an administrator to configure a support role other than @everyone for this panel.'
        : 'Ask an administrator to configure a support role (`role.support`) other than @everyone.');
    }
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
    const hasAnswers = Boolean(routing?.answers.length);
    const guidance = hasAnswers ? 'Your answers are below. Reply here to add details or attachments.' :
      routing ? 'Describe the issue here. Include any relevant screenshots.' : type.format;
    const introduction = embed(c).setTitle(label(type.label, 160, 'Support ticket'))
      .setDescription(`${guidance}\n\n**Staff** · Use \`/ticket add\` to invite a member. **Close ticket** saves a transcript and deletes this channel.`)
      .setFooter({ text: `Ticket ${target.id}` }).setTimestamp();
    // Leave room for all five maximum-length answers in a single private embed.
    if (hasAnswers) introduction.addFields(routing.answers.map((answer, index) => ({
      name: `${index + 1}. ${label(answer.label, 90, 'Question')}`, value: body(answer.value, 1010, 'No answer provided.'),
    })));
    try {
      await target.send({ content: `Opened by <@${owner.id}> · Support <@&${support.id}>`, allowedMentions: { parse: [], users: [owner.id], roles: [support.id] },
        embeds: [introduction],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`zeta:ticket:close:${target.id}`)
          .setLabel('Close ticket · Staff').setStyle(ButtonStyle.Danger))] });
    } catch {
      if (!routing) fail(`Ticket <#${target.id}> was created, but the introduction could not be confirmed. Reply there and ask staff to check the bot’s posting permissions.`);
      try { await target.delete('Ticket answers could not be posted.'); }
      catch { fail(`The answers could not be posted. Ticket <#${target.id}> was retained; contact staff before trying again.`); }
      c.db.prepare('DELETE FROM ticket_panel_channels WHERE guild_id=? AND channel_id=?').run(guild.id, target.id);
      fail('The answers could not be posted. The empty ticket was removed. Try opening the ticket again.');
    }
    return `Ticket created: <#${target.id}>. ${hasAnswers ? 'Your answers are in the ticket. Continue there.' : 'Describe the issue there so support can help.'}`;
  });
}

async function transcript(target) {
  const pages = [];
  let before;
  let count = 0;
  let bytes = 0;
  let latest = null;
  // Bound the upload to fit a standard Discord attachment. Never delete on truncation.
  while (true) {
    let page;
    try { page = await target.messages.fetch({ limit: 100, ...(before ? { before } : {}) }); }
    catch { fail('Read failed. The ticket was retained. Check View Channel and Read Message History in the ticket, then close it again.'); }
    if (!page.size) break;
    const ordered = [...page.values()].sort((a, b) => a.id === b.id ? 0 : BigInt(a.id) > BigInt(b.id) ? 1 : -1);
    if (!before) latest = ordered.at(-1).id;
    const lines = ordered.map(message => {
      const safeContent = (message.content || '').replace(/\r\n|\r|\n|\u2028|\u2029/g, '\n  ');
      const attachments = [...(message.attachments?.values() || [])].map(file => `  Attachment: ${file.name || 'file'} ${file.url}`).join('\n');
      const embeds = (message.embeds || []).map(value => `  ${JSON.stringify(value.toJSON ? value.toJSON() : value)}`).join('\n');
      return `[${new Date(message.createdTimestamp).toISOString()}] ${message.author?.tag || 'Unknown'} (${message.author?.id || 'unknown'}) [${message.id}]\n  ${safeContent}${attachments ? `\n${attachments}` : ''}${embeds ? `\n${embeds}` : ''}\n`;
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
  const body = Buffer.from(`Ticket: ${target.name} (${target.id})\nOwner: ${target.topic}\nMessages: ${count}\n\n${pages.join('\n')}`);
  if (body.length > 7_000_000) fail('The transcript exceeds the upload limit. Export this ticket manually before closing it. The ticket was retained.');
  return { latest, count, body };
}

function staffMember(subject, guild, bot, supportIds) {
  return subject.id === bot.id || subject.id === guild.ownerId || subject.permissions?.has(P.Administrator) ||
    subject.permissions?.has(P.MoveMembers) || subject.roles?.cache?.some(role => supportIds.has(role.id));
}

async function transcriptChannel(i, c, target) {
  const guild = i.guild;
  const logs = await channel(i, c, c.config.channel?.ticketlogs, { attachments: true, actorAccess: false, force: true, setting: 'ticketlogs' });
  if (logs.id === target.id) fail('Ticket logs must be sent to a different channel.');
  const supportIds = new Set([c.config.role?.support, trackedTicket(c, guild.id, target.id)?.support_role_id].filter(Boolean));
  const bot = await botMember(guild);
  await assertStaffAudience(guild, logs, bot.id, supportIds);
  return logs;
}

async function unchangedTranscript(target, latest) {
  try {
    const current = await target.messages.fetch({ limit: 1, cache: false });
    return (current.first()?.id || null) === latest;
  } catch { fail('Could not verify the latest message. The ticket was retained. Check Read Message History before closing it again.'); }
}

async function revalidateClosure(i, c, target, ownerId) {
  await i.guild.roles.fetch();
  const actor = await member(i.guild, i.user.id, { force: true });
  const current = await i.guild.channels.fetch(target.id, { force: true });
  const authorization = { guild: i.guild, user: i.user, member: actor, channel: current };
  permitted(authorization, c, P.MoveMembers);
  const ticket = ticketChannel(authorization, c);
  if (ticket.id !== target.id || ticket.topic !== ownerId) fail('The ticket owner changed during closure. Close the ticket again after reviewing it.');
  await botCanManage(ticket);
  return ticket;
}

async function closeTicket(i, c, reason) {
  permitted(i, c, P.MoveMembers);
  reason = reason.trim();
  if (!plain(reason) || reason.length > 1000) fail('Enter a close reason of 1 to 1000 characters.');
  const target = ticketChannel(i, c);
  const ownerId = target.topic;
  await locked(`channel:${target.id}`, async () => {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await botCanManage(target);
    const snapshot = await transcript(target);
    if (!await unchangedTranscript(target, snapshot.latest)) fail('New messages arrived during the transcript export. The ticket was retained. Close it again to include them.');
    const logs = await transcriptChannel(i, c, target);
    const file = new AttachmentBuilder(snapshot.body, { name: `ticket-${target.id}.txt` });
    const ticket = `${label(target.name, 200, 'Ticket')} · \`${target.id}\``;
    const requested = when(Date.now());
    const record = title => embed(c).setTitle(title)
      .setDescription(`${ticket}\n${messageCount(snapshot.count)} · Closure requested ${requested}`)
      .addFields(
        { name: 'Ticket owner', value: `<@${ownerId}>`, inline: true },
        { name: title === 'Ticket Closed' ? 'Closed by' : 'Requested by', value: `<@${i.user.id}>`, inline: true },
        { name: 'Reason', value: body(reason, 1024) },
      );
    await revalidateClosure(i, c, target, ownerId);
    // Await durable Discord delivery before deleting any ticket messages.
    let receipt;
    try { receipt = await logs.send({ embeds: [record('Ticket Closure Requested')], files: [file], allowedMentions: noMentions }); }
    catch { fail('Upload failed. The ticket was retained. Check the staff transcript channel and the bot’s Attach Files permission before closing it again.'); }
    let current;
    let retainedTitle = 'Ticket Retained · Transcript Requires Refresh';
    try {
      if (!await unchangedTranscript(target, snapshot.latest)) fail('New messages arrived during the transcript upload. The ticket was retained. Close it again to include them.');
      retainedTitle = 'Ticket Closure Not Completed';
      current = await revalidateClosure(i, c, target, ownerId);
    } catch (error) {
      await receipt.edit({ embeds: [record(retainedTitle)], allowedMentions: noMentions }).catch(() => {});
      throw error;
    }
    try { await current.delete(clip(`Ticket closed by ${i.user.tag || i.user.id}: ${reason}`, 512)); }
    catch {
      await receipt.edit({ embeds: [record('Ticket Retained · Deletion Failed')], allowedMentions: noMentions }).catch(() => {});
      fail('Delete failed. The transcript was saved. Check whether the ticket still exists and verify Manage Channels before retrying.');
    }
    const warnings = [];
    try {
      if (trackedTicket(c, i.guild.id, target.id)) c.db.prepare('DELETE FROM ticket_panel_channels WHERE guild_id=? AND channel_id=?').run(i.guild.id, target.id);
    } catch { warnings.push('Ticket routing cleanup could not be completed.'); }
    try { await receipt.edit({ embeds: [record('Ticket Closed')], allowedMentions: noMentions }); }
    catch { warnings.push('The transcript status could not be updated.'); }
    const status = ['Ticket closed. Transcript saved.', ...warnings].join(' ');
    await reply(i, `${status}\n${ticket} · <@${ownerId}> · ${messageCount(snapshot.count)}`);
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
    const reason = plain(i.options.getString('reason'));
    if (action !== 'rename' && (!reason || reason.length > 1000)) fail('Enter a reason of 1 to 1000 characters for this ticket change.');
    let description, title;
    if (action === 'add' || action === 'remove') {
      const subject = await member(guild, i.options.getUser('user', true).id);
      if (subject.id === c.client.user.id) fail('The bot must retain access to the ticket.');
      if (action === 'remove' && subject.id === target.topic) fail('The ticket owner must retain access to the ticket.');
      await target.permissionOverwrites.edit(subject.id, { ViewChannel: action === 'add', SendMessages: action === 'add', ReadMessageHistory: action === 'add' }, { reason: clip(reason, 512) });
      title = action === 'add' ? 'Member added' : 'Member access removed';
      description = action === 'add' ? `Added <@${subject.id}> to <#${target.id}> with access to earlier messages.`
        : `Removed <@${subject.id}> from <#${target.id}>.${subject.permissions?.has(P.Administrator) ? ' Administrator access still applies.' : ''}`;
    } else if (action === 'rename') {
      const name = plain(i.options.getString('name', true));
      if (!name) fail('Enter a channel name.');
      const previous = label(target.name, 200, 'ticket');
      const renamed = await target.setName(name, `Ticket renamed by ${i.user.tag || i.user.id}`);
      title = 'Ticket renamed';
      description = `Renamed <#${target.id}> from **${previous}** to **${label(renamed?.name || target.name, 200, 'ticket')}**.`;
    } else if (action === 'stafflock') {
      const supportId = trackedTicket(c, guild.id, target.id)?.support_role_id || c.config.role?.support;
      const support = supportId && await guild.roles.fetch(supportId);
      if (!support || support.id === guild.id) fail('Configure a support role other than @everyone.');
      await target.permissionOverwrites.edit(support.id, { ViewChannel: false, SendMessages: false }, { reason: clip(reason, 512) });
      const bot = await botMember(guild);
      let changed = 0;
      try {
        for (const overwrite of target.permissionOverwrites.cache.values()) {
          if (overwrite.type !== OverwriteType.Member || !overwrite.allow.has(P.ViewChannel) ||
              [target.topic, bot.id].includes(overwrite.id)) continue;
          let subject = null;
          try { subject = await guild.members.fetch({ user: overwrite.id, force: true }); }
          catch (error) {
            if (Number(error?.code) === 10007) {
              await target.permissionOverwrites.edit(overwrite.id, { ViewChannel: false, SendMessages: false }, { reason: clip(reason, 512) });
              changed++;
              continue;
            }
            throw error;
          }
          if (subject && staffMember(subject, guild, bot, new Set([support.id]))) {
            await target.permissionOverwrites.edit(subject.id, { ViewChannel: false, SendMessages: false }, { reason: clip(reason, 512) });
            changed++;
          }
        }
      } catch {
        fail(`Partial staff lock in <#${target.id}>. Denied <@&${support.id}> access, but some staff overrides could not be checked or changed. Review channel permissions before retrying.`);
      }
      title = 'Staff access restricted';
      description = `Denied <@&${support.id}> access to <#${target.id}>. Updated ${changed} individual staff override${changed === 1 ? '' : 's'}. Administrators and other role overrides may still allow access.`;
    } else fail('Unknown ticket action.');
    try {
      await target.send({ embeds: [embed(c).setTitle(title).setDescription(description).setTimestamp()
        .addFields({ name: 'Changed by', value: `<@${i.user.id}>` },
          ...(reason ? [{ name: 'Reason', value: body(reason, 1024) }] : []))], allowedMentions: noMentions });
    } catch {
      return reply(i, `${description}\nThe change succeeded, but the ticket notice could not be confirmed. Check Send Messages and Embed Links.`);
    }
    await reply(i, description);
  });
} }, { data: new SlashCommandBuilder().setName('ticketembed').setDescription('Post the ticket panel')
  .setDefaultMemberPermissions(P.Administrator), execute: async (i, c) => {
  permitted(i, c);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const target = await channel(i, c, c.config.channel?.tickets, { setting: 'tickets' });
  const post = await target.send({ embeds: [embed(c).setTitle('Support Tickets')
    .setDescription('Choose a topic to open a private channel with support. Share details and attachments in the ticket.')
    .setFooter({ text: 'One open ticket per member in this category.' })], allowedMentions: noMentions,
    components: [new ActionRowBuilder().addComponents(Object.entries(types).map(([kind, type]) => new ButtonBuilder()
      .setCustomId(`zeta:ticket:open:${kind}`).setLabel(type.label).setEmoji(type.emoji).setStyle(kind === 'general' ? ButtonStyle.Primary : ButtonStyle.Secondary)))] });
  await reply(i, `Ticket panel posted in <#${target.id}>.${post?.url ? ` [View panel](${post.url})` : ''}`);
} }];

async function component(i, c) {
  if (!i.customId?.startsWith('zeta:ticket:')) return false;
  const guild = inGuild(i, c);
  const [, , action, value, extra] = i.customId.split(':');
  if (extra) fail('Invalid ticket control.');
  if (action === 'open') {
    if (!Object.hasOwn(types, value) || i.channelId !== c.config.channel?.tickets || i.message?.author?.id !== c.client.user.id) fail('Use the ticket panel in the configured tickets channel.');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await reply(i, await createTicket(guild, i.user, c, value));
  } else if (action === 'close' || action === 'close-submit') {
    permitted(i, c, P.MoveMembers);
    const target = ticketChannel(i, c);
    if (value !== target.id || (action === 'close' && i.message?.author?.id !== c.client.user.id)) fail('Use this ticket’s Close ticket button.');
    if (action === 'close') {
      const modal = new ModalBuilder().setCustomId(`zeta:ticket:close-submit:${target.id}`).setTitle('Save transcript and close ticket')
        .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Resolution or reason for closing')
          .setPlaceholder('Summarize the outcome for staff. Submitting saves a transcript and deletes this channel.')
          .setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(1).setMaxLength(1000)));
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
  if (typeof reaction.emoji?.name !== 'string') return false;
  const kind = Object.keys(types).find(value => types[value].emoji.replace(/\ufe0f/g, '') === reaction.emoji.name.replace(/\ufe0f/g, ''));
  if (!kind) return false;
  await reaction.users.remove(user.id);
  const result = await createTicket(message.guild, user, c, kind);
  await user.send({ content: result, allowedMentions: noMentions }).catch(() => {});
  return true;
}

module.exports = { commands, component, reaction, createTicket };
