const { Client, GatewayIntentBits: Intent, Partials } = require('discord.js');
const { loadConfig, requireSettings } = require('./src/config');
const { commands, features, messageActions } = require('./src/catalog');
const { openState } = require('./src/state');
const { attach } = require('./src/events');

class ZetacordClient extends Client {
  destroy() {
    this.closing ??= this.closeResources();
    return this.closing;
  }
  async closeResources() {
    await this.stopTimers?.();
    try {
      await super.destroy();
    } finally {
      this.state?.close();
      this.state = null;
    }
  }
}

function buildClient(config, stateFile) {
  const intents = [
    Intent.Guilds,
    Intent.GuildMembers,
    Intent.GuildMessages,
    Intent.GuildMessageReactions,
    Intent.GuildVoiceStates,
    Intent.GuildInvites,
    Intent.GuildModeration,
    Intent.AutoModerationExecution,
  ];
  if (config.client.messageContent || config.client.prefix || config.channel.logs || config.category.tickets)
    intents.push(Intent.MessageContent);
  const client = new ZetacordClient({
    intents,
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
    allowedMentions: { parse: [], repliedUser: false },
  });
  client.state = openState(features, stateFile);
  client.stopTimers = attach(client, { client, commands, features, messageActions, config, db: client.state });
  return client;
}

function shutdownOnSignal(client, host = process, deadlineMs = 12_000) {
  let closing;
  const off = () => {
    host.off('SIGTERM', stop);
    host.off('SIGINT', stop);
  };
  function stop() {
    if (closing) return closing;
    const deadline = setTimeout(() => {
      console.error('Zetacord shutdown timed out while draining pending work.');
      host.exit(1);
    }, deadlineMs);
    deadline.unref();
    closing = client
      .destroy()
      .catch(() => {
        console.error('Zetacord shutdown failed.');
        host.exitCode = 1;
      })
      .finally(() => { clearTimeout(deadline); off(); });
    return closing;
  }
  host.on('SIGTERM', stop);
  host.on('SIGINT', stop);
  return off;
}

async function start() {
  const config = loadConfig();
  requireSettings(config);
  const client = buildClient(config);
  const removeSignals = shutdownOnSignal(client);
  try {
    await client.login(config.client.token);
  } catch (error) {
    removeSignals();
    await client.destroy();
    throw error;
  }
}
if (require.main === module)
  start().catch((error) => {
    console.error(
      error.name === 'Error' ? error.message : `Connection failed (${error.code ?? error.name}).`,
    );
    process.exitCode = 1;
  });
module.exports = { buildClient, shutdownOnSignal };
