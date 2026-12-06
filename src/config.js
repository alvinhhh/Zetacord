const fs = require('node:fs');
const path = require('node:path');
const defaults = require('../storage/config.example.json');

const configFile = path.join(__dirname, '../storage/config.json');
const snowflake = /^\d{17,20}$/;

function loadConfig(env = process.env, file = env.ZETACORD_CONFIG_FILE || configFile) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Check the JSON in ${file}.`);
    if (error.code !== 'ENOENT') throw new Error(`Cannot read configuration file ${file} (${error.code || 'read failed'}).`);
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved))
    throw new Error(`Configuration in ${file} must be a JSON object.`);
  const config = {};
  for (const [section, values] of Object.entries(defaults)) {
    if (saved[section] !== undefined && (!saved[section] || typeof saved[section] !== 'object' || Array.isArray(saved[section])))
      throw new Error(`Set ${section} to a JSON object in ${file}.`);
    config[section] = { ...values, ...saved[section] };
  }
  config.client.token = credential(env.DISCORD_TOKEN === '' || env.DISCORD_TOKEN === undefined ? config.client.token : env.DISCORD_TOKEN, 'DISCORD_TOKEN');
  config.client.applicationId = env.DISCORD_APPLICATION_ID ?? '';
  config.client.database = credential(env.MONGODB_URI === '' || env.MONGODB_URI === undefined ? config.client.database : env.MONGODB_URI, 'MONGODB_URI');
  config.server.id = env.DISCORD_GUILD_ID === '' || env.DISCORD_GUILD_ID === undefined ? config.server.id : env.DISCORD_GUILD_ID;
  if (!/^#[0-9a-f]{6}$/i.test(config.client.color)) config.client.color = defaults.client.color;

  const ids = {
    'server.id': config.server.id,
    'client.owner': config.client.owner,
    'client.applicationId': config.client.applicationId,
  };
  for (const section of ['channel', 'category', 'role']) {
    for (const [key, value] of Object.entries(config[section])) ids[`${section}.${key}`] = value;
  }
  for (const [key, value] of Object.entries(ids)) {
    if (value != null && value !== '' && (typeof value !== 'string' || !snowflake.test(value))) {
      throw new Error(`Set ${key} to a Discord ID in quotes.`);
    }
  }
  if (typeof config.client.prefix !== 'string') throw new Error('Set client.prefix to a string.');
  return config;
}

function credential(value, name) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new Error(`Set ${name} to a string.`);
  return value.trim();
}

function requireSettings(config, register = false) {
  const missing = [];
  if (!credential(config.client?.token, 'DISCORD_TOKEN')) missing.push('DISCORD_TOKEN');
  for (const [name, value] of [['DISCORD_GUILD_ID', config.server?.id], ...(register ? [['DISCORD_APPLICATION_ID', config.client?.applicationId]] : [])]) {
    if (value === undefined || value === null || value === '') missing.push(name);
    else if (typeof value !== 'string' || !snowflake.test(value)) throw new Error(`Set ${name} to a Discord ID in quotes.`);
  }
  if (missing.length) throw new Error(`Configure ${missing.join(', ')} before continuing.`);
}

module.exports = { loadConfig, requireSettings };
