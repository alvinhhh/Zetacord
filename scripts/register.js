const { REST, Routes } = require('discord.js');
const { loadConfig, requireSettings } = require('../src/config');
const { commands } = require('../src/catalog');
const { leaves } = require('./command-list');

async function register() {
  const payload = Array.from(commands.values(), command => command.data.toJSON());
  if (process.argv.includes('--dry-run')) {
    console.log(`Validated ${payload.length} server commands (${payload.flatMap(command=>leaves(command)).length} callable paths).`);
    return;
  }
  const config = loadConfig();
  requireSettings(config, true);
  const rest = new REST({ version: '10' }).setToken(config.client.token);
  await rest.put(Routes.applicationGuildCommands(config.client.applicationId, config.server.id), { body: payload });
  console.log(`Registered ${payload.length} commands in server ${config.server.id}.`);
}

register().catch(error => {
  console.error(error.name === 'Error' ? error.message : `Registration failed (${error.code ?? error.name}).`);
  process.exitCode = 1;
});
