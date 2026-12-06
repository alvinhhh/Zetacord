const { REST, Routes } = require('discord.js');
const { loadConfig, requireSettings } = require('../src/config');
const { commands, messageActions } = require('../src/catalog');
const { leaves } = require('./command-list');

function commandSize(node) {
  const longest = field => Math.max(...[node[field], ...Object.values(node[field + '_localizations'] || {})]
    .map(value => value == null ? 0 : Array.from(String(value)).length));
  let size = longest('name') + longest('description') + longest('value');
  let optional = false;
  for (const option of node.options || []) {
    if (optional && option.required) throw new Error('Required option follows an optional one: ' + option.name);
    if (option.type > 2 && !option.required) optional = true;
    size += commandSize(option);
  }
  for (const choice of node.choices || []) size += commandSize(choice);
  return size;
}

function registrationPayload(registry) {
  if (registry.size > 100) throw new Error('Discord accepts at most 100 guild slash commands.');
  return Array.from(registry.values(), command => {
    const data = command.data.toJSON();
    if (commandSize(data) > 8000) throw new Error('/' + data.name + ' exceeds the Discord command size limit.');
    return data;
  });
}

async function register() {
  const payload = registrationPayload(commands);
  const actions = Array.from(messageActions.values(), action => action.data.toJSON());
  if (process.argv.includes('--dry-run')) {
    const count = payload.flatMap(command => leaves(command)).length;
    console.log(`Validated ${payload.length} server commands (${count} callable paths) and ${actions.length} message action.`);
    return;
  }
  const config = loadConfig();
  requireSettings(config, true);
  const rest = new REST({ version: '10' }).setToken(config.client.token);
  await rest.put(Routes.applicationGuildCommands(config.client.applicationId, config.server.id), { body: [...payload, ...actions] });
  console.log(`Registered ${payload.length} slash commands and ${actions.length} message action in server ${config.server.id}.`);
}

if (require.main === module) register().catch(error => {
  console.error(error.name === 'Error' ? error.message : `Registration failed (${error.code ?? error.name}).`);
  process.exitCode = 1;
});
module.exports = { registrationPayload };
