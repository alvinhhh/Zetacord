const { SlashCommandBuilder, MessageFlags, ComponentType, PermissionFlagsBits } = require('discord.js');
const store = require('./arcade/store');
const catalog = require('./arcade/catalog');
const careers = require('./arcade/careers');
const view = require('./arcade/view');
const { publicCard } = require('./arcade/format');
const { items, crops, locations, species } = catalog;
const choices = entries => Object.entries(entries).map(([value, item]) => ({ name: item.name, value }));
const GUIDE = [
  '**Arcade guide**',
  '`/arcade start` gives a reed rod, three turnip seeds, and three pet food. Supplies are granted once per server.',
  '`fish` catches a fish every minute. Sell catches for server coins or feed them to a pet. New locations and rods unlock with arcade levels.',
  '`plant` uses a seed in one of three plots. Check `farm`, then `harvest` when ready. Crops stay ready until collected.',
  '`shop` lists seeds, pet food, and rods. Use the item ID with `buy`. Use `inventory` and `sell` for catches, crops, and ruins fragments.',
  '`adopt` a cat (60 coins), owl (80), or otter (80). `care` feeds or plays; `train` uses one pet food every 30 minutes. Healthy pets at training level 3 double catches and add an adventure supply.',
  '`adventure` starts a three-choice journey. Use the buttons or enter a choice. Each journey lasts 20 minutes and the next opens 30 minutes after you started.',
  '`jobs` shows careers. Choose with `job`, earn coins/XP with `shift`, and review an optional career-rank reset with `prestige`.',
  '`profile` and `achievements` show arcade progress. Arcade XP is separate from server chat XP. Coins use the server economy; no paid entry, wagering, or cash rewards.',
].join('\n');

