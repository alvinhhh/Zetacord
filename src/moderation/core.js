'use strict';

const { PermissionFlagsBits: P } = require('discord.js');
const { clip } = require('../administration/display');
const { permissionName } = require('../administration/common');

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
  const input = String(value).trim().toLowerCase();
  const units = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const invalid = () => new ModerationError(`Enter a duration from 1s to ${Math.floor(maximum / 86400000)}d. Use w, d, h, m or s in descending order, like 1h 30m or 45s. Only the last unit can have decimals.`);
  if (input.length > 20) throw invalid();
  const part = /(\d+(?:\.\d+)?)\s*([smhdw])\s*/y;
  let duration = 0, previousUnit = Infinity;
  while (part.lastIndex < input.length) {
    const match = part.exec(input);
    if (!match || units[match[2]] >= previousUnit || (match[1].includes('.') && part.lastIndex !== input.length)) throw invalid();
    previousUnit = units[match[2]];
    // Keep millisecond boundaries exact. In binary floating point, 1.001s
    // multiplies to 1000.9999999999999ms and would otherwise be rejected.
    const [whole, fraction = ''] = match[1].split('.');
    const scale = 10n ** BigInt(fraction.length);
    const scaled = BigInt(whole + fraction) * BigInt(previousUnit);
    if (scaled % scale) throw invalid();
    duration += Number(scaled / scale);
    if (!Number.isSafeInteger(duration) || duration > maximum) throw invalid();
  }
  if (duration < 1000) throw invalid();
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
    throw new ModerationError('Your highest role must be above the member’s highest role. Ask a higher-ranked moderator or the server owner to act.');
  }
  if (bot.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new ModerationError('The bot’s highest role must be above the member’s highest role. Move the bot role up in Server Settings → Roles.');
  }
}

function assertRole(guild, actor, bot, role) {
  if (!role || role.guild?.id !== guild.id || role.id === guild.id || role.managed) {
    throw new ModerationError('Configure a muted role in role.muted. Use a regular role in this server, separate from @everyone and integration roles.');
  }
  requirePermission(bot, P.ManageRoles, 'The bot needs Manage Roles to change the muted role.');
  if (bot.roles.highest.comparePositionTo(role) <= 0) {
    throw new ModerationError('The bot’s highest role must be above the muted role. Move the bot role up in Server Settings → Roles.');
  }
  if (actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) {
    throw new ModerationError('Your highest role must be above the muted role. Ask a higher-ranked moderator to make this change.');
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
  const unsafe = permissions => privileged.find(permission => permissions.has(permission));
  const granted = unsafe(role.permissions);
  if (granted) {
    throw new ModerationError(`The muted role must not grant moderation or administrative permissions. Remove ${permissionName(granted)} or set role.muted to a dedicated role.`);
  }
  const channels = await guild.channels.fetch();
  for (const channel of channels.values()) {
    const overwrite = channel?.permissionOverwrites?.cache.get(role.id);
    const allowed = overwrite && unsafe(overwrite.allow);
    if (allowed) {
      throw new ModerationError(`The muted role must not have channel overrides that grant moderation permissions. Remove the ${permissionName(allowed)} override from its channel or category permissions.`);
    }
  }
}

function display(user) {
  return user.tag || user.username || user.id;
}

function auditReason(actor, reason) {
  return clip(`${display(actor)} (${actor.id}): ${reason}`, 512);
}

function configuredGuild(config, id) {
  return !config.server?.id || config.server.id === id;
}

module.exports = { ModerationError, MAX_TIMEOUT, MAX_ROLE_MUTE, parseDuration, has,
  requirePermission, assertTarget, assertRole, assertMuteRoleConfig, assertMuteRoleRemoval, assertSafeMuteRole, display, auditReason, configuredGuild, truncate: clip };
