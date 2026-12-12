'use strict';

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

// Discord limits count UTF-16 units. Keep emoji and Markdown escape pairs intact.
function clip(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  if (limit < 1) return '';
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length >= limit) break;
    end = index + segment.length;
  }
  return text.slice(0, end).replace(/(?<!\\)((?:\\\\)*)\\$/u, '$1') + '…';
}

function plain(value, fallback = '') {
  const text = String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\r\n?/gu, '\n').trim();
  return /[^\s\p{Cf}]/u.test(text) ? text : fallback;
}

function escape(text) {
  return text.replace(/[\\`*_~|[\]>]/gu, '\\$&').replace(/[@<]/gu, '$&\u200b')
    .replace(/^([^\S\n]*)(#{1,3}|-#|[-+])(?=\s)/gmu, '$1\\$2')
    .replace(/^([^\S\n]*\d{1,9})\.(?=\s)/gmu, '$1\\.');
}

function label(value, limit, fallback = '') {
  return clip(escape(plain(value, fallback).replace(/\s+/gu, ' ')), limit);
}

function body(value, limit, fallback = '') {
  const text = plain(value, fallback);
  const escaped = escape(text);
  if (escaped.length <= limit) return escaped;
  // A valid form answer can exceed its field after escaping. A literal block
  // keeps the end of the answer visible even for punctuation-heavy submissions.
  if (text.length + 8 <= limit) return '```\n' + text.replace(/`(?=``)/gu, 'ˋ') + '\n```';
  return clip(escaped, limit);
}

function when(value) {
  if (value == null || value === '') return '';
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return '';
  const seconds = Math.floor(ms / 1000);
  return `<t:${seconds}:f> (<t:${seconds}:R>)`;
}

function duration(ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) return '';
  const parts = [];
  for (const [size, unit] of [[86_400_000, 'd'], [3_600_000, 'h'], [60_000, 'm']]) {
    if (ms >= size) parts.push(`${Math.floor(ms / size)}${unit}`);
    ms %= size;
  }
  if (ms) parts.push(`${ms / 1000}s`);
  return parts.join(' ');
}

module.exports = { clip, plain, label, body, when, duration };
