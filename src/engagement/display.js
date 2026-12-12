'use strict';

// Shared Discord presentation helpers. A limit counts UTF-16 units, like Discord.
const segments = new Intl.Segmenter('en', { granularity: 'grapheme' });
const number = value => value.toLocaleString('en-US');
const relative = ms => `<t:${Math.ceil(ms / 1000)}:R>`;
const when = ms => `<t:${Math.ceil(ms / 1000)}:F> (${relative(ms)})`;

function clip(value, limit) {
  value = value.toWellFormed();
  if (value.length <= limit) return value;
  if (limit < 1) return '';
  let end = 0;
  for (const { index, segment } of segments.segment(value)) {
    if (index + segment.length >= limit) break;
    end = index + segment.length;
  }
  return value.slice(0, end) + '…';
}

// Escape untrusted text, including masked links, mentions and Discord timestamps.
// Keep any deliberate layout (newlines, lists, headings) in the caller.
function clean(value, limit = Infinity, multiline = false) {
  const source = String(value).replace(/[\u202a-\u202e\u2066-\u2069]/gu, '').trim();
  const plain = multiline ? source.replace(/\r\n?/gu, '\n') : source.replace(/\s+/gu, ' ');
  const escaped = plain.replace(/[\\`*_[\]~|>]/gu, '\\$&').replace(/[@<]/gu, '$&\u200b')
    .replace(/^( *)(#{1,3}|[-+]|[0-9]{1,9}\.)(?= )/gmu, '$1\\$2');
  return clip(escaped, limit).replace(/\\…$/u, '…');
}

function panel(context, title, description, fields = []) {
  const hex = context?.config?.client?.color;
  const color = /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : 0x5865f2;
  return { embeds: [{ color, title, ...(description ? { description } : {}), ...(fields.length ? { fields } : {}) }],
    allowedMentions: { parse: [] } };
}

module.exports = { number, relative, when, clip, clean, panel };
