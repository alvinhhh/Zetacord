const { REST, Routes } = require('discord.js');
const { loadConfig, requireSettings } = require('../src/config');
const { commands, messageActions } = require('../src/catalog');
const { leaves } = require('./command-list');

function commandSize(node) {
  const longest = field => Math.max(...[node[field], ...Object.values(node[field + '_localizations'] || {})]
    .map(value => value == null ? 0 : Array.from(String(value)).length));
  let size = longest('name') + longest('description') + longest('value');
  let optional = false;
  const names = new Set();
  for (const option of node.options || []) {
    if (names.has(option.name)) throw new Error('Duplicate option name: ' + label(option.name));
    names.add(option.name);
    if (optional && option.required) throw new Error('Required option follows an optional one: ' + label(option.name));
    if (option.type > 2 && !option.required) optional = true;
    size += commandSize(option);
  }
  for (const choice of node.choices || []) size += commandSize(choice);
  return size;
}
function label(value) { return String(value ?? 'unnamed').replace(/[^\p{L}\p{N}_ -]/gu, '?').slice(0, 32); }
function registrationPayload(registry, actions = new Map()) {
  if (registry.size > 100) throw new Error('Discord accepts at most 100 guild slash commands.');
  if (actions.size > 5) throw new Error('Discord accepts at most 5 guild message actions.');
  const serialize = (entries, message) => {
    const names = new Set();
    return Array.from(entries.values(), command => {
      let data;
      try { data = command.data.toJSON(); }
      catch { throw new Error(`${message ? 'Message action ' : '/'}${label(command.data?.name)}: command definition failed validation.`); }
      const name = label(data.name), display = message ? `Message action ${name}` : '/' + name;
      if (names.has(data.name)) throw new Error(`Duplicate ${message ? 'message action' : 'slash command'} name: ${name}.`);
      names.add(data.name);
      try {
        if (commandSize(data) > 8000) throw new Error('exceeds the Discord command size limit.');
      } catch (error) { throw new Error(display + ': ' + error.message); }
      return data;
    });
  };
  return [...serialize(registry, false), ...serialize(actions, true)];
}
function registrationError(error, payload = []) {
  const code = /^\d{1,10}$/.test(String(error.code ?? '')) ? String(error.code) : 'unknown';
  const summary = `Registration failed (${code}).`;
  if (code !== '50035') return summary;
  const hints = [], visited = new WeakSet();
  const fields = new Set(['options', 'choices', 'name', 'description', 'type', 'value', 'required', 'name_localizations', 'description_localizations', 'default_member_permissions', 'dm_permission', 'contexts', 'integration_types', 'min_value', 'max_value', 'min_length', 'max_length', 'channel_types', 'autocomplete', 'nsfw']);
  function walk(node, path = [], depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12 || hints.length >= 8 || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node._errors)) {
      const index = /^\d{1,5}$/.test(path[0] ?? '') ? Number(path[0]) : -1, command = payload[index];
      const name = command ? `${command.type === 3 ? 'Message action ' : '/'}${label(command.name)}` : index >= 0 ? `Command ${index + 1}` : 'Commands';
      const location = path.slice(index >= 0 ? 1 : 0).reduce((text, key) => /^\d{1,5}$/.test(key) ? `${text}[${key}]` : `${text}${text ? '.' : ''}${fields.has(key) ? key : 'field'}`, '');
      for (const issue of node._errors) {
        if (hints.length >= 8) break;
        const issueCode = /^[A-Z0-9_]{1,80}$/.test(issue?.code ?? '') ? issue.code : 'INVALID_FIELD';
        hints.push(`${name}${location ? ' ' + location : ''}: ${issueCode}`);
      }
    }
    for (const [key, child] of Object.entries(node)) if (key !== '_errors') walk(child, [...path, key], depth + 1);
  }
  walk(error.rawError?.errors);
  return hints.length ? summary + ' ' + hints.join('; ') : summary + ' Check command names, options and Discord command limits.';
}

async function register() {
  const payload = registrationPayload(commands, messageActions);
  const slash = payload.slice(0, commands.size);
  if (process.argv.includes('--dry-run')) {
    const count = slash.flatMap(command => leaves(command)).length;
    console.log(`Validated ${slash.length} server commands (${count} callable paths) and ${messageActions.size} message action.`);
    return;
  }
  const config = loadConfig();
  requireSettings(config, true);
  const rest = new REST({ version: '10' }).setToken(config.client.token);
  try {
    await rest.put(Routes.applicationGuildCommands(config.client.applicationId, config.server.id), { body: payload });
  } catch (error) { throw new Error(registrationError(error, payload)); }
  console.log(`Registered ${slash.length} slash commands and ${messageActions.size} message action in server ${config.server.id}.`);
}

if (require.main === module) register().catch(error => {
  console.error(error.name === 'Error' ? error.message : registrationError(error));
  process.exitCode = 1;
});
module.exports = { registrationPayload, registrationError };