const data = new SlashCommandBuilder().setName('arcade').setDescription('Fishing, farming, pets, adventures, and careers').setDMPermission(false)
  .addSubcommand(s => s.setName('guide').setDescription('Read commands and game rules'))
  .addSubcommand(s => s.setName('start').setDescription('Collect starter equipment and supplies once'))
  .addSubcommand(s => s.setName('profile').setDescription('View arcade progress and server coins'))
  .addSubcommand(s => s.setName('inventory').setDescription('View arcade items and sale values'))
  .addSubcommand(s => s.setName('shop').setDescription('View seeds, pet food, and equipment prices'))
  .addSubcommand(s => s.setName('buy').setDescription('Buy arcade supplies or upgrade your rod')
    .addStringOption(o => o.setName('item').setDescription('Shop item').setRequired(true).addChoices(
      ...choices(Object.fromEntries(Object.entries(items).filter(([, item]) => item.price))),
      { name: 'Willow rod (tier 2)', value: 'rod_2' }, { name: 'Tide rod (tier 3)', value: 'rod_3' }))
    .addIntegerOption(o => o.setName('quantity').setDescription('Quantity (default 1; rods require 1)').setMinValue(1).setMaxValue(100)))
  .addSubcommand(s => s.setName('sell').setDescription('Sell catches, crops, or ruins fragments for server coins')
    .addStringOption(o => o.setName('item').setDescription('Inventory item').setRequired(true)
      .addChoices(...choices(Object.fromEntries(Object.entries(items).filter(([, item]) => item.value)))))
    .addIntegerOption(o => o.setName('quantity').setDescription('Quantity (default 1)').setMinValue(1).setMaxValue(store.LIMIT)))
  .addSubcommand(s => s.setName('fish').setDescription('Cast a rod; one catch per minute')
    .addStringOption(o => o.setName('location').setDescription('Fishing location (default: last used)').addChoices(...choices(locations))))
  .addSubcommand(s => s.setName('farm').setDescription('View three plots and harvest times'))
  .addSubcommand(s => s.setName('plant').setDescription('Plant a seed in an empty plot')
    .addStringOption(o => o.setName('crop').setDescription('Crop').setRequired(true).addChoices(...Object.keys(crops).map(value => ({ name: items[value].name, value }))))
    .addIntegerOption(o => o.setName('plot').setDescription('Plot number').setRequired(true).setMinValue(1).setMaxValue(3)))
  .addSubcommand(s => s.setName('harvest').setDescription('Collect all ready crops'))
  .addSubcommand(s => s.setName('adopt').setDescription('Adopt one pet in this server')
    .addStringOption(o => o.setName('species').setDescription('Pet species').setRequired(true).addChoices(...choices(species))))
  .addSubcommand(s => s.setName('pet').setDescription('View pet needs, training, and bonuses'))
  .addSubcommand(s => s.setName('care').setDescription('Feed or play with your pet')
    .addStringOption(o => o.setName('activity').setDescription('Care action').setRequired(true).addChoices({ name: 'Feed', value: 'feed' }, { name: 'Play', value: 'play' }))
    .addStringOption(o => o.setName('food').setDescription('Food to consume when feeding (default: pet food)')
      .addChoices(...choices(Object.fromEntries(Object.entries(items).filter(([, item]) => item.food))))))
  .addSubcommand(s => s.setName('train').setDescription('Train with one pet food; 30 minute cooldown'))
  .addSubcommand(s => s.setName('adventure').setDescription('Start or continue a three-stage adventure')
    .addStringOption(o => o.setName('choice').setDescription('Choice from the current scene (omit to view or start)')
      .addChoices(...catalog.scenes.flatMap(scene => scene.choices).map(value => ({ name: value, value })))))
  .addSubcommand(s => s.setName('achievements').setDescription('View arcade achievements and coin rewards'))
  .addSubcommand(s => s.setName('jobs').setDescription('View careers, advancement, and prestige rules'))
  .addSubcommand(s => s.setName('job').setDescription('Choose a career; keeps progress and shift cooldown')
    .addStringOption(o => o.setName('career').setDescription('Career').setRequired(true).addChoices(...choices(careers.jobs))))
  .addSubcommand(s => s.setName('shift').setDescription('Work a career shift; one every 30 minutes'))
  .addSubcommand(s => s.setName('prestige').setDescription('Review optional career prestige, then explicitly confirm')
    .addStringOption(o => o.setName('confirm').setDescription('Confirmation token from the prestige preview').setMinLength(24).setMaxLength(24)));

const privateOptions = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };

async function execute(i, context, action) {
  const reply = payload => i.reply({ ...(typeof payload === 'string' ? { content: payload } : payload), ...privateOptions });
  if (!i.guildId) return reply('Arcade games are available in servers.');
  action ??= i.options.getSubcommand();
  const db = context.db, guild = i.guildId, user = i.user.id, now = Date.now();
  try {
    if (action === 'guide') return reply(GUIDE);
    if (action === 'jobs') return reply(careers.describe(db, guild, user));
    if (['job', 'shift', 'prestige'].includes(action)) {
      const token = action === 'prestige' ? i.options.getString('confirm') : null;
      const kind = action === 'job' ? 'choose' : action === 'shift' ? 'shift' : token === null ? 'preview' : 'prestige';
      const args = kind === 'choose' ? { career: i.options.getString('career', true) } : kind === 'shift' ? {} : { channel: i.channelId, ...(kind === 'prestige' ? { token } : {}) };
      return reply(careers.text(careers.perform(db, { guild, user, interaction: i.id, action: kind, args, now })));
    }
    if (action === 'profile') return reply(view.profile(store.profile(db, guild, user, now), now));
    if (action === 'inventory') return reply(view.inventory(store.inventory(db, guild, user), store.profile(db, guild, user, now)));
    if (action === 'shop') return reply(view.shop(store.profile(db, guild, user, now)));
    if (action === 'farm') return reply(view.farm(store.farm(db, guild, user, now), now));
    if (action === 'pet') {
      const p = store.pet(db, guild, user, now);
      const kibble = p && store.inventory(db, guild, user).find(row => row.item_id === 'kibble')?.quantity;
      return reply(view.pet(p && { ...p, kibble: kibble ?? 0, at: now }, null, i.publicShortcut));
    }
    if (action === 'achievements') return reply(view.badges(store.profile(db, guild, user, now)));
    let args = {};
    if (action === 'buy' || action === 'sell') args = { item: i.options.getString('item', true), quantity: i.options.getInteger('quantity') ?? 1 };
    if (action === 'fish') args = { location: i.options.getString('location') };
    if (action === 'plant') args = { crop: i.options.getString('crop', true), plot: i.options.getInteger('plot', true) };
    if (action === 'adopt') args = { species: i.options.getString('species', true) };
    if (action === 'care') args = { activity: i.options.getString('activity', true), food: i.options.getString('food') ?? 'kibble' };
    if (action === 'adventure') args = { choice: i.options.getString('choice') };
    return reply(view.result(store.perform(db, { guild, user, interaction: i.id, action, args, now }), guild, user, i.publicShortcut));
  } catch (error) {
    if (error instanceof store.InputError) {
      if (i.publicShortcut && /balance|maximum|cap|full|stack|inventory|limit/i.test(error.message)) {
        return reply('That action could not be completed right now. Run the slash command privately for details.');
      }
      return reply(error.message);
    }
    throw error;
  }
}

