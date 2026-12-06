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
    if (error.code !== 'ENOENT') throw new Error('Check the JSON in storage/config.json.');
  }
  const config = {};
  for (const [section, values] of Object.entries(defaults)) {
    config[section] = { ...values, ...saved[section] };
  }
  config.client.token = env.DISCORD_TOKEN || config.client.token || '';
  config.client.applicationId = env.DISCORD_APPLICATION_ID || '';
  config.client.database = env.MONGODB_URI || config.client.database || '';
  config.server.id = env.DISCORD_GUILD_ID || config.server.id;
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
    if (value && (typeof value !== 'string' || !snowflake.test(value))) {
      throw new Error(`Set ${key} to a Discord ID in quotes.`);
    }
  }
  if (typeof config.client.prefix !== 'string') throw new Error('Set client.prefix to a string.');
  return config;
}

function requireSettings(config, register = false) {
  const missing = [];
  if (!config.client.token) missing.push('DISCORD_TOKEN');
  if (!config.server.id) missing.push('DISCORD_GUILD_ID');
  if (register && !config.client.applicationId) missing.push('DISCORD_APPLICATION_ID');
  if (missing.length) throw new Error(`Configure ${missing.join(', ')} before continuing.`);
}

module.exports = { loadConfig, requireSettings };
