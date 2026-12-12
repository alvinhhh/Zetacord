'use strict';
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { MAX } = require('../engagement/store');
const { MINUTE, items, crops, rods, locations, species, scenes, achievements } = require('./catalog');
const { number, bar, time } = require('./format');

const itemName = id => items[id]?.name ?? rods[Number(id.slice(-1))]?.name ?? id;
const fish = Object.values(locations).flatMap(spot => spot.fish.map(([id]) => id));
const colors = { water: 0x2387ae, farm: 0x388557, pet: 0xcf7635, trail: 0x7361ae, gold: 0xc68a21 };
const card = (content, color, fields) => ({ content, embeds: [{ color, fields }] });

function progress(p) {
  const base = 100 * (p.level - 1) ** 2;
  const goal = Math.min(MAX, 100 * p.level ** 2);
  const target = goal === MAX ? 'XP cap' : `level ${number(p.level + 1)}`;
  return `Level ${number(p.level)} · ${number(p.xp)} XP${p.xpGain ? ` (+${p.xpGain})` : ''} · ${number(p.coins)} server coins\n` +
    `${bar(p.xp - base, goal - base)} ${p.xp === MAX ? 'XP cap reached' : `${number(goal - p.xp)} XP to ${target}`}`;
}
function unlock(p) {
  const nextRod = rods[p.rod + 1];
  if (nextRod && nextRod.level <= p.level)
    return `Upgrade to the ${nextRod.name} for ${nextRod.price} coins with \`/arcade buy\`.${p.rod === 1 ? ' Required for Moon coast at level 4.' : ''}`;
  const upgrades = [...Object.values(locations), ...Object.values(items).filter(item => item.price), ...Object.values(rods)]
    .filter(entry => entry.level > p.level).sort((a, b) => a.level - b.level);
  if (!upgrades.length) return 'All fishing spots, rods and crops unlocked.';
  const level = upgrades[0].level;
  const names = upgrades.filter(entry => entry.level === level).map(entry =>
    entry.rod > 1 ? `${entry.name} (requires ${rods[entry.rod].name})` : entry.name);
  return `Level ${level} unlocks ${names.join(' and ')}.`;
}
function profile(p, now) {
  const nextCast = p.last_fish === null ? 0 : p.last_fish + MINUTE;
  return card(`**Arcade profile**\n${progress(p)}`, colors.water, [
    { name: `${rods[p.rod].name} · ${locations[p.fishing_location].name}`,
      value: `${number(p.fish_caught)} caught · ${p.discoveries.length}/${fish.length} species\n${nextCast <= now ? 'Ready to cast with \`/arcade fish\`' : `Next cast ${time(nextCast)}`}` },
    { name: 'Activity', value: `${number(p.crops_harvested)} plots harvested · ${number(p.adventures_completed)} journeys · ${p.achievements.length}/${achievements.length} achievements` },
    { name: 'Next step', value: p.started ? unlock(p) : 'Use \`/arcade start\` for a rod, seeds and pet food.' },
  ]);
}

function inventory(rows, p) {
  const value = rows.reduce((sum, row) => sum + (row.value || 0) * row.quantity, 0);
  const fields = [];
  for (const [name, group] of [['Fish', rows.filter(r => fish.includes(r.item_id))],
    ['Crops and finds', rows.filter(r => r.value && !fish.includes(r.item_id))], ['Supplies', rows.filter(r => !r.value)]]) {
    if (group.length) fields.push({ name, value: group.map(r =>
      `**${number(r.quantity)} × ${r.name}** · \`${r.item_id}\`${r.value ? ` · ${r.value} each · ${number(r.quantity * r.value)} coins` : ''}`).join('\n') });
  }
  const hint = !p.started && !rows.length ? 'Collect starter supplies with \`/arcade start\`.' :
    value ? 'Sell with \`/arcade sell\` or list a stack with \`/market sell\`.' :
      'Cast with \`/arcade fish\` or harvest crops to get items you can sell.';
  fields.push({ name: 'Next step', value: `${hint}\n${unlock(p)}` });
  return card(`**Arcade inventory** · ${rows.length ? `${number(value)} coins in sale value` : 'Empty'}`, colors.gold, fields);
}

