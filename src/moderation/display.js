'use strict';

const { EmbedBuilder } = require('discord.js');
const { body, duration, label, when } = require('../administration/display');

function identity(name, id, fallback = 'Unknown') {
  const shown = label(name, 120);
  if (!/^\d{17,20}$/.test(id ?? '')) return shown || fallback;
  return [shown !== id && shown, `\`${id}\``].filter(Boolean).join(' · ');
}

function caseID(record) {
  const id = String(record._id ?? '');
  return /^[a-f\d]{24}$/i.test(id) ? id : '';
}

function caseTitle(record) {
  const id = caseID(record);
  const action = record.type === 'Warn' ? 'Warning' : label(record.type, 80, 'Moderation record');
  return id ? `${action} · Case ${id}` : action;
}

function caseTime(record) {
  // Legacy records have only a calendar date, without a time or timezone.
  return when(record.createdAt) || label(record.date, 64, 'Date unavailable');
}

function historyField(record) {
  const header = [caseTime(record), duration(record.duration)].filter(Boolean).join(' · ');
  const moderator = identity(record.mod, record.moderatorID);
  const prefix = `${header}\n**Moderator** · ${moderator}\n**Reason** · `;
  return { name: caseTitle(record), value: prefix + body(record.reason, 1000 - prefix.length, 'No reason recorded.') };
}

function logEmbed(record) {
  const channel = Boolean(record.channelID);
  const embed = new EmbedBuilder().setTitle(caseTitle(record)).setColor(0x5865f2)
    .addFields(
      channel ? { name: 'Target channel', value: identity(record.channelName, record.channelID, 'Unknown channel'), inline: true } :
        { name: 'Target', value: identity(record.userName, record.userID), inline: true },
      { name: 'Moderator', value: identity(record.mod, record.moderatorID), inline: true },
      { name: 'Recorded', value: caseTime(record) },
    );
  const length = duration(record.duration);
  if (length) embed.addFields({ name: 'Duration', value: length });
  return embed.addFields({ name: 'Reason', value: body(record.reason, 1024, 'No reason recorded.') });
}

module.exports = { identity, caseID, historyField, logEmbed };
