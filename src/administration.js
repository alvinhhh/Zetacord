'use strict';

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, channel, member, roleChange, selfRole } = require('./administration/common');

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
async function post(interaction, context, payload, id, permission = P.ManageMessages) {
  const target = await channel(interaction, context, id || interaction.options.getChannel('channel')?.id || interaction.channelId,
    { actorPermission: permission });
  await target.send({ ...payload, allowedMentions: noMentions });
  await reply(interaction, `Posted in <#${target.id}>.`);
}

command('message', 'Post a message', P.ManageMessages, data => { text(data, 'text', 'Message'); destination(data); },
  (i, c) => post(i, c, { content: i.options.getString('text', true) }));
command('description', 'Post an embed', P.ManageMessages, data => { text(data, 'text', 'Embed text', 4000); destination(data); },
  (i, c) => post(i, c, { embeds: [embed(c).setDescription(i.options.getString('text', true))] }));
command('embed', 'Post an embed with a title', P.ManageMessages, data => {
  text(data, 'title', 'Title', 256); text(data, 'text', 'Embed text', 4000); destination(data);
}, (i, c) => post(i, c, { embeds: [embed(c).setTitle(i.options.getString('title', true)).setDescription(i.options.getString('text', true))] }));
command('image', 'Post an image embed', P.ManageMessages, data => {
  text(data, 'text', 'Embed text', 4000); text(data, 'url', 'HTTPS image URL'); destination(data);
}, async (i, c) => {
  let image;
  try { image = new URL(i.options.getString('url', true)); } catch { fail('Enter a valid HTTPS image URL.'); }
  if (image.protocol !== 'https:' || image.username || image.password) fail('Enter a valid HTTPS image URL.');
  // Discord resolves embed images. Never download a user-supplied URL on the bot server.
  await post(i, c, { embeds: [embed(c).setDescription(i.options.getString('text', true)).setImage(image.href)] });
});
command('directmessage', 'Send a direct message to a server member', P.Administrator, data => {
  userOption(data); text(data, 'text', 'Message', 4000);
}, async (i, c) => {
  const target = await member(i.guild, i.options.getUser('user', true).id);
  await target.send({ embeds: [embed(c).setDescription(i.options.getString('text', true)).setFooter({ text: `From ${i.guild.name} · ${i.user.tag}` })], allowedMentions: noMentions });
  await reply(i, `Sent a direct message to <@${target.id}>.`);
});
command('admin', 'Send a message to the server owner', P.Administrator, data => {
  text(data, 'title', 'Title', 256); text(data, 'text', 'Message', 4000);
}, async (i, c) => {
  permitted(i, c, P.Administrator, true);
  const target = await i.guild.fetchOwner();
  await target.send({ embeds: [embed(c).setTitle(i.options.getString('title', true)).setDescription(i.options.getString('text', true))
    .setFooter({ text: `Message from ${i.user.tag}` })], allowedMentions: noMentions });
  await reply(i, 'Sent a message to the server owner.');
});

