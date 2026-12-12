'use strict';
const { fail } = require('../automation/safety');
const { parseJSON, object, atField } = require('../automation/configuration');
const { clean, clip } = require('../engagement/display');
const events = ['message', 'message-edit', 'message-delete', 'member-join', 'member-leave', 'reaction-add', 'reaction-remove', 'voice-join', 'voice-leave', 'voice-move'];
const snowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
function text(value, max, label) { if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label} must contain 1–${max} characters.`); return value; }
function id(value, field) { if (!snowflake(value)) fail(`For \`${field}\`, put the 17–20 digit Discord ID in double quotes.`); return value; }
function idList(value, field) { if (!Array.isArray(value) || value.length > 10 || value.some(v => !snowflake(v))) fail(`Use an array of up to 10 quoted Discord IDs for \`conditions.${field}\`.`); return [...new Set(value)]; }
function embed(spec) {
  object(spec, ['title', 'description', 'color', 'fields', 'footer'], 'embed');
  const result = {};
  if (spec.title !== undefined) result.title = text(spec.title, 256, 'Title');
  if (spec.description !== undefined) result.description = text(spec.description, 4096, 'Description');
  if (spec.color !== undefined) { if (!Number.isInteger(spec.color) || spec.color < 0 || spec.color > 0xffffff) fail('Color must be an integer from 0 to 16777215.'); result.color = spec.color; }
  if (spec.footer !== undefined) { object(spec.footer, ['text'], 'footer'); result.footer = { text: text(spec.footer.text, 2048, 'Footer') }; }
  if (spec.fields !== undefined) {
    if (!Array.isArray(spec.fields) || spec.fields.length > 10) fail('Use at most 10 embed fields.');
    result.fields = spec.fields.map((field, index) => atField(`fields[${index}]`, () => {
      object(field, ['name', 'value', 'inline'], 'embed field');
      if (field.inline !== undefined && typeof field.inline !== 'boolean') fail('Field inline must be true or false.');
      return { name: text(field.name, 256, 'Field name'), value: text(field.value, 1024, 'Field value'), inline: field.inline ?? false };
    }));
  }
  if (!result.title && !result.description && !result.fields?.length) fail('Add an embed title, description or field.');
  if ((result.title?.length ?? 0) + (result.description?.length ?? 0) + (result.footer?.text.length ?? 0) + (result.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0) > 6000) fail('Embed text exceeds 6000 characters.');
  return result;
}
function workflow(spec) {
  object(spec, ['event', 'conditions', 'actions', 'cooldownSeconds'], 'workflow');
  if (!events.includes(spec.event)) fail(`Choose a workflow \`event\` from ${events.join(', ')}.`);
  const c = spec.conditions ?? {}; object(c, ['channels', 'roles', 'withoutRoles', 'contains', 'hasAttachment', 'emoji', 'messageId', 'minimumAccountAgeHours', 'maximumAccountAgeHours'], 'condition');
  const conditions = {};
  for (const key of ['channels', 'roles', 'withoutRoles']) if (c[key] !== undefined) conditions[key] = idList(c[key], key);
  if (conditions.channels?.length && spec.event.startsWith('member-')) fail('Member events have no source channel.');
  if (c.contains !== undefined) { if (!['message', 'message-edit', 'message-delete'].includes(spec.event)) fail('Text conditions require a message event.'); conditions.contains = text(c.contains, 200, 'Contains'); }
  if (c.hasAttachment !== undefined) { if (typeof c.hasAttachment !== 'boolean' || !spec.event.startsWith('message')) fail('Attachment conditions require a message event and a boolean.'); conditions.hasAttachment = c.hasAttachment; }
  for (const key of ['emoji', 'messageId']) if (c[key] !== undefined) {
    if (!spec.event.startsWith('reaction-')) fail('Emoji and message ID conditions require a reaction event.');
    conditions[key] = key === 'messageId' ? id(c[key], 'conditions.messageId') : text(c[key], 100, 'Emoji');
  }
  if (spec.event === 'member-leave' && (conditions.roles?.length || conditions.withoutRoles?.length)) fail('Role conditions are unavailable after a member leaves.');
  for (const key of ['minimumAccountAgeHours', 'maximumAccountAgeHours']) if (c[key] !== undefined) {
    if (!Number.isFinite(c[key]) || c[key] < 0 || c[key] > 876000) fail(`Set \`conditions.${key}\` to 0–876,000 hours.`); conditions[key] = c[key];
  }
  if (conditions.minimumAccountAgeHours > conditions.maximumAccountAgeHours) fail('Minimum account age exceeds maximum.');
  if (!Array.isArray(spec.actions) || !spec.actions.length || spec.actions.length > 3) fail('Use 1–3 workflow actions.');
  const actions = spec.actions.map((action, index) => atField(`actions[${index}]`, () => {
    object(action, ['type', 'channel', 'text', 'embed', 'role'], 'action');
    if (action.type === 'send') {
      if (action.role !== undefined || action.embed !== undefined) fail('Send actions accept channel and text.');
      return { type: 'send', channel: id(action.channel, 'channel'), text: text(action.text, 2000, 'Message text') };
    }
    if (action.type === 'embed') {
      if (action.role !== undefined || action.text !== undefined) fail('Embed actions accept channel and embed.');
      return { type: 'embed', channel: id(action.channel, 'channel'), embed: embed(action.embed) };
    }
    if (['role-add', 'role-remove'].includes(action.type)) {
      if (['member-leave', 'message-delete'].includes(spec.event)) fail('Role actions require a current member event.');
      if (action.channel !== undefined || action.text !== undefined || action.embed !== undefined) fail('Role actions accept a role ID.');
      return { type: action.type, role: id(action.role, 'role') };
    }
    fail('Set `type` to `send`, `embed`, `role-add` or `role-remove`.');
  }));
  const cooldownSeconds = spec.cooldownSeconds ?? 30;
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 5 || cooldownSeconds > 86400) fail('Set `cooldownSeconds` to a whole number from 5 to 86,400.');
  return { event: spec.event, conditions, actions, cooldownSeconds };
}
function parse(value, validate) { return validate(parseJSON(value, validate === embed ? 'Embed' : 'Workflow')); }
function render(template, event, max = 2000) {
  const values = { event: event.event, server: clean(event.guild.name), 'server.count': event.guild.memberCount ?? '',
    user: event.user ? `<@${event.user.id}>` : '', 'user.id': event.user?.id ?? '', 'user.name': clean(event.user?.username ?? ''),
    channel: event.channel ? `<#${event.channel.id}>` : '', 'channel.id': event.channel?.id ?? '',
    'message.id': event.messageId ?? '', 'message.content': clean(clip(event.content ?? '', 1000), 1000, true), emoji: event.emoji ?? '',
    'voice.before': event.beforeChannel ? `<#${event.beforeChannel.id}>` : '', 'voice.after': event.afterChannel ? `<#${event.afterChannel.id}>` : '' };
  return clip(template.replace(/\{([a-z.]+)\}/g, (token, key) => Object.hasOwn(values, key) ? String(values[key]) : token), max);
}
function renderEmbed(spec, event) {
  // Discord's combined text limit also applies after interpolation; share a fixed budget.
  let remaining = 6000;
  let parts = Number(Boolean(spec.title)) + Number(Boolean(spec.description)) + (spec.fields?.length ?? 0) * 2 + Number(Boolean(spec.footer));
  const part = (value, max) => {
    parts--;
    const rendered = render(value, event, Math.min(max, remaining - parts)) || '\u200b';
    remaining -= rendered.length; return rendered;
  };
  const result = {};
  if (spec.color !== undefined) result.color = spec.color;
  if (spec.title) result.title = part(spec.title, 256);
  if (spec.description) result.description = part(spec.description, 4096);
  if (spec.fields?.length) result.fields = spec.fields.map(f => ({ name: part(f.name, 256), value: part(f.value, 1024), inline: f.inline }));
  if (spec.footer) result.footer = { text: part(spec.footer.text, 2048) };
  return result;
}
module.exports = { events, embed, workflow, parse, render, renderEmbed };
