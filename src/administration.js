'use strict';

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, channel, member, botMember, roleChange, selfRole } = require('./administration/common');
const { body, clip, label, plain } = require('./administration/display');

const commands = [];
const noMentions = { parse: [] };
function command(name, description, permission, configure, execute) {
  const data = new SlashCommandBuilder().setName(name).setDescription(description)
    .setDefaultMemberPermissions(permission);
  configure?.(data);
  commands.push({ data, execute: async (interaction, context) => {
    permitted(interaction, context, permission);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await execute(interaction, context);
  } });
}
const text = (data, name, description, max = 2000, required = true) => data.addStringOption(option =>
  option.setName(name).setDescription(description).setRequired(required).setMaxLength(max));
const destination = data => data.addChannelOption(option => option.setName('channel').setDescription('Destination channel')
  .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement));
const userOption = data => data.addUserOption(option => option.setName('user').setDescription('Server member').setRequired(true));
const roleOption = data => data.addRoleOption(option => option.setName('role').setDescription('Role').setRequired(true));
function input(i, key = 'text', name = 'message') {
  const value = plain(i.options.getString(key, true));
  if (!value) fail(`Enter a ${name} before posting.`);
  return value;
}
function title(i, key = 'title', name = 'title') {
  return label(input(i, key, name), 256);
}
function jump(message) {
  return message?.url ? ` [View message](${message.url})` : '';
}
async function post(interaction, context, payload, kind = 'message', { id, permission = P.ManageMessages } = {}) {
  const target = await channel(interaction, context, id || interaction.options.getChannel('channel')?.id || interaction.channelId,
    { actorPermission: permission });
  const sent = await target.send({ ...payload, allowedMentions: noMentions });
  await reply(interaction, `Posted ${kind} in <#${target.id}>.${jump(sent)}`);
}

// Staff author the full message body. Keep their formatting separate from system labels.
command('message', 'Post a message', P.ManageMessages, data => { text(data, 'text', 'Message'); destination(data); },
  (i, c) => post(i, c, { content: input(i) }));
command('description', 'Post an embed', P.ManageMessages, data => { text(data, 'text', 'Embed text', 4000); destination(data); },
  (i, c) => post(i, c, { embeds: [embed(c).setDescription(input(i))] }, 'embed'));
command('embed', 'Post an embed with a title', P.ManageMessages, data => {
  text(data, 'title', 'Title', 256); text(data, 'text', 'Embed text', 4000); destination(data);
}, (i, c) => post(i, c, { embeds: [embed(c).setTitle(title(i)).setDescription(input(i))] }, 'embed'));
command('image', 'Post an image embed', P.ManageMessages, data => {
  text(data, 'text', 'Embed text', 4000); text(data, 'url', 'HTTPS image URL'); destination(data);
}, async (i, c) => {
  let image;
  try { image = new URL(i.options.getString('url', true)); } catch { fail('Enter a valid HTTPS image URL.'); }
  if (image.protocol !== 'https:' || image.username || image.password) fail('Enter a valid HTTPS image URL.');
  // Discord resolves embed images. Never download a user-supplied URL on the bot server.
  await post(i, c, { embeds: [embed(c).setDescription(input(i)).setImage(image.href)] }, 'image');
});
async function direct(i, target, card) {
  const sender = plain(i.user.tag || i.user.username, i.user.id).replace(/\s+/g, ' ');
  card.setFooter({ text: `${plain(i.guild.name, 'Server')} · ${sender}` }).setTimestamp();
  try { await target.send({ embeds: [card], allowedMentions: noMentions }); }
  catch (error) {
    if (Number(error.code) === 50007) fail(`Discord could not deliver the DM to <@${target.id}>. Ask them to allow direct messages from server members.`);
    throw error;
  }
  await reply(i, `Sent a direct message to <@${target.id}>.`);
}
command('directmessage', 'Send a direct message to a server member', P.Administrator, data => {
  userOption(data); text(data, 'text', 'Message', 4000);
}, async (i, c) => {
  const target = await member(i.guild, i.options.getUser('user', true).id);
  await direct(i, target, embed(c).setDescription(input(i)));
});
command('admin', 'Send a message to the server owner', P.Administrator, data => {
  text(data, 'title', 'Title', 256); text(data, 'text', 'Message', 4000);
}, async (i, c) => {
  permitted(i, c, P.Administrator, true);
  const target = await i.guild.fetchOwner();
  await direct(i, target, embed(c).setTitle(title(i)).setDescription(input(i)));
});

async function roleReceipt(i, log, card, summary) {
  const destination = log.permissionsFor(i.member)?.has(P.ViewChannel) ? `<#${log.id}>` : 'the staff log';
  card.addFields({ name: 'Changed by', value: `<@${i.user.id}>`, inline: true }).setTimestamp();
  try { await log.send({ embeds: [card], allowedMentions: noMentions }); }
  catch {
    return reply(i, `${summary}\nCould not confirm the log post in ${destination}. Check with staff before recording the change manually.`);
  }
  return reply(i, `${summary}\nLogged in ${destination}.`);
}

