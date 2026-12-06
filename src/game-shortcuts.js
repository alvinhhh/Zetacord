const shortcuts = {
  catch: ['creature', 'draw'],
  wa: ['collection', 'roll', 'pool', 'anime'],
  wg: ['collection', 'roll', 'pool', 'game'],
  fish: ['arcade', 'fish', 'location'],
  harvest: ['arcade', 'harvest'],
  farm: ['arcade', 'farm'],
  adventure: ['arcade', 'adventure', 'choice'],
  pet: ['arcade', 'pet'],
  starter: ['arcade', 'start'],
};

async function textCommand(message, context) {
  const prefix = context.config.client.prefix;
  if (!prefix || !message.content?.startsWith(prefix)) return false;
  const [first, ...args] = message.content.slice(prefix.length).trim().split(/\s+/);
  const key = first.toLowerCase();
  if (!Object.hasOwn(shortcuts, key)) return false;
  const [root, sub, option, fixed] = shortcuts[key];
  const command = context.commands.get(root);
  if (!command) return false;
  const raw = args.join(' ').toLowerCase();
  if (raw && (!option || fixed)) {
    await message.channel.send({
      content: 'Use ' + prefix + key + ' without arguments.',
      allowedMentions: { parse: [] },
    });
    return true;
  }
  const invocation = {
    id: message.id,
    guild: message.guild,
    guildId: message.guildId,
    channel: message.channel,
    channelId: message.channelId,
    user: message.author,
    member: message.member,
    memberPermissions: message.channel.permissionsFor(message.member),
    options: {
      getSubcommand: () => sub,
      getString: (name) => (name === option ? fixed || raw || null : null),
      getInteger: () => null,
    },
    reply(payload) {
      const { flags, ...body } = payload;
      return message.channel.send({ ...body, allowedMentions: { parse: [] } });
    },
  };
  try {
    await command.execute(invocation, context);
  } catch (error) {
    if (!error.expose) throw error;
    await message.channel.send({ content: error.message, allowedMentions: { parse: [] } });
  }
  return true;
}
module.exports = { commands: [], shortcuts, textCommand };
