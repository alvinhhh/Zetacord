const { randomInt, randomBytes } = require('node:crypto');
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits, escapeMarkdown } = require('discord.js');
const ttt = require('./games/tictactoe');
const trivia = require('./games/trivia');
const daily = require('./games/daily');

const privateReply = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const seconds = interaction => Math.floor(interaction.createdTimestamp / 1000);
function canPost(i) {
  const permission = i.channel?.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  return i.memberPermissions.has(permission);
}

function quick(data, result) {
  data.addBooleanOption(o => o.setName('share').setDescription('Post the result in this channel'));
  return { data, async execute(i) {
    const shared = i.options.getBoolean('share');
    if (shared && !canPost(i)) return i.reply(privateReply('You need permission to post in this channel.'));
    const { content, error } = result(i);
    if (error) return i.reply(privateReply(error));
    await i.reply({ content, allowedMentions: { parse: [] },
      flags: shared ? MessageFlags.SuppressEmbeds : MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds });
  } };
}

const commands = [
  ...daily.commands,
  { data: ttt.data, async execute(i) {
    const opponent = i.options.getUser('opponent', true);
    if (opponent.id === i.user.id || opponent.bot || !i.options.getMember('opponent')) {
      return i.reply(privateReply('Choose another person in this server.'));
    }
    if (!canPost(i)) return i.reply(privateReply('You need permission to post in this channel.'));
    await i.reply(ttt.invite(i.user.id, opponent.id, seconds(i) + 300));
  } },
  { data: new SlashCommandBuilder().setName('trivia').setDescription('Play a private three-question quiz'),
    async execute(i) {
      const seed = randomBytes(6).toString('hex');
      await i.reply({ ...trivia.display(i.user.id, seed, seconds(i) + 600, 0, 0), flags: MessageFlags.Ephemeral });
    } },
  quick(new SlashCommandBuilder().setName('coinflip').setDescription('Flip a coin'),
    () => ({ content: randomInt(2) ? 'Heads' : 'Tails' })),
  quick(new SlashCommandBuilder().setName('roll').setDescription('Roll dice')
    .addIntegerOption(o => o.setName('sides').setDescription('Sides per die (default 6)').setMinValue(2).setMaxValue(1000))
    .addIntegerOption(o => o.setName('count').setDescription('Number of dice (default 1)').setMinValue(1).setMaxValue(20)),
  i => {
    const sides = i.options.getInteger('sides') ?? 6;
    const count = i.options.getInteger('count') ?? 1;
    const rolls = Array.from({ length: count }, () => randomInt(1, sides + 1));
    const total = rolls.reduce((a, b) => a + b, 0);
    const content = count === 1 ? `1d${sides} → **${total}**` : `${count}d${sides} → ${rolls.join(' + ')} = **${total}**`;
    return { content };
  }),
  quick(new SlashCommandBuilder().setName('choose').setDescription('Pick one option at random')
    .addStringOption(o => o.setName('choices').setDescription('Two to twenty comma-separated options')
      .setRequired(true).setMaxLength(800)), i => {
    const choices = [...new Set(i.options.getString('choices', true).split(',').map(s => s.trim()).filter(Boolean))];
    if (choices.length < 2 || choices.length > 20) return { error: 'Enter 2 to 20 different options, separated by commas.' };
    return { content: escapeMarkdown(choices[randomInt(choices.length)]) };
  }),
];

// The current Discord message holds the board or quiz round. Reading it again rejects stale clicks
// and lets outstanding games resume after a restart. Serialize updates to the same message.
const updating = new Set();
async function component(i) {
  const [kind, ...fields] = i.customId.split(':');
  if (kind !== 'ttt' && kind !== 'quiz') return false;
  const id = i.message.id;
  if (updating.has(id)) {
    await i.reply(privateReply('A move is being processed. Try again in a moment.'));
    return true;
  }
  updating.add(id);
  try {
    await i.deferUpdate();
    const message = await i.fetchReply();
    const offered = message.author.id === i.client.user.id && message.components.some(row =>
      row.components.some(button => button.customId === i.customId && !button.disabled));
    if (!offered) {
      await i.followUp(privateReply('This control has expired. Use the current board.'));
      return true;
    }
    const next = (kind === 'ttt' ? ttt : trivia).move(i, fields, seconds(i));
    if (next.error) await i.followUp(privateReply(next.error));
    else await i.editReply(next);
  } finally {
    updating.delete(id);
  }
  return true;
}

module.exports = { commands, component };
