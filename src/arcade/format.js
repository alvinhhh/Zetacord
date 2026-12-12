'use strict';

const { PermissionFlagsBits: P } = require('discord.js');
const number = new Intl.NumberFormat('en-US').format;
const time = at => `<t:${Math.ceil(at / 1000)}:R>`;

// Always pair the meter with a number. Reserve a fully filled bar for completion.
function bar(value, goal, width = 10) {
  const filled = Math.floor(width * Math.max(0, Math.min(1, value / goal)));
  return '`' + '█'.repeat(filled) + '░'.repeat(width - filled) + '`';
}

// A public shortcut and every subsequent board update need the same text fallback.
function withoutEmbeds({ embeds, files, ...payload }) {
  const lines = [payload.content];
  for (const embed of embeds ?? []) {
    const data = embed.toJSON?.() ?? embed;
    lines.push(data.author?.name, data.title, data.description);
    for (const field of data.fields || []) lines.push(`**${field.name}** · ${field.value}`);
    lines.push(data.footer?.text);
  }
  return { ...payload, content: lines.filter(Boolean).join('\n').slice(0, 2000) };
}

function publicCard(payload, access) {
  if (!access || !payload.embeds?.length) return payload;
  if (!access.has(P.EmbedLinks)) return withoutEmbeds(payload);
  if (!payload.files?.length || access.has(P.AttachFiles)) return payload;
  const { files, ...body } = payload;
  body.embeds = body.embeds.map(embed => {
    const { image, ...text } = embed.toJSON?.() ?? embed;
    return text;
  });
  return body;
}

module.exports = { number, time, bar, publicCard };