for (const action of ['grant', 'revoke']) {
  command(action, `${action === 'grant' ? 'Grant' : 'Revoke'} a member role`, P.ManageRoles, data => { userOption(data); roleOption(data); }, async (i, c) => {
    const target = await member(i.guild, i.options.getUser('user', true).id);
    const role = await i.guild.roles.fetch(i.options.getRole('role', true).id);
    await roleChange(i, c, target, role);
    const log = await channel(i, c, c.config.channel?.logs, { actorAccess: false });
    await target.roles[action === 'grant' ? 'add' : 'remove'](role.id, `${action} by ${i.user.tag}`);
    await log.send({ embeds: [embed(c).setTitle(action === 'grant' ? 'Role Granted' : 'Role Revoked')
      .addFields({ name: 'Member', value: `<@${target.id}>`, inline: true }, { name: 'Role', value: `<@&${role.id}>`, inline: true },
        { name: 'Changed by', value: `<@${i.user.id}>` }).setTimestamp()], allowedMentions: noMentions });
    await reply(i, `${action === 'grant' ? 'Granted' : 'Revoked'} <@&${role.id}> ${action === 'grant' ? 'to' : 'from'} <@${target.id}>.`);
  });
}
command('movement', 'Change a staff role and post the movement', P.Administrator, data => {
  data.addStringOption(option => option.setName('action').setDescription('Movement').setRequired(true)
    .addChoices({ name: 'Promote', value: 'promote' }, { name: 'Demote', value: 'demote' }));
  userOption(data); roleOption(data);
  data.addRoleOption(option => option.setName('previous').setDescription('Staff role to replace (required for demotion)'));
}, async (i, c) => {
  const action = i.options.getString('action', true);
  const target = await member(i.guild, i.options.getUser('user', true).id);
  const role = await i.guild.roles.fetch(i.options.getRole('role', true).id);
  const old = i.options.getRole('previous');
  if (action === 'demote' && !old) fail('Select the previous staff role to remove.');
  await roleChange(i, c, target, role);
  let previous;
  if (old) {
    previous = await i.guild.roles.fetch(old.id);
    await roleChange(i, c, target, previous);
    if (previous.id === role.id || !target.roles.cache.has(previous.id)) fail('Select a different previous role held by this member.');
    if (action === 'demote' && previous.comparePositionTo(role) <= 0) fail('The new role must be below the previous staff role.');
  }
  const log = await channel(i, c, c.config.channel?.movement, { actorAccess: false });
  // Modify only the selected roles, preserving unrelated member roles.
  await target.roles.add(role.id, `Staff ${action} by ${i.user.tag}`);
  if (previous) await target.roles.remove(previous.id, `Staff ${action} by ${i.user.tag}`);
  await log.send({ embeds: [embed(c).setTitle('Staff Movement').setDescription(`<@${target.id}> was ${action === 'promote' ? 'promoted' : 'demoted'} to <@&${role.id}>.`)
    .addFields({ name: 'Changed by', value: `<@${i.user.id}>` }).setTimestamp()], allowedMentions: noMentions });
  await reply(i, 'Staff roles updated.');
});
command('changelog', 'Post a changelog entry', P.Administrator, data => {
  data.addStringOption(option => option.setName('type').setDescription('Change type').setRequired(true)
    .addChoices({ name: 'Bug fix', value: 'fix' }, { name: 'Addition', value: 'add' }, { name: 'Adjustment', value: 'adj' }));
  text(data, 'text', 'Change description', 4000);
}, (i, c) => {
  if (!c.config.channel?.changelog) fail('The changelog channel is not configured.');
  return post(i, c, { embeds: [embed(c).setTitle(`Changelog → ${{ fix: 'Bug Fix', add: 'Addition', adj: 'Adjustment' }[i.options.getString('type', true)]}`)
    .setDescription(i.options.getString('text', true)).setFooter({ text: `Submitted by ${i.user.tag}` })] }, c.config.channel.changelog, P.Administrator);
});
command('reaction', 'Add a reaction to a message', P.Administrator, data => {
  text(data, 'message', 'Message ID', 20); text(data, 'emoji', 'Unicode emoji or custom emoji', 100); destination(data);
}, async (i, c) => {
  const target = await channel(i, c, i.options.getChannel('channel')?.id || i.channelId, { actorPermission: P.Administrator });
  const id = i.options.getString('message', true);
  if (!/^\d{17,20}$/.test(id)) fail('Enter a valid message ID.');
  const message = await target.messages.fetch(id);
  await message.react(i.options.getString('emoji', true));
  await reply(i, 'Reaction added.');
});
command('polls', 'Post a poll with two to four choices', P.ManageMessages, data => {
  text(data, 'question', 'Poll question', 256); text(data, 'option1', 'First choice', 500); text(data, 'option2', 'Second choice', 500);
  text(data, 'option3', 'Third choice', 500, false); text(data, 'option4', 'Fourth choice', 500, false); destination(data);
}, async (i, c) => {
  const choices = ['option1', 'option2', 'option3', 'option4'].map(key => i.options.getString(key)).filter(Boolean);
  const target = await channel(i, c, i.options.getChannel('channel')?.id || i.channelId, { actorPermission: P.ManageMessages });
  const emojis = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
  const message = await target.send({ embeds: [embed(c).setTitle(i.options.getString('question', true))
    .setDescription(choices.map((choice, n) => `${emojis[n]} → ${choice}`).join('\n'))], allowedMentions: noMentions });
  for (let n = 0; n < choices.length; n++) await message.react(emojis[n]);
  await reply(i, `Poll posted in <#${target.id}>.`);
});
command('update', 'Post a bot update announcement', P.Administrator, data => {
  text(data, 'version', 'Version', 50); text(data, 'text', 'Update details', 3500, false); destination(data);
}, async (i, c) => {
  permitted(i, c, P.Administrator, true);
  await post(i, c, { embeds: [embed(c).setTitle('Zetacord Update').setDescription(`Version: ${i.options.getString('version', true)}\n${i.options.getString('text') || 'Use /help to view commands.'}`)] }, undefined, P.Administrator);
});