for (const action of ['grant', 'revoke']) {
  command(action, `${action === 'grant' ? 'Grant' : 'Revoke'} a member role`, P.ManageRoles, data => { userOption(data); roleOption(data); }, async (i, c) => {
    const target = await member(i.guild, i.options.getUser('user', true).id, { force: true });
    const role = await i.guild.roles.fetch(i.options.getRole('role', true).id, { force: true });
    await roleChange(i, c, target, role);
    if (target.roles.cache.has(role.id) === (action === 'grant')) {
      return reply(i, `<@${target.id}> ${action === 'grant' ? 'already has' : 'does not have'} <@&${role.id}>. No roles changed.`);
    }
    const log = await channel(i, c, c.config.channel?.logs, { actorAccess: false, setting: 'logs' });
    await target.roles[action === 'grant' ? 'add' : 'remove'](role.id, `${action} by ${i.user.tag}`);
    const card = embed(c).setTitle(action === 'grant' ? 'Role granted' : 'Role revoked')
      .addFields({ name: 'Member', value: `<@${target.id}>`, inline: true }, { name: 'Role', value: `<@&${role.id}>`, inline: true });
    await roleReceipt(i, log, card, `${action === 'grant' ? 'Granted' : 'Revoked'} <@&${role.id}> ${action === 'grant' ? 'to' : 'from'} <@${target.id}>.`);
  });
}
command('movement', 'Change a staff role and post the movement', P.Administrator, data => {
  data.addStringOption(option => option.setName('action').setDescription('Movement').setRequired(true)
    .addChoices({ name: 'Promote', value: 'promote' }, { name: 'Demote', value: 'demote' }));
  userOption(data); roleOption(data);
  data.addRoleOption(option => option.setName('previous').setDescription('Staff role to replace (required for demotion)'));
}, async (i, c) => {
  const action = i.options.getString('action', true);
  const target = await member(i.guild, i.options.getUser('user', true).id, { force: true });
  const role = await i.guild.roles.fetch(i.options.getRole('role', true).id, { force: true });
  const old = i.options.getRole('previous');
  if (action === 'demote' && !old) fail('Select the previous staff role to remove.');
  await roleChange(i, c, target, role, P.Administrator);
  let previous;
  if (old) {
    previous = await i.guild.roles.fetch(old.id, { force: true });
    await roleChange(i, c, target, previous, P.Administrator);
    if (previous.id === role.id || !target.roles.cache.has(previous.id)) fail('Select a different previous role held by this member.');
    if (action === 'demote' && previous.comparePositionTo(role) <= 0) fail('The new role must be below the previous staff role.');
    if (action === 'promote' && role.comparePositionTo(previous) <= 0) fail('The new role must be above the previous staff role.');
  } else if (action === 'promote' && target.roles.cache.has(role.id)) {
    fail('This member already holds that role.');
  }
  const log = await channel(i, c, c.config.channel?.movement, { actorAccess: false, setting: 'movement' });
  // Modify only the selected roles, preserving unrelated member roles.
  await target.roles.add(role.id, `Staff ${action} by ${i.user.tag}`);
  if (previous) {
    try { await target.roles.remove(previous.id, `Staff ${action} by ${i.user.tag}`); }
    catch {
      const partial = `Added <@&${role.id}> to <@${target.id}>. Removal of <@&${previous.id}> is unconfirmed. Check their roles in Discord before retrying.`;
      return roleReceipt(i, log, embed(c).setTitle('Staff role change incomplete').setDescription(partial), partial);
    }
  }
  const change = previous ? `from <@&${previous.id}> to <@&${role.id}>` : `to <@&${role.id}>`;
  const summary = `${action === 'promote' ? 'Promoted' : 'Demoted'} <@${target.id}> ${change}.`;
  await roleReceipt(i, log, embed(c).setTitle('Staff role change').setDescription(summary), summary);
});
command('changelog', 'Post a changelog entry', P.Administrator, data => {
  data.addStringOption(option => option.setName('type').setDescription('Change type').setRequired(true)
    .addChoices({ name: 'Bug fix', value: 'fix' }, { name: 'Addition', value: 'add' }, { name: 'Adjustment', value: 'adj' }));
  text(data, 'text', 'Change description', 4000);
}, (i, c) => {
  if (!c.config.channel?.changelog) fail('The changelog channel is not configured. Set `channel.changelog` before posting.');
  return post(i, c, { embeds: [embed(c).setTitle(`Changelog → ${{ fix: 'Bug Fix', add: 'Addition', adj: 'Adjustment' }[i.options.getString('type', true)]}`)
    .setDescription(input(i)).setFooter({ text: `Submitted by ${plain(i.user.tag, i.user.id)}` }).setTimestamp()] },
  'changelog entry', { id: c.config.channel.changelog, permission: P.Administrator });
});
command('reaction', 'Add a reaction to a message', P.Administrator, data => {
  text(data, 'message', 'Message ID', 20); text(data, 'emoji', 'Unicode emoji or custom emoji', 100); destination(data);
}, async (i, c) => {
  const target = await channel(i, c, i.options.getChannel('channel')?.id || i.channelId, { actorPermission: P.Administrator });
  const id = i.options.getString('message', true);
  if (!/^\d{17,20}$/.test(id)) fail('Enter a valid message ID.');
  const message = await target.messages.fetch(id);
  const emoji = input(i, 'emoji', 'reaction');
  try { await message.react(emoji); }
  catch (error) {
    if (Number(error?.code) === 10014) fail('Enter a Unicode emoji or a custom emoji from this server.');
    throw error;
  }
  await reply(i, `Added ${label(emoji, 120)} to message \`${id}\` in <#${target.id}>.${jump(message)}`);
});
command('polls', 'Post a poll with two to four choices', P.ManageMessages, data => {
  text(data, 'question', 'Poll question', 256); text(data, 'option1', 'First choice', 500); text(data, 'option2', 'Second choice', 500);
  text(data, 'option3', 'Third choice', 500, false); text(data, 'option4', 'Fourth choice', 500, false); destination(data);
}, async (i, c) => {
  const question = title(i, 'question', 'poll question');
  const choices = ['option1', 'option2', 'option3', 'option4'].map(key => plain(i.options.getString(key)));
  if (!choices[0] || !choices[1]) fail('Enter a first and second choice for the poll.');
  const options = choices.filter(Boolean);
  if (new Set(options.map(value => value.toLowerCase())).size !== options.length) fail('Use a different answer for each poll choice.');
  const target = await channel(i, c, i.options.getChannel('channel')?.id || i.channelId, { actorPermission: P.ManageMessages });
  if (!target.permissionsFor(await botMember(i.guild))?.has([P.AddReactions, P.ReadMessageHistory])) {
    fail(`The bot needs Add Reactions and Read Message History in <#${target.id}> to start the poll.`);
  }
  const emojis = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
  const card = embed(c).setTitle(question)
    .setDescription(options.map((choice, n) => `${emojis[n]}  ${body(choice, 1004)}`).join('\n\n'))
    .setFooter({ text: 'React with a number to vote. Votes are visible to other members.' });
  const message = await target.send({ embeds: [card], allowedMentions: noMentions });
  const missing = [];
  for (const emoji of emojis.slice(0, options.length)) {
    try { await message.react(emoji); } catch { missing.push(emoji); }
  }
  const warning = missing.length ? `\nCould not add ${missing.join(' ')}. Check Add Reactions and add the missing reactions to this poll.` : '';
  await reply(i, `Poll posted in <#${target.id}> with ${options.length} choices.${jump(message)}${warning}`);
});
command('update', 'Post a bot update announcement', P.Administrator, data => {
  text(data, 'version', 'Version', 50); text(data, 'text', 'Update details', 3500, false); destination(data);
}, async (i, c) => {
  permitted(i, c, P.Administrator, true);
  const card = embed(c).setTitle(`Zetacord update · ${title(i, 'version', 'version')}`).setTimestamp();
  const details = plain(i.options.getString('text'));
  if (details) card.setDescription(details);
  await post(i, c, { embeds: [card] }, 'update', { permission: P.Administrator });
});