function shop(p) {
  const status = item => p.level < item.level ? `Level ${item.level}` :
    p.coins < item.price ? `${item.price - p.coins} coins short` : 'Available';
  const supplies = Object.entries(items).filter(([, item]) => item.price).map(([id, item]) => {
    const crop = Object.values(crops).find(entry => entry.seed === id);
    const benefit = crop ? `${crop.yield} crops in ${crop.duration / MINUTE} min` : 'Feed or train';
    return `**${item.name}** · ${item.price} coins · ${status(item)}\n\`${id}\` · ${benefit}`;
  });
  const equipment = [2, 3].map(tier => {
    const rod = rods[tier];
    const state = tier <= p.rod ? 'Owned' : tier > p.rod + 1 ? `Level ${rod.level} + ${rods[tier - 1].name}` : status(rod);
    return `**${rod.name}** · ${rod.price} coins · ${state} · \`rod_${tier}\``;
  });
  return card(`**Arcade shop** · ${number(p.coins)} coins · Level ${number(p.level)}`, colors.gold, [
    { name: 'Supplies · price per item', value: supplies.join('\n') },
    { name: 'Rods · higher chance of rare fish', value: equipment.join('\n') },
    { name: 'Buy with /arcade buy', value: unlock(p) },
  ]);
}

function farm(plots, now) {
  const ready = plots.filter(plot => plot.ready);
  const empty = plots.find(plot => !plot.crop);
  const fields = plots.map(plot => {
    if (!plot.crop) return { name: `Plot ${plot.plot} · Empty`, value: 'Plant one seed with \`/arcade plant\`.' };
    const growth = Math.max(0, Math.min(1, (now - plot.planted_at) / (plot.ready_at - plot.planted_at)));
    const state = plot.ready ? 'Ready to harvest' : `Ready ${time(plot.ready_at)}`;
    return { name: `Plot ${plot.plot} · ${items[plot.crop].name} × ${crops[plot.crop].yield}`,
      value: `${bar(growth, 1)} ${Math.floor(growth * 100)}% · ${state}` };
  });
  const hint = ready.length ? 'Collect all ripe crops with \`/arcade harvest\`.' :
    empty ? `Use \`/arcade plant\` and choose plot ${empty.plot}.` : 'Ripe crops stay until harvested.';
  return card(`**Farm** · ${ready.length}/${plots.length} ready\n${hint}`, colors.farm, fields);
}

function pet(p, heading, isPublic = false) {
  if (!p) return { content: '**No pet yet** · Choose one with \`/arcade adopt\`.\n' +
    Object.values(species).map(s => `${s.name} · ${s.price} coins`).join('\n') };
  const healthy = p.hunger >= 40 && p.mood >= 40;
  const play = p.play_at === null ? 0 : p.play_at + 10 * MINUTE;
  const train = p.train_at === null ? 0 : p.train_at + 30 * MINUTE;
  const bonus = p.skill < 3 ? 'Reach training level 3 with both needs at 40+ for double catches and one extra adventure supply.' :
    healthy ? 'Active · Double catches and one extra adventure supply.' : 'Paused · Restore both needs to 40+ for double catches and one extra adventure supply.';
  const actions = [];
  if (p.hunger < 40) actions.push('Feed with \`/arcade care activity:feed\`. Fish and harvested crops work too.');
  if (p.mood < 40) actions.push(play > p.at ? `Play again ${time(play)}.` : 'Play with \`/arcade care activity:play\`.');
  if (p.skill === 10) actions.push('Training complete.');
  else {
    if (train > p.at) actions.push(`Next training ${time(train)}.`);
    if (isPublic && healthy && train <= p.at) actions.push('Use \`/arcade train\` with 1 pet food.');
    if (!isPublic && !p.kibble) actions.push('Buy pet food for 8 coins with \`/arcade buy\` before training.');
    if (!isPublic && healthy && p.kibble && train <= p.at) actions.push('Ready for \`/arcade train\` · Uses 1 pet food, 5 fullness and 10 mood.');
  }
  return card(heading || `**${species[p.species].name}**`, colors.pet, [
    { name: heading ? `${species[p.species].name} · Needs` : 'Needs', value: `Fullness ${bar(p.hunger, 100)} ${p.hunger}/100 · −5/hr\nMood ${bar(p.mood, 100)} ${p.mood}/100 · −3/hr` },
    { name: `Training ${p.skill}/10${isPublic ? '' : ` · ${number(p.kibble)} pet food`}`, value: bonus },
    { name: 'Next step', value: actions.join('\n') },
  ]);
}