const panels = {
  notification: { command: 'notificationembed', channel: 'notification', title: 'Notification Roles', keys: ['notify1', 'notify2', 'notify3', 'notify4'], labels: ['Notification 1', 'Notification 2', 'Notification 3', 'Notification 4'] },
  region: { command: 'regionembed', channel: 'timezone', title: 'Select your region', keys: ['eu', 'na', 'au'], labels: ['EU', 'NA', 'AU'] },
  verification: { command: 'verificationembed', channel: 'verification', title: 'Verification', keys: ['member'], labels: ['Verify'] },
};
for (const [kind, panel] of Object.entries(panels)) {
  command(panel.command, `Post the ${kind} panel`, P.Administrator, null, async (i, c) => {
    const target = await channel(i, c, c.config.channel?.[panel.channel]);
    const roles = [];
    for (const key of panel.keys) roles.push(await selfRole(i.guild, c, key));
    const row = new ActionRowBuilder().addComponents(panel.keys.map((key, n) => new ButtonBuilder()
      .setCustomId(`zeta:roles:${kind}:${key}`).setLabel(panel.labels[n]).setStyle(ButtonStyle.Secondary)));
    await target.send({ embeds: [embed(c).setTitle(panel.title).setDescription(kind === 'verification' ? 'Select Verify to receive the member role.' :
      `${kind === 'region' ? 'Select one region. Select it again to remove it.' : 'Select a notification role to add or remove it.'}\n\n${roles.map((role, n) => `${panel.labels[n]} → <@&${role.id}>`).join('\n')}`)],
    components: [row], allowedMentions: noMentions });
    await reply(i, `Panel posted in <#${target.id}>.`);
  });
}

const roleLocks = new Set();
async function selectRole(guild, user, context, kind, key) {
  const lock = `${guild.id}:${user.id}`;
  if (roleLocks.has(lock)) fail('A role change is already in progress. Try again.');
  roleLocks.add(lock);
  try {
    const target = await member(guild, user.id);
    const role = await selfRole(guild, context, key);
    const remove = kind !== 'verification' && target.roles.cache.has(role.id);
    if (kind === 'region' && !remove) {
      const others = [];
      for (const other of panels.region.keys.filter(value => value !== key)) {
        const old = await selfRole(guild, context, other);
        if (old.id === role.id) fail('Each region must use a different role.');
        if (target.roles.cache.has(old.id)) others.push(old.id);
      }
      for (const id of others) await target.roles.remove(id, 'Region selection');
    }
    await target.roles[remove ? 'remove' : 'add'](role.id, `${kind} self-service selection`);
    return `${remove ? 'Removed' : 'Added'} <@&${role.id}>.`;
  } finally { roleLocks.delete(lock); }
}

async function component(i, c) {
  if (!i.customId?.startsWith('zeta:roles:')) return false;
  const [, , kind, key, extra] = i.customId.split(':');
  const panel = panels[kind];
  const guild = inGuild(i, c);
  if (extra || !panel?.keys.includes(key) || i.channelId !== c.config.channel?.[panel.channel] || i.message?.author?.id !== c.client.user.id) {
    fail('This role panel is not valid in this channel.');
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
