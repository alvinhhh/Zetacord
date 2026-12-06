'use strict';

const { PermissionFlagsBits: P } = require('discord.js');

class ModerationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModerationError';
    this.expose = true;
  }
}

const MAX_TIMEOUT = 28 * 24 * 60 * 60 * 1000;
const MAX_ROLE_MUTE = 365 * 24 * 60 * 60 * 1000;

function parseDuration(value, maximum = MAX_ROLE_MUTE) {
  const match = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i.exec(String(value).trim());
  const units = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const duration = match && Number(match[1]) * units[match[2].toLowerCase()];
  if (!Number.isSafeInteger(duration) || duration < 1000 || duration > maximum) {
    throw new ModerationError(`Enter a duration from 1s to ${Math.floor(maximum / 86400000)}d, such as 30m or 2h.`);
  }
  return duration;
}

function has(member, permission, channel) {
  const permissions = channel ? channel.permissionsFor(member) : member.permissions;
  return Boolean(permissions?.has(permission));
}

function requirePermission(member, permission, message, channel) {
  if (!has(member, permission, channel)) throw new ModerationError(message);
}

function assertTarget(guild, actor, bot, target) {
  if (target.guild?.id !== guild.id) throw new ModerationError('Select a member of this server.');
  if (target.id === actor.id) throw new ModerationError('You cannot moderate yourself.');
  if (target.id === bot.id) throw new ModerationError('You cannot moderate this bot.');
  if (target.id === guild.ownerId) throw new ModerationError('You cannot moderate the server owner.');
  if (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new ModerationError('Your highest role must be above the member’s highest role.');
  }
  if (bot.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new ModerationError('The bot’s highest role must be above the member’s highest role.');
  }
}

function assertRole(guild, actor, bot, role) {
  if (!role || role.guild?.id !== guild.id || role.id === guild.id || role.managed) {
    throw new ModerationError('Configure a muted role in this server that the bot can assign.');
  }
  requirePermission(bot, P.ManageRoles, 'The bot needs Manage Roles to change the muted role.');
  if (bot.roles.highest.comparePositionTo(role) <= 0) {
    throw new ModerationError('The bot’s highest role must be above the muted role.');
  }
  if (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) {
    throw new ModerationError('Your highest role must be above the muted role.');
  }
}

function assertMuteRoleConfig(config, roleID) {
  const flatten = value => Array.isArray(value) ? value.flatMap(flatten)
    : typeof value === 'string' && value ? [value] : [];
  const reserved = flatten([config.role?.support, config.role?.member,
    ...Object.values(config.integrations?.memberships || {})]);
  if (reserved.includes(roleID)) throw new ModerationError('Configure a separate muted role from support, member and subscription roles.');
}

async function assertMuteRoleRemoval(guild, actor, bot, role, config, saved) {
  assertRole(guild, actor, bot, role);
  // An active cursor proves this exact role was granted by the bot. Undoing that
  // grant must remain possible if its permissions or configured purpose changed.
  if (saved?.state === 'active' && saved.kind === 'role' && saved.roleID === role.id) return;
  try {
    assertMuteRoleConfig(config, role.id);
    if (saved && config.role?.muted && config.role.muted !== role.id) {
      throw new ModerationError('The configured muted role changed.');
    }
    await assertSafeMuteRole(guild, role);
  } catch (error) {
    if (!(error instanceof ModerationError)) throw error;
    throw new ModerationError(`The assignment of role ${role.id} to member ${saved?.userID || 'selected'} is unconfirmed. Check its purpose and remove it in Discord if appropriate, then run /unmute again. ${error.message}`);
  }
}

async function assertSafeMuteRole(guild, role) {
  if (!role || role.guild?.id !== guild.id || role.id === guild.id || role.managed || !role.permissions?.has) {
    throw new ModerationError('Configure a muted role in this server that the bot can assign.');
  }
  const privileged = [P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels,
    P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageWebhooks, P.ManageMessages,
    P.ManageThreads, P.ManageEvents, P.ManageGuildExpressions, P.ViewAuditLog,
    P.ManageNicknames, P.MoveMembers, P.MuteMembers, P.DeafenMembers];
  const unsafe = permissions => privileged.some(permission => permissions.has(permission));
  if (unsafe(role.permissions)) {
    throw new ModerationError('The muted role must not grant moderation or administrative permissions.');
  }
  const channels = await guild.channels.fetch();
  for (const channel of channels.values()) {
    const overwrite = channel?.permissionOverwrites?.cache.get(role.id);
    if (overwrite && unsafe(overwrite.allow)) {
      throw new ModerationError('The muted role must not have channel overrides that grant moderation permissions.');
    }
  }
}

function display(user) {
  return user.tag || user.username || user.id;
}

function auditReason(actor, reason) {
  return `${display(actor)} (${actor.id}): ${reason}`.slice(0, 512);
}

function configuredGuild(config, id) {
  return !config.server?.id || config.server.id === id;
}

function truncate(value, limit) {
  const text = String(value ?? '');
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

module.exports = { ModerationError, MAX_TIMEOUT, MAX_ROLE_MUTE, parseDuration, has,
  requirePermission, assertTarget, assertRole, assertMuteRoleConfig, assertMuteRoleRemoval, assertSafeMuteRole, display, auditReason, configuredGuild, truncate };