const trails = [
  { title: 'Creek crossing', bridge: ['Cross bridge', 'Spend 1 supply for a chance at 2 finds.'], woods: ['Take the woods', 'Gain 1 supply and 1 find.'] },
  { title: 'The stranded cart', help: ['Help courier', 'Trade 1 supply for 2 finds.'], search: ['Search clearing', 'Find 3 caches or lose 1 supply.'] },
  { title: 'The watchtower', climb: ['Climb tower', 'Spend 1 supply for 1 or 3 finds.'], return: ['Return to town', 'Finish with your current finds.'] },
];
function adventure(r, guild, user) {
  if (r.state === 'completed') {
    const result = card(`**Journey complete** · ${r.finds} find${r.finds === 1 ? '' : 's'} · Next journey ${time(r.availableAt)}`, colors.gold, [
      { name: 'Trail journal', value: r.journal.map((event, n) => `**${n + 1}** · ${event}`).join('\n') },
      { name: 'Rewards', value: `+${number(r.earned)} coins · ${r.quantity} × ${items.relic.name} · \`/arcade inventory\`` },
    ]);
    return { ...result, components: [] };
  }
  const a = r.adventure, scene = trails[a.stage];
  const row = new ActionRowBuilder();
  const routes = a.choices.map((choice, index) => {
    const [label, effect] = scene[choice];
    const disabled = ['help', 'climb'].includes(choice) && !a.supplies;
    row.addComponents(new ButtonBuilder().setCustomId(`arcade:trail:${guild}:${user}:${a.startedAt}:${a.stage}:${choice}`)
      .setLabel(label).setStyle(index === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(disabled));
    return `**${label}** · ${disabled ? 'Requires 1 supply.' : effect}`;
  });
  const fields = [{ name: 'Routes', value: routes.join('\n') }];
  if (a.journal.length) fields.push({ name: 'On the trail', value: a.journal.at(-1) });
  const content = `**Adventure · ${a.stage + 1}/${scenes.length}** · ${a.supplies} ${a.supplies === 1 ? 'supply' : 'supplies'} · ${a.finds} find${a.finds === 1 ? '' : 's'} · Ends ${time(a.expiresAt)}`;
  return { content, embeds: [{ title: scene.title, description: a.text, color: colors.trail, fields,
    footer: { text: `/arcade adventure · choice: ${a.choices.join(' or ')}` } }], components: [row] };
}

function result(r, guild, user, isPublic = false) {
  let payload;
  switch (r.action) {
    case 'start':
      payload = { content: r.started ? '**Arcade started** · Reed rod, 3 turnip seeds and 3 pet food.\nCast with \`/arcade fish\` or use \`/arcade plant\` to grow turnips.' :
        '**Arcade** · Starter supplies already collected.\n\`/arcade farm\` · \`/arcade fish\` · \`/arcade adventure\` · \`/arcade profile\`' };
      break;
    case 'buy':
      payload = { content: `**Bought ${number(r.quantity)} × ${itemName(r.item)}** · −${number(r.cost)} coins\n` +
        (r.item.startsWith('seed_') ? 'Plant with \`/arcade plant\`.' : r.item === 'kibble' ? 'Use with \`/arcade care\` or \`/arcade train\`.' : 'Equipped · Cast with \`/arcade fish\`.') };
      break;
    case 'sell':
      payload = { content: `**Sold ${number(r.quantity)} × ${itemName(r.item)}** · +${number(r.earned)} coins\n${items[r.item].value} coins each${r.remaining === undefined ? '' : ` · ${number(r.remaining)} left in inventory`}` };
      break;
    case 'fish': {
      const spot = locations[r.location];
      const rarity = ['Common', 'Uncommon', 'Rare'][spot.fish.findIndex(([id]) => id === r.item)];
      payload = card(`**Caught ${r.quantity} × ${itemName(r.item)}** · ${spot.name} · Next cast ${time(r.availableAt)}`, colors.water, [
        { name: [rarity, r.discovered && 'New species', r.quantity === 2 && 'Pet bonus ×2'].filter(Boolean).join(' · '),
          value: `Sell for ${number(items[r.item].value * r.quantity)} coins with \`/arcade sell\` or feed to a pet with \`/arcade care\`.` },
      ]);
      break;
    }
    case 'plant':
      payload = { content: `**Plot ${r.plot} · ${itemName(r.crop)} planted**\n${bar(0, 1)} 0% · Ready ${time(r.readyAt)} · Check \`/arcade farm\`.` };
      break;
    case 'harvest':
      payload = { content: '**Harvest complete**\n' + r.gathered.map(g =>
        `Plot ${g.plot} · ${g.quantity} × ${itemName(g.item)} · ${g.quantity * items[g.item].value} coins in sale value`).join('\n') +
        '\nSell with \`/arcade sell\` or plant again with \`/arcade plant\`.' };
      break;
    case 'adopt': case 'care': case 'train': {
      const heading = r.action === 'adopt' ? `**Adopted ${species[r.species].name}** · −${r.cost} coins` :
        r.action === 'train' ? `**Training level ${r.skill}/10** · Used 1 pet food` :
          r.activity === 'feed' ? `**Fed 1 × ${itemName(r.food)}**` : '**Played with your pet**';
      payload = r.pet ? pet(r.pet, heading) : { content: `${heading}\nCheck \`/arcade pet\` for current needs.` };
      break;
    }
    case 'adventure': payload = adventure(r, guild, user); break;
  }
  const earned = r.achievements.map(a => `${a.name} (+${a.coins} coins)`);
  if (earned.length) payload.content += `\n**Achievements** · ${earned.join(' · ')}`;
  if (isPublic) return payload;
  if (r.action !== 'adventure' || r.state === 'completed') {
    const value = progress(r) + (['fish', 'start', 'buy', 'sell', 'harvest'].includes(r.action) && r.rod ? `\n${unlock(r)}` : '');
    if (payload.embeds) payload.embeds[0].fields.push({ name: 'Arcade', value });
    else payload.content += `\n${value}`;
  }
  return payload;
}

function badges(p) {
  const earned = new Set(p.achievements.map(a => a.achievement));
  const conditions = { first_catch: 'Catch a fish', green_thumb: 'Harvest 3 plots', companion: 'Adopt a pet', pet_trainer: 'Train a pet to level 3',
    trailblazer: 'Complete 3 adventures', collector: 'Discover 4 fish species', level_five: 'Reach arcade level 5' };
  return [`**Arcade achievements** · ${bar(earned.size, achievements.length, achievements.length)} ${earned.size}/${achievements.length}`,
    ...achievements.map(a => `${earned.has(a.id) ? '✓ Earned' : '○ Open'} · **${a.name}** · ${conditions[a.id]} · ${a.coins} coins`)].join('\n');
}

module.exports = { profile, inventory, shop, farm, pet, result, badges };
