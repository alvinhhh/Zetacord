'use strict';

const { fail } = require('./safety');

function parseJSON(text, label) {
  if (typeof text !== 'string' || text.length > 6000) fail(`${label} JSON must fit within 6000 characters.`);
  try {
    return JSON.parse(text);
  } catch (error) {
    // SyntaxError may include part of the submitted configuration. Keep only
    // the location, never the input or the raw parser message.
    const position = /at position (\d+)/.exec(error.message)?.[1];
    const where = position ? ` near character ${Number(position) + 1}` : '';
    fail(`Invalid ${label.toLowerCase()} JSON${where}. Use double quotes and remove trailing commas or code fences.`);
  }
}

function object(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`Use a JSON object for ${label}.`);
  if (Object.keys(value).some(k => !keys.includes(k))) fail(`Unknown ${label} fields. Use only ${keys.map(k => `\`${k}\``).join(', ')}.`);
}

function atField(path, validate) {
  try { return validate(); }
  catch (error) {
    if (!error.expose) throw error;
    fail(`\`${path}\` · ${error.message}`);
  }
}

module.exports = { parseJSON, object, atField };
