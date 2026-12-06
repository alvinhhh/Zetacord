const { Client, GatewayIntentBits: Intent, Partials } = require('discord.js');
const { loadConfig, requireSettings } = require('./src/config');
const { commands, features } = require('./src/catalog');
const { attach } = require('./src/events');

function buildClient(config) {
  const intents = [Intent.Guilds, Intent.GuildMembers, Intent.GuildMessages, Intent.GuildMessageReactions];
  if (config.client.prefix || config.channel.logs || config.category.tickets) intents.push(Intent.MessageContent);
  const client = new Client({
    intents,
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [], repliedUser: false },
  });
  attach(client, { client, commands, features, config });
  return client;
}

async function start() {
  const config = loadConfig();
  requireSettings(config);
  const client = buildClient(config);
  await client.login(config.client.token);
}
if (require.main === module) start().catch(error => {
  console.error(error.name === 'Error' ? error.message : `Connection failed (${error.code ?? error.name}).`);
  process.exitCode = 1;
});
module.exports = { buildClient };