const panels = {
  notification: { command: 'notificationembed', channel: 'notification', title: 'Notification Roles', keys: ['notify1', 'notify2', 'notify3', 'notify4'], labels: ['Notification 1', 'Notification 2', 'Notification 3', 'Notification 4'] },
  region: { command: 'regionembed', channel: 'timezone', title: 'Select your region', keys: ['eu', 'na', 'au'], labels: ['Europe', 'North America', 'Australia'] },
  verification: { command: 'verificationembed', channel: 'verification', title: 'Verification', keys: ['member'], labels: ['Verify'] },
};
for (const [kind, panel] of Object.entries(panels)) {
  command(panel.command, `Post the ${kind} panel`, P.Administrator, null, async (i, c) => {
    const target = await channel(i, c, c.config.channel?.[panel.channel], { setting: panel.channel });
    const roles = [];
    for (const key of panel.keys) roles.push(await selfRole(i.guild, c, key));
    if (new Set(roles.map(role => role.id)).size !== roles.length) fail(`Each ${kind} button needs a different role. Check ${panel.keys.join(', ')}.`);
    const labels = roles.map((role, n) => kind === 'notification' && plain(role.name)
      ? clip(`${n + 1} · ${plain(role.name).replace(/\s+/g, ' ')}`, 80) : panel.labels[n]);
    const row = new ActionRowBuilder().addComponents(panel.keys.map((key, n) => new ButtonBuilder()
      .setCustomId(`zeta:roles:${kind}:${key}`).setLabel(labels[n]).setStyle(kind === 'verification' ? ButtonStyle.Success : ButtonStyle.Secondary)));
    const description = kind === 'verification' ? `Select **Verify** to receive <@&${roles[0].id}>.` :
      [kind === 'region' ? 'Choose one region. Choosing another replaces it. Select it again to clear it.' :
        'Choose any number of roles. Select one again to stop its notifications.',
      roles.map((role, n) => `${kind === 'region' ? labels[n] : n + 1} · <@&${role.id}>`).join('\n')].join('\n\n');
    const posted = await target.send({ embeds: [embed(c).setTitle(panel.title).setDescription(description)],
      components: [row], allowedMentions: noMentions });
    await reply(i, `Posted the ${kind} panel in <#${target.id}>.${jump(posted)}`);
  });
}