async function component(i, context) {
  if (!i.customId?.startsWith('arcade:trail:')) return false;
  const reject = async content => { await i.reply({ content, ...privateOptions }); return true; };
  const fields = /^arcade:trail:(\d{17,20}):(\d{17,20}):(\d{1,16}):([0-2]):([a-z]+)$/.exec(i.customId);
  if (!fields || fields[1] !== i.guildId || i.guildId !== context.config.server.id || !i.isButton?.() ||
      i.componentType !== ComponentType.Button || i.user.bot) return reject('Invalid adventure control. Open /arcade adventure.');
  const [, guild, user, start, step, choice] = fields;
  if (i.user.id !== user) return reject('Only the player who started this journey can choose. Start yours with /arcade adventure.');
  const offered = i.message?.author?.bot && i.message.author.id === i.client?.user?.id &&
    i.message.channelId === i.channelId && i.message.components?.some(row => row.type === ComponentType.ActionRow &&
      row.components.some(button => button.type === ComponentType.Button && !button.disabled && button.customId === i.customId));
  if (!offered) return reject('This choice is unavailable. Open /arcade adventure for the current scene.');
  // Prefix games update a public post. Slash games keep their original private visibility.
  const isPublic = !i.message.flags?.has(MessageFlags.Ephemeral);
  if (isPublic &&
      !i.memberPermissions?.has(i.channel?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages))
    return reject('You need permission to post here. Continue privately with /arcade adventure.');
  const args = { choice, startedAt: Number(start), stage: Number(step) };
  const now = Date.now();
  try {
    const result = store.perform(context.db, { guild, user, interaction: i.id, action: 'adventure', args, now });
    // An old delivery retry must not replace a newer scene with an earlier receipt.
    if (result.adventure) {
      const current = store.adventure(context.db, guild, user, now);
      if (!current || current.expired || current.startedAt !== args.startedAt || current.stage !== result.adventure.stage)
        return reject('This scene has changed. Open /arcade adventure for the current choices.');
    }
    const response = view.result(result, guild, user, isPublic);
    const payload = isPublic ? publicCard(response, i.appPermissions) : response;
    await i.update({ embeds: [], ...payload, allowedMentions: { parse: [] } });
    return true;
  } catch (error) {
    if (error instanceof store.InputError) {
      if (isPublic && /expired/i.test(error.message)) {
        await i.update({ content: error.message, embeds: [], components: [], allowedMentions: { parse: [] } });
        return true;
      }
      return reject(error.message);
    }
    throw error;
  }
}

module.exports = { component, startGame: (i, context) => execute(i, context, 'start'), init: careers.init, commands: [{ data, execute }] };
