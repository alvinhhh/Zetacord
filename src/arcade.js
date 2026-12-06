const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const store = require('./arcade/store');
const catalog = require('./arcade/catalog');
const careers = require('./arcade/careers');
const { items, crops, rods, locations, species, achievements } = catalog;
const choices = entries => Object.entries(entries).map(([value, item]) => ({ name: item.name, value }));
const itemName = id => items[id]?.name || (/^rod_[23]$/.test(id) ? rods[Number(id.slice(-1))].name : id);
const time = at => `<t:${Math.ceil(at / 1000)}:R>`;
const GUIDE = [
  '**Arcade guide**',
  '`/arcade start` gives a reed rod, three turnip seeds, and three pet food. Supplies are granted once per server.',
  '`fish` catches a fish every minute. Sell catches for server coins or feed them to a pet. New locations and rods unlock with arcade levels.',
  '`plant` uses a seed in one of three plots. Check `farm`, then `harvest` when ready. Crops stay ready until collected.',
  '`shop` lists seeds, pet food, and rods. Use the item ID with `buy`. Use `inventory` and `sell` for catches, crops, and ruins fragments.',
  '`adopt` a cat (60 coins), owl (80), or otter (80). `care` feeds or plays; `train` uses one pet food every 30 minutes. Healthy pets at training level 3 double catches and add an adventure supply.',
  '`adventure` starts a three-choice journey. Repeat it with a choice from the current scene. Choices expire after 20 minutes; new journeys open every 30 minutes.',
  '`jobs` shows careers. Choose with `job`, earn coins/XP with `shift`, and review an optional career-rank reset with `prestige`.',
  '`profile` and `achievements` show arcade progress. Arcade XP is separate from server chat XP. Coins use the server economy; no paid entry, wagering, or cash rewards.',
].join('\n');

function showAdventure(a) {
  if (!a) return 'No active adventure. Use `/arcade adventure` to start.';
  if (a.expired) return 'This adventure has expired. Use `/arcade adventure` to start again when its cooldown ends.';
  return `${a.text}\nSupplies: ${a.supplies} · Finds: ${a.finds} · Expires ${time(a.expiresAt)}\n` +
    `Use \`/arcade adventure choice:${a.choices[0]}\` or \`choice:${a.choices[1]}\`.`;
}
function resultText(r) {
  let text;
  switch (r.action) {
    case 'start': text = r.started ? 'Arcade started. Equipment: reed rod. Supplies: 3 turnip seeds and 3 pet food. Try `/arcade fish` or `/arcade plant`.' : 'You have already collected starter supplies. Use `/arcade profile` to check progress.'; break;
    case 'buy': text = `Bought ${r.quantity} × ${itemName(r.item)} for ${r.cost} server coins.`; break;
    case 'sell': text = `Sold ${r.quantity} × ${itemName(r.item)} for ${r.earned} server coins.`; break;
    case 'fish': text = `Caught ${r.quantity} × ${itemName(r.item)} at ${locations[r.location].name}. Next cast ${time(r.availableAt)}.`; break;
    case 'plant': text = `Planted ${itemName(r.crop)} in plot ${r.plot}. Ready ${time(r.readyAt)}.`; break;
    case 'harvest': text = `Harvested ${r.gathered.map(g => `${g.quantity} × ${itemName(g.item)} (plot ${g.plot})`).join(', ')}.`; break;
    case 'adopt': text = `Adopted a ${species[r.species].name.toLowerCase()} for ${r.cost} server coins. Use \`/arcade pet\` to check its needs.`; break;
    case 'care': text = `${r.activity === 'feed' ? `Fed one ${itemName(r.food).toLowerCase()}` : 'Played with your pet'}. Hunger: ${r.hunger}/100 (higher is better) · Mood: ${r.mood}/100.`; break;
    case 'train': text = `Pet training level: ${r.skill}/10. Used one pet food. Next training ${time(r.availableAt)}.`; break;
    case 'adventure': text = r.state === 'completed' ? `${r.journal.join('\n')}\nJourney complete: ${r.earned} server coins and ${r.quantity} ruins fragments. Next journey ${time(r.availableAt)}.` : `${r.event ? `${r.event}\n` : ''}${showAdventure(r.adventure)}`; break;
  }
  if (r.achievements.length) text += `\nAchievements: ${r.achievements.map(a => `${a.name} (+${a.coins} coins)`).join(', ')}.`;
  return `${text}\nServer coins: ${r.coins} · Arcade level ${r.level} · XP ${r.xp}`;
}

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

