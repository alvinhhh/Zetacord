const { randomInt, randomBytes } = require('node:crypto');
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits, ChannelType, ComponentType, escapeMarkdown } = require('discord.js');
const ttt = require('./games/tictactoe');
const trivia = require('./games/trivia');
const daily = require('./games/daily');

const privateReply = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const seconds = interaction => Number.isFinite(interaction.createdTimestamp) ? Math.floor(interaction.createdTimestamp / 1000) : NaN;
async function canPost(i, users = [i.user.id]) {
  if (!i.guild || !i.channel || !i.channelId) return false;
  try {
    const channel = await i.guild.channels.fetch(i.channelId, { force: true });
    if (!channel || channel.guildId !== i.guildId || ![ChannelType.GuildText, ChannelType.GuildAnnouncement,
      ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(channel.type)) return false;
    if (channel.isThread() && (channel.locked || channel.archived)) return false;
    if (channel.isThread()) {
      const parent = await i.guild.channels.fetch(channel.parentId, { force: true });
      if (!parent || parent.guildId !== i.guildId) return false;
    }
    const permission = channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    if (!i.memberPermissions?.has([PermissionFlagsBits.ViewChannel, permission])) return false;
    for (const user of users) {
      const member = await i.guild.members.fetch({ user, force: true });
      const access = member && channel.permissionsFor(member);
      if (!member || member.id !== user || member.user.bot || !access?.has([PermissionFlagsBits.ViewChannel, permission])) return false;
      if (channel.type === ChannelType.PrivateThread && !access.has(PermissionFlagsBits.ManageThreads)) {
        const joined = await channel.members.fetch({ member: user, force: true });
        if (joined?.id !== user) return false;
      }
    }
    const me = await i.guild.members.fetchMe({ force: true });
    const botAccess = me && channel.permissionsFor(me);
    if (!me?.user.bot || !botAccess?.has([PermissionFlagsBits.ViewChannel, permission])) return false;
    if (channel.type === ChannelType.PrivateThread && !botAccess.has(PermissionFlagsBits.ManageThreads)) {
      if ((await channel.members.fetch({ member: me.id, force: true }))?.id !== me.id) return false;
    }
    return channel;
  } catch (error) {
    if ([10003, 10007, 50001, 50013].includes(error.code)) return false;
    throw error;
  }
}

const quiet = content => ({ content, allowedMentions: { parse: [] } });
async function publish(i, channel, payload, label) {
  let sent;
  try { sent = await channel.send({ ...payload, nonce: i.id, enforceNonce: true }); }
  catch { throw Object.assign(new Error('The public post could not be confirmed. Check this channel before retrying.'), { expose: true }); }
  const url = `https://discord.com/channels/${i.guildId}/${channel.id}/${sent.id}`;
  try { await i.editReply(quiet(`${label}: ${url}`)); }
  catch { throw Object.assign(new Error(`The post was delivered: ${url}. Its private confirmation could not be delivered.`), { expose: true }); }
}
function quick(data, result) {
  data.addBooleanOption(o => o.setName('share').setDescription('Post the result in this channel'));
  return { data, async execute(i) {
    const shared = i.options.getBoolean('share');
    const { content, error } = result(i);
    if (error) return i.reply(privateReply(error));
    const payload = { content, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
    if (!shared) return i.reply({ ...payload, flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds });
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const channel = await canPost(i);
    if (!channel) return i.editReply(quiet('You and the bot need permission to post in an active channel.'));
    return publish(i, channel, payload, 'Result');
  } };
}

const commands = [
  ...daily.commands,
  { data: ttt.data, async execute(i) {
    const opponent = i.options.getUser('opponent');
    if (!opponent || opponent.id === i.user.id || opponent.bot || !i.options.getMember('opponent')) {
      return i.reply(privateReply('Choose another person in this server.'));
    }
    const now = seconds(i);
    if (!Number.isSafeInteger(now) || now < 0) return i.reply(privateReply('This invitation is out of date. Start another with /tictactoe.'));
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const channel = await canPost(i, [i.user.id, opponent.id]);
    if (!channel) return i.editReply(quiet('Both players and the bot need permission to view and post in an active channel.'));
    return publish(i, channel, ttt.invite(i.user.id, opponent.id, now + 300), 'Invitation');
  } },
  { data: new SlashCommandBuilder().setName('trivia').setDescription('Play a private three-question quiz'),
    async execute(i) {
      const now = seconds(i);
      if (!Number.isSafeInteger(now) || now < 0) return i.reply(privateReply('This quiz is out of date. Start another with /trivia.'));
      const seed = randomBytes(6).toString('hex');
      await i.reply({ ...trivia.display(i.user.id, seed, now + 600, 0, 0), flags: MessageFlags.Ephemeral });
    } },
  quick(new SlashCommandBuilder().setName('coinflip').setDescription('Flip a coin'),
    () => ({ content: randomInt(2) ? 'Heads' : 'Tails' })),
  quick(new SlashCommandBuilder().setName('roll').setDescription('Roll dice')
    .addIntegerOption(o => o.setName('sides').setDescription('Sides per die (default 6)').setMinValue(2).setMaxValue(1000))
    .addIntegerOption(o => o.setName('count').setDescription('Number of dice (default 1)').setMinValue(1).setMaxValue(20)),
  i => {
    const sides = i.options.getInteger('sides') ?? 6;
    const count = i.options.getInteger('count') ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 20 || !Number.isInteger(sides) || sides < 2 || sides > 1000)
      return { error: 'Roll 1 to 20 dice with 2 to 1000 sides.' };
    const rolls = Array.from({ length: count }, () => randomInt(1, sides + 1));
    const total = rolls.reduce((a, b) => a + b, 0);
    const content = count === 1 ? `1d${sides} → **${total}**` : `${count}d${sides} → ${rolls.join(' + ')} = **${total}**`;
    return { content };
  }),
  quick(new SlashCommandBuilder().setName('choose').setDescription('Pick one option at random')
    .addStringOption(o => o.setName('choices').setDescription('Two to twenty comma-separated options')
      .setRequired(true).setMaxLength(800)), i => {
    const choices = [...new Set(i.options.getString('choices', true).split(',').map(s => s.trim()).filter(s => s.replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, '')))];
    if (choices.length < 2 || choices.length > 20) return { error: 'Enter 2 to 20 different options, separated by commas.' };
    return { content: escapeMarkdown(choices[randomInt(choices.length)], { maskedLink: true, heading: true, bulletedList: true, numberedList: true })
      .replace(/^( *)-#(?= )/gm, '$1\\-#') };
  }),
];

const wordle = require('./games/wordle');
const boardgame = require('./games/boardgame');
const cardGames = require('./games/cards');
const poker = require('./games/poker');
const party = require('./games/party');

const starters = new Map([
  ['trivia', commands.find(command => command.data.name === 'trivia').execute],
  ['tictactoe', commands.find(command => command.data.name === 'tictactoe').execute],
  ['daily', daily.commands[0].execute],
  ['wordle', wordle.startGame],
  ['connect4', boardgame.startGame('connect4')],
  ['battleship', boardgame.startGame('battleship')],
  ['blackjack', cardGames.startGame('blackjack')],
  ['uno', cardGames.startGame('uno')],
  ['poker', poker.startGame],
  ['mafia', party.startGame('mafia')],
  ['spyfall', party.startGame('spyfall')],
  ['arcade', require('./arcade').startGame],
  ['capsule', require('./creatures').startGame],
]);
const opponentGames = new Set(['tictactoe', 'connect4', 'battleship']);
commands.push({
  data: new SlashCommandBuilder().setName('game').setDescription('Start a game')
    .addSubcommand(sub => sub.setName('start').setDescription('Choose a game to start')
      .addStringOption(option => option.setName('game').setDescription('Game to play').setRequired(true)
        .addChoices(
          { name: 'Trivia', value: 'trivia' },
          { name: 'Tic-tac-toe', value: 'tictactoe' },
          { name: 'Daily word scramble', value: 'daily' },
          { name: 'Daily Wordle', value: 'wordle' },
          { name: 'Connect 4', value: 'connect4' },
          { name: 'Battleship', value: 'battleship' },
          { name: 'Multiplayer Blackjack', value: 'blackjack' },
          { name: 'Multiplayer Uno', value: 'uno' },
          { name: 'Texas Hold’em Poker', value: 'poker' },
          { name: 'Mafia / Werewolf', value: 'mafia' },
          { name: 'Spyfall', value: 'spyfall' },
          { name: 'Arcade starter supplies', value: 'arcade' },
          { name: 'Creature capsule', value: 'capsule' },
        ))
      .addUserOption(option => option.setName('opponent').setDescription('Player to invite for two-player games'))),
  async execute(i, context) {
    const game = i.options.getString('game', true);
    if (!starters.has(game)) return i.reply(privateReply('Choose a game from \`/game start\`. Try Trivia for a solo quiz or Tic-tac-toe with an opponent.'));
    const opponent = i.options.getUser('opponent');
    if (opponentGames.has(game) && (!opponent || opponent.bot || opponent.id === i.user.id))
      return i.reply(privateReply('Choose another server member in \`opponent\`. The invitation will appear in this channel.'));
    if (!opponentGames.has(game) && opponent)
      return i.reply(privateReply('Clear \`opponent\` and run \`/game start\` again. Only Tic-tac-toe, Connect 4 and Battleship take an opponent.'));
    return starters.get(game)(i, context);
  },
});

// The current Discord message holds the board or quiz round. Reading it again rejects stale clicks
// and lets outstanding games resume after a restart. Serialize updates to the same message.
const updating = new Set();
function offered(message, i, id = i.message?.id) {
  return Boolean(typeof message?.id === 'string' && message.id && message.id === id && message.author?.bot && message.author.id === i.client?.user?.id &&
    Array.isArray(message.components) && message.components.some(row => row?.type === ComponentType.ActionRow &&
      Array.isArray(row.components) && row.components.some(button => button?.type === ComponentType.Button &&
        button.customId === i.customId && !button.disabled)));
}
async function component(i) {
  if (typeof i.customId !== 'string') return false;
  const [kind, ...fields] = i.customId.split(':');
  if (kind !== 'ttt' && kind !== 'quiz') return false;
  if (!i.isButton?.() || i.componentType !== ComponentType.Button) return false;
  const engine = kind === 'ttt' ? ttt : trivia;
  const preflight = engine.move(i, fields, seconds(i));
  if (preflight.error) { await i.reply(privateReply(preflight.error)); return true; }
  if (!offered(i.message, i)) { await i.reply(privateReply('This control has expired. Use the current board.')); return true; }
  const id = i.message.id;
  if (updating.has(id)) {
    await i.reply(privateReply('A move is being processed. Try again in a moment.'));
    return true;
  }
  updating.add(id);
  let error;
  try {
    await i.deferUpdate();
    const message = await i.fetchReply();
    if (!offered(message, i, id)) error = 'This control has expired. Use the current board.';
    else {
      const next = engine.move(i, fields, seconds(i), message);
      if (next.error) error = next.error;
      else if (kind === 'ttt' && !await canPost(i, fields.slice(0, 2))) error = 'Both players and the bot need permission to view and post in an active channel.';
      else await i.editReply(next);
    }
  } finally {
    updating.delete(id);
  }
  // Nonmutating replies must not hold the board mutex while their callback is delivered.
  if (error) await i.followUp(privateReply(error));
  return true;
}

for (const command of commands) command.data.setDMPermission(false);
module.exports = { init: daily.init, commands, component };