const roleLocks = new Set();
async function selectRole(guild, user, context, kind, key) {
  const lock = `${guild.id}:${user.id}`;
  if (roleLocks.has(lock)) fail('A role change is already in progress. Try again.');
  roleLocks.add(lock);
  try {
    const target = await member(guild, user.id, { force: true });
    const role = await selfRole(guild, context, key);
    if (kind === 'verification' && target.roles.cache.has(role.id)) return `Already verified. You have <@&${role.id}>.`;
    const remove = kind !== 'verification' && target.roles.cache.has(role.id);
    const others = [];
    if (kind === 'region' && !remove) {
      for (const other of panels.region.keys.filter(value => value !== key)) {
        const old = await selfRole(guild, context, other);
        if (old.id === role.id) fail('Each region must use a different role.');
        if (target.roles.cache.has(old.id)) others.push(old.id);
      }
    }
    try {
      for (const id of others) await target.roles.remove(id, 'Region selection');
      await target.roles[remove ? 'remove' : 'add'](role.id, `${kind} self-service selection`);
    } catch {
      fail('Could not confirm the role change. Check your current roles before trying again. If it persists, ask staff to check Manage Roles and the bot’s role position.');
    }
    if (kind === 'verification') return `Verified. Added <@&${role.id}>.`;
    if (kind === 'region' && others.length) return `Changed region from ${others.map(id => `<@&${id}>`).join(', ')} to <@&${role.id}>.`;
    return `${remove ? 'Removed' : 'Added'} <@&${role.id}>. Select it again to ${remove ? 'add' : 'remove'} it.`;
  } finally { roleLocks.delete(lock); }
}

async function component(i, c) {
  if (!i.customId?.startsWith('zeta:roles:')) return false;
  const parts = i.customId.split(':');
  const [, , kind, key] = parts;
  const panel = Object.hasOwn(panels, kind) && panels[kind];
  const guild = inGuild(i, c);
  if (parts.length !== 4 || !panel || !panel.keys.includes(key) || i.channelId !== c.config.channel?.[panel.channel] || i.message?.author?.id !== c.client.user.id) {
    fail('This role panel is not valid in this channel. Ask staff for the current panel.');
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await reply(i, await selectRole(guild, i.user, c, kind, key));
  return true;
}

async function reaction(reaction, user, c) {
  if (user.bot) return false;
  if (reaction.partial) await reaction.fetch();
  if (reaction.message.partial) await reaction.message.fetch();
  const message = reaction.message;
  if (!message.guild || (c.config.server?.id && message.guild.id !== c.config.server.id) || message.author?.id !== c.client.user.id) return false;
  let kind, key;
  if (message.channel.id === c.config.channel?.notification && ['Reaction Roles', 'Notification Roles'].includes(message.embeds[0]?.title)) {
    kind = 'notification'; key = { '1️⃣': 'notify1', '2️⃣': 'notify2', '3️⃣': 'notify3', '4️⃣': 'notify4' }[reaction.emoji.name];
  } else if (message.channel.id === c.config.channel?.timezone && message.embeds[0]?.title === 'Select your region') {
    kind = 'region'; key = { '🇪🇺': 'eu', '🇺🇸': 'na', '🇦🇺': 'au' }[reaction.emoji.name];
  } else if (message.channel.id === c.config.channel?.verification && reaction.emoji.name === '✅') {
    kind = 'verification'; key = 'member';
  }
  if (!key) return false;
  // Removing the user's reaction permits another click to toggle legacy role panels.
  // If removal fails, do not toggle: the user would otherwise be unable to retry safely.
  await reaction.users.remove(user.id);
  await selectRole(message.guild, user, c, kind, key);
  return true;
}

module.exports = { commands, component, reaction };
