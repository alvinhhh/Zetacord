'use strict';

const { PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const noMentions = { parse: [], repliedUser: false };
function fail(message) { throw Object.assign(new Error(message), { expose: true }); }
function home(guild, context) { return Boolean(guild && guild.id === context.config?.server?.id); }
function has(member, permission) { return Boolean(member?.permissions?.has(permission)); }
async function fresh(guild, id) {
  return guild.members.fetch({ user: id, force: true });
}
async function operator(guild, actorId, permission = P.ManageGuild) {
  const actor = await fresh(guild, actorId);
  if (!has(actor, permission)) fail('The configuring member no longer has the required server permission.');
  return actor;
}
async function admin(i, context, permission = P.ManageGuild) {
  if (!home(i.guild, context)) fail('Use this command in the configured server.');
  return operator(i.guild, i.user.id, permission);
}
async function bot(guild) { return guild.members.fetchMe({ force: true }); }
async function target(guild, id, actor, required = [], botRequired = [P.ViewChannel, P.SendMessages]) {
  const channel = await guild.channels.fetch(id);
  if (!channel || channel.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
    fail('Choose a text or announcement channel in this server.');
  }
  if (!channel.permissionsFor(actor)?.has([P.ViewChannel, ...required])) fail('The configuring member lacks permission in that channel.');
  const me = await bot(guild);
  if (!channel.permissionsFor(me)?.has(botRequired)) fail('The bot lacks permission in that channel.');
  return channel;
}
function name(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)) fail('Use a name of 1–32 lowercase letters, digits, underscores or hyphens.');
  return value;
}
function template(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) fail('Enter 1–2000 characters of message text.');
  return value;
}
function csv(value, max = 20, itemMax = 60) {
  if (!value) return [];
  const items = [...new Set(value.split(',').map(s => s.trim()).filter(Boolean))];
  if (items.length > max || items.some(s => s.length > itemMax)) fail(`Use at most ${max} comma-separated entries of up to ${itemMax} characters.`);
  return items;
}
function ids(value, max) {
  const result = csv(value, max, 20);
  if (result.some(id => !/^\d{17,20}$/.test(id))) fail('Use comma-separated role or channel IDs.');
  return result;
}
function render(text, { guild, user, channel, args = '' }) {
  const bounded = String(args).slice(0, 500);
  const words = bounded.split(/\s+/);
  const values = {
    user: user ? `<@${user.id}>` : '', 'user.id': user?.id ?? '', 'user.name': user?.username ?? '',
    server: guild.name, 'server.count': String(guild.memberCount ?? ''), channel: channel ? `<#${channel.id}>` : '', args: bounded,
  };
  // Single pass: substituted arguments and names never become template instructions.
  return text.replace(/\{(user(?:\.id|\.name)?|server(?:\.count)?|channel|args|arg[1-9][0-9]?)\}/g,
    (token, key) => Object.hasOwn(values, key) ? values[key] : (words[Number(key.slice(3)) - 1] ?? '')).slice(0, 2000);
}
function matches(filter, m, text = '') {
  const content = m.content ?? '';
  switch (filter) {
    case 'all': return true;
    case 'links': return /https?:\/\/\S+/i.test(content);
    case 'invites': return /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i.test(content);
    case 'attachments': return Boolean(m.attachments?.size);
    case 'no-attachments': return !m.attachments?.size;
    case 'contains': return content.toLowerCase().includes(text.toLowerCase());
    case 'missing-text': return !content.toLowerCase().includes(text.toLowerCase());
    case 'bots': return Boolean(m.author?.bot);
    default: return false;
  }
}
async function respond(i, content) {
  const payload = { content: content.slice(0, 2000), allowedMentions: noMentions };
  return i.deferred || i.replied ? i.editReply(payload) : i.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

module.exports = { P, noMentions, fail, home, has, fresh, operator, admin, bot, target, name, template, csv, ids, render, matches, respond };
