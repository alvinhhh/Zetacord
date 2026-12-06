'use strict';

const { EmbedBuilder, PermissionFlagsBits: P, MessageFlags, ChannelType, OverwriteType } = require('discord.js');

function fail(message) {
  const error = new Error(message);
  error.code = 'USER_INPUT';
  error.expose = true;
  throw error;
}

function inGuild(interaction, context) {
  const guild = interaction.guild;
  if (!guild || (context.config.server?.id && guild.id !== context.config.server.id)) {
    fail('Use this command in the configured server.');
  }
  return guild;
}

function has(member, permission) {
  return Boolean(member?.permissions?.has(permission));
}

function permitted(interaction, context, permission = P.Administrator, ownerOnly = false) {
  inGuild(interaction, context);
  if (interaction.user.id === context.config.client?.owner) return;
  if (!ownerOnly && (has(interaction.member, P.Administrator) || has(interaction.member, permission))) return;
  fail(ownerOnly ? 'Only the configured bot owner can use this command.' : 'You do not have permission to use this command.');
}

function embed(context) {
  const color = context.config.client?.color;
  return new EmbedBuilder().setColor(/^#[0-9a-f]{6}$/i.test(color || '') ? color : 0x5865f2);
}

async function reply(interaction, content) {
  if (interaction.deferred || interaction.replied) return interaction.editReply({ content, allowedMentions: { parse: [] } });
  return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function botMember(guild) {
  return guild.members.me || guild.members.fetchMe();
}

async function channel(interaction, context, id, { actorPermission, attachments = false, actorAccess = true, force = false } = {}) {
  const guild = inGuild(interaction, context);
  if (!id) fail('The channel is not configured.');
  const target = await guild.channels.fetch(id, { force });
  if (!target || target.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(target.type)) {
    fail('Select a text channel in this server.');
  }
  const actor = target.permissionsFor(interaction.member);
  if (actorAccess && !actor?.has([P.ViewChannel, P.SendMessages])) fail('You cannot post in that channel.');
  if (actorAccess && actorPermission && interaction.user.id !== context.config.client?.owner && !actor.has(actorPermission)) {
    fail('You do not have the required permission in that channel.');
  }
  const required = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
  if (attachments) required.push(P.AttachFiles);
  if (!target.permissionsFor(await botMember(guild))?.has(required)) fail('The bot cannot send messages in that channel.');
  return target;
}

async function member(guild, id, { force = false } = {}) {
  let target;
  try { target = await guild.members.fetch(force ? { user: id, force: true } : id); }
  catch (error) { if (error.code === 10007) fail('That member is not in this server.'); throw error; }
  if (!target) fail('That member is not in this server.');
  return target;
}

async function assertStaffAudience(guild, target, botId, supportRoleIds = [], staffPermissions = [P.Administrator, P.MoveMembers]) {
  const roles = await guild.roles.fetch();
  const everyone = roles.get(guild.id);
  const supportIds = new Set(supportRoleIds);
  const privileged = subject => staffPermissions.some(permission => subject.permissions?.has(permission));
  const staffRole = role => role.tags?.botId === botId || supportIds.has(role.id) || privileged(role);
  const unsafe = () => fail('The destination channel must be restricted to staff.');
  if (!everyone || !target.permissionOverwrites?.cache || target.permissionsFor(everyone)?.has(P.ViewChannel) !== false) unsafe();
  for (const role of roles.values()) {
    if (role.id !== guild.id && !staffRole(role) && target.permissionsFor(role)?.has(P.ViewChannel) !== false) unsafe();
  }
  for (const overwrite of target.permissionOverwrites.cache.values()) {
    if (!overwrite.allow.has(P.ViewChannel)) continue;
    if (overwrite.type === OverwriteType.Role) {
      const role = roles.get(overwrite.id);
      if (!role || role.id === guild.id || !staffRole(role)) unsafe();
    } else if (overwrite.type === OverwriteType.Member) {
      const subject = await guild.members.fetch({ user: overwrite.id, force: true });
      if (!subject || !(subject.id === botId || subject.id === guild.ownerId || privileged(subject) ||
          subject.roles?.cache?.some(role => supportIds.has(role.id)))) unsafe();
    } else unsafe();
  }
  return target;
}

function higher(member, role) {
  return member.roles.highest.comparePositionTo(role) > 0;
}

async function manageableRole(guild, role) {
  const bot = await botMember(guild);
  if (!role || role.guild.id !== guild.id || role.id === guild.id || role.managed ||
      !has(bot, P.ManageRoles) || !higher(bot, role)) {
    fail('The bot cannot manage that role. Check role hierarchy and Manage Roles permission.');
  }
}

async function roleChange(interaction, context, target, role) {
  const guild = inGuild(interaction, context);
  await manageableRole(guild, role);
  const actor = await member(guild, interaction.user.id);
  const bot = await botMember(guild);
  if (target.id === guild.ownerId || !higher(bot, target.roles.highest)) fail('The bot cannot manage that member.');
  if (actor.id !== guild.ownerId) {
    if (!higher(actor, role) || (target.id !== actor.id && !higher(actor, target.roles.highest))) {
      fail('You can only manage members and roles below your highest role.');
    }
    if (!has(actor, P.Administrator) && (role.permissions.bitfield & ~actor.permissions.bitfield) !== 0n) {
      fail('You cannot assign permissions that you do not have.');
    }
  }
}

const safeRolePermissions = [
  'ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AddReactions', 'EmbedLinks', 'AttachFiles',
  'UseExternalEmojis', 'UseExternalStickers', 'SendMessagesInThreads', 'CreatePublicThreads',
  'CreatePrivateThreads', 'UseApplicationCommands', 'Connect', 'Speak', 'Stream', 'UseVAD',
  'ChangeNickname', 'SendPolls', 'UseSoundboard', 'UseExternalSounds', 'SendVoiceMessages',
  'UseEmbeddedActivities', 'RequestToSpeak',
].reduce((bits, name) => bits | (P[name] || 0n), 0n);

async function selfRole(guild, context, key) {
  const id = context.config.role?.[key];
  if (key !== 'subscription' && Object.values(context.config.integrations?.memberships || {}).includes(id)) fail('This role is reserved for subscriptions.');
  if (!id || id === context.config.role?.support || id === context.config.role?.muted ||
      (key !== 'member' && id === context.config.role?.member)) {
    fail('That self-service role is not configured safely.');
  }
  const role = await guild.roles.fetch(id);
  await manageableRole(guild, role);
  if ((role.permissions.bitfield & ~safeRolePermissions) !== 0n) fail('Privileged roles cannot be assigned by a self-service panel.');
  // Channel overwrites can confer moderation permissions even on a role with no guild permissions.
  const channels = await guild.channels.fetch();
  for (const target of channels.values()) {
    const overwrite = target?.permissionOverwrites?.cache.get(id);
    if (overwrite && (overwrite.allow.bitfield & ~safeRolePermissions) !== 0n) {
      fail('This role has privileged channel permissions and cannot be assigned by a self-service panel.');
    }
  }
  return role;
}

module.exports = { P, fail, inGuild, has, permitted, embed, reply, botMember, channel, member, assertStaffAudience, roleChange, selfRole };
