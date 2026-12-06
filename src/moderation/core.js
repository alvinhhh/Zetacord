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
  requirePermission, assertTarget, assertRole, display, auditReason, configuredGuild, truncate };
