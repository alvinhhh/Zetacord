const { locations, scenes } = require('./arcade/catalog');
const { publicCard } = require('./arcade/format');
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

function publicPost(message, payload) {
  const { flags, ...body } = payload;
  const me = message.guild?.members?.me;
  const access = me && message.channel.permissionsFor(me);
  return message.channel.send({ ...publicCard(body, access), nonce: message.id, enforceNonce: true, allowedMentions: { parse: [] } });
}

async function textCommand(message, context) {
  const prefix = context.config.client.prefix;
  if (!prefix || !message.content?.startsWith(prefix)) return false;
  const [first, ...args] = message.content.slice(prefix.length).trim().split(/\s+/);
  const key = first.toLowerCase();
  if (!Object.hasOwn(shortcuts, key)) return false;
  const [root, sub, option, fixed] = shortcuts[key];
  const command = context.commands.get(root);
  if (!command) return false;
  let raw = args.join(' ').toLowerCase();
  const usage = async content => {
    await publicPost(message, { content });
    return true;
  };
  if (raw && (!option || fixed)) {
    const route = `/${root} ${sub}${fixed ? ` ${option}:${fixed}` : ''}`;
    return usage(`Use \`${prefix}${key}\` without arguments. Slash command · \`${route}\``);
  }
  if (raw && key === 'fish') {
    const spot = Object.entries(locations).find(([id, location]) => raw === id || raw === location.name.toLowerCase());
    if (!spot) return usage(`Choose ${Object.keys(locations).join(', ')}. Example · \`${prefix}fish pond\`\n\`${prefix}fish\` reuses your last spot.`);
    raw = spot[0];
  }
  if (raw && key === 'adventure' && !scenes.some(scene => scene.choices.includes(raw))) {
    return usage(`Use \`${prefix}adventure\` to see the current routes. Choose a button or type \`${prefix}adventure <choice>\`.`);
  }
  const invocation = {
    publicShortcut: true,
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
      return publicPost(message, payload);
    },
  };
  try {
    await command.execute(invocation, context);
  } catch (error) {
    if (!error.expose) throw error;
    await publicPost(message, { content: error.message });
  }
  return true;
}
module.exports = { commands: [], shortcuts, textCommand };