async function execute(i, context, action) {
  const reply = content => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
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
    if (action === 'profile') {
      const p = store.profile(db, guild, user, now);
      return reply(`**Arcade profile**\nLevel ${p.level} · XP ${p.xp}/${p.nextXP}\nServer coins: ${p.coins}\n` +
        `Rod: ${rods[p.rod].name} · Location: ${locations[p.fishing_location].name}\n` +
        `Catches: ${p.fish_caught} · Fish discovered: ${p.discoveries.length}/9\nHarvested plots: ${p.crops_harvested} · Adventures: ${p.adventures_completed}\n` +
        `Achievements: ${p.achievements.length}/${achievements.length}${p.started ? '' : '\nUse `/arcade start` to collect starter supplies.'}`);
    }
    if (action === 'inventory') {
      const rows = store.inventory(db, guild, user);
      return reply(`**Arcade inventory**\n${rows.length ? rows.map(r => `${r.item_id}: ${r.quantity} × ${r.name}${r.value ? ` · sell ${r.value} coins each` : ''}`).join('\n') : 'No arcade items. Use `/arcade start`.'}`);
    }
    if (action === 'shop') return reply(`**Arcade shop**\n${Object.entries(items).filter(([, v]) => v.price).map(([id, v]) => `${id}: ${v.price} coins · level ${v.level}`).join('\n')}\n` +
      `${[2, 3].map(tier => `rod_${tier}: ${rods[tier].price} coins · level ${rods[tier].level} · requires tier ${tier - 1}`).join('\n')}\nBuy with \`/arcade buy\`. Each crop needs one seed: turnip 10 min, berry 30 min, moonflower 2 hr.`);
    if (action === 'farm') return reply(`**Farm**\n${store.farm(db, guild, user, now).map(plot => `Plot ${plot.plot}: ${plot.crop ? `${itemName(plot.crop)} · ${plot.ready ? 'ready to harvest' : `ready ${time(plot.ready_at)}`}` : 'empty'}`).join('\n')}`);
    if (action === 'pet') {
      const p = store.pet(db, guild, user, now);
      return reply(p ? `**${species[p.species].name}**\nHunger: ${p.hunger}/100 (higher is better) · Mood: ${p.mood}/100\nTraining level: ${p.skill}/10\n` +
        'Hunger falls 5/hour; mood falls 3/hour. Pets stay with you at zero. Feed and play to restore needs.\nAt training level 3 and hunger/mood 40+, your pet doubles catches and adds an adventure supply.' : 'No pet. Adopt a cat for 60 coins, owl for 80, or otter for 80 with `/arcade adopt`.');
    }
    if (action === 'achievements') {
      const earned = new Set(store.profile(db, guild, user, now).achievements.map(a => a.achievement));
      const conditions = { first_catch: 'Catch a fish', green_thumb: 'Harvest 3 plots', companion: 'Adopt a pet', pet_trainer: 'Train a pet to level 3', trailblazer: 'Complete 3 adventures', collector: 'Discover 4 fish species', level_five: 'Reach arcade level 5' };
      return reply(`**Arcade achievements**\n${achievements.map(a => `${earned.has(a.id) ? 'Earned' : 'Open'} · ${a.name}: ${conditions[a.id]} · ${a.coins} coins`).join('\n')}`);
    }
    let args = {};
    if (action === 'buy' || action === 'sell') args = { item: i.options.getString('item', true), quantity: i.options.getInteger('quantity') ?? 1 };
    if (action === 'fish') args = { location: i.options.getString('location') };
    if (action === 'plant') args = { crop: i.options.getString('crop', true), plot: i.options.getInteger('plot', true) };
    if (action === 'adopt') args = { species: i.options.getString('species', true) };
    if (action === 'care') args = { activity: i.options.getString('activity', true), food: i.options.getString('food') ?? 'kibble' };
    if (action === 'adventure') args = { choice: i.options.getString('choice') };
    return reply(resultText(store.perform(db, { guild, user, interaction: i.id, action, args, now })));
  } catch (error) {
    if (error instanceof store.InputError) return reply(error.message);
    throw error;
  }
}

module.exports = { startGame: (i, context) => execute(i, context, 'start'), init: careers.init, commands: [{ data, execute }] };
