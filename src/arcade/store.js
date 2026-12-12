const { randomInt } = require('node:crypto');
const economy = require('../engagement/store');
const { MINUTE, HOUR, items, crops, rods, locations, species, scenes, achievements } = require('./catalog');
const { requireValue: check, MAX } = economy;
const LIMIT = 1_000_000;
const own = (object, key) => Object.hasOwn(object, key);
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const level = xp => 1 + Math.floor(Math.sqrt(xp / 100));
const emptyPlayer = { xp: 0, rod: 1, fishing_location: 'pond', fish_caught: 0, crops_harvested: 0, adventures_completed: 0, last_fish: null, last_adventure: null };

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS arcade_players (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      xp INTEGER NOT NULL DEFAULT 0 CHECK(xp BETWEEN 0 AND ${MAX}),
      rod INTEGER NOT NULL DEFAULT 1 CHECK(rod BETWEEN 1 AND 3),
      fishing_location TEXT NOT NULL DEFAULT 'pond',
      fish_caught INTEGER NOT NULL DEFAULT 0 CHECK(fish_caught BETWEEN 0 AND ${MAX}),
      crops_harvested INTEGER NOT NULL DEFAULT 0 CHECK(crops_harvested BETWEEN 0 AND ${MAX}),
      adventures_completed INTEGER NOT NULL DEFAULT 0 CHECK(adventures_completed BETWEEN 0 AND ${MAX}),
      last_fish INTEGER, last_adventure INTEGER, PRIMARY KEY(guild_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_inventory (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, item_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND ${LIMIT}), PRIMARY KEY(guild_id,user_id,item_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_plots (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, plot INTEGER NOT NULL CHECK(plot BETWEEN 1 AND 3),
      crop TEXT NOT NULL, planted_at INTEGER NOT NULL, ready_at INTEGER NOT NULL, PRIMARY KEY(guild_id,user_id,plot)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_pets (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, species TEXT NOT NULL,
      hunger INTEGER NOT NULL CHECK(hunger BETWEEN 0 AND 100), mood INTEGER NOT NULL CHECK(mood BETWEEN 0 AND 100),
      skill INTEGER NOT NULL DEFAULT 0 CHECK(skill BETWEEN 0 AND 10), updated_at INTEGER NOT NULL,
      play_at INTEGER, train_at INTEGER, PRIMARY KEY(guild_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_adventures (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, stage INTEGER NOT NULL CHECK(stage BETWEEN 0 AND 2),
      supplies INTEGER NOT NULL, finds INTEGER NOT NULL, rolls TEXT NOT NULL, journal TEXT NOT NULL,
      started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(guild_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_achievements (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, achievement TEXT NOT NULL, earned_at INTEGER NOT NULL,
      PRIMARY KEY(guild_id,user_id,achievement)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS arcade_discoveries (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, item_id TEXT NOT NULL,
      PRIMARY KEY(guild_id,user_id,item_id)
    ) STRICT;
  `);
}
function scope(guild, user, now) {
  for (const id of [guild, user]) check(typeof id === 'string' && /^[^\s\x00-\x1f]{1,100}$/.test(id), 'A server and member are required.');
  check(integer(now, 0, 8_000_000_000_000_000), 'Invalid action time.');
}
function player(db, guild, user) {
  return db.prepare('SELECT * FROM arcade_players WHERE guild_id=? AND user_id=?').get(guild, user) || { ...emptyPlayer };
}
function quantity(db, guild, user, id) {
  return db.prepare('SELECT quantity FROM arcade_inventory WHERE guild_id=? AND user_id=? AND item_id=?').get(guild, user, id)?.quantity || 0;
}
function changeItem(db, guild, user, id, delta) {
  check(own(items, id) && integer(delta, -LIMIT, LIMIT) && delta !== 0, 'Invalid inventory change.');
  const count = quantity(db, guild, user, id) + delta;
  check(integer(count, 0, LIMIT), delta < 0 ? `You need more ${items[id].name.toLowerCase()}.` : 'That item stack is full.');
  if (!count) db.prepare('DELETE FROM arcade_inventory WHERE guild_id=? AND user_id=? AND item_id=?').run(guild, user, id);
  else db.prepare(`INSERT INTO arcade_inventory VALUES (?,?,?,?) ON CONFLICT(guild_id,user_id,item_id)
    DO UPDATE SET quantity=excluded.quantity`).run(guild, user, id, count);
}
function ensurePlayer(db, guild, user) {
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guild, user);
  const inserted = db.prepare('INSERT OR IGNORE INTO arcade_players(guild_id,user_id) VALUES (?,?)').run(guild, user).changes;
  if (inserted) { changeItem(db, guild, user, 'seed_turnip', 3); changeItem(db, guild, user, 'kibble', 3); }
  return Boolean(inserted);
}
function coins(db, guild, user, amount) {
  const balance = economy.member(db, guild, user).coins;
  check(integer(amount, -MAX, MAX) && integer(balance + amount, 0, MAX), amount < 0 ? 'You do not have enough server coins.' : 'Your coin balance is full. Spend coins before collecting this reward.');
  db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(amount, guild, user);
}
function xp(db, guild, user, amount) {
  db.prepare('UPDATE arcade_players SET xp=MIN(?,xp+?) WHERE guild_id=? AND user_id=?').run(MAX, amount, guild, user);
}
function cooldown(last, duration, now, label) {
  check(last === null || now >= last + duration, `${label} available <t:${Math.ceil((last + duration) / 1000)}:R>.`);
}
function pet(db, guild, user, now) {
  const row = db.prepare('SELECT * FROM arcade_pets WHERE guild_id=? AND user_id=?').get(guild, user);
  if (!row) return null;
  // Always derive from the persisted care anchor; reading never resets fractional decay.
  const elapsed = Math.max(0, now - row.updated_at);
  return { ...row, hunger: Math.max(0, row.hunger - Math.floor(elapsed / (HOUR / 5))),
    mood: Math.max(0, row.mood - Math.floor(elapsed / (HOUR / 3))) };
}
const healthy = p => p && p.hunger >= 40 && p.mood >= 40;
function inventory(db, guild, user) {
  return db.prepare('SELECT item_id,quantity FROM arcade_inventory WHERE guild_id=? AND user_id=? ORDER BY item_id').all(guild, user)
    .map(row => ({ ...row, ...items[row.item_id] }));
}
function farm(db, guild, user, now) {
  const rows = db.prepare('SELECT plot,crop,planted_at,ready_at FROM arcade_plots WHERE guild_id=? AND user_id=? ORDER BY plot').all(guild, user);
  return [1, 2, 3].map(plot => {
    const row = rows.find(r => r.plot === plot);
    return row ? { ...row, ready: now >= row.ready_at } : { plot, crop: null };
  });
}
function adventure(db, guild, user, now) {
  const row = db.prepare('SELECT * FROM arcade_adventures WHERE guild_id=? AND user_id=?').get(guild, user);
  if (!row) return null;
  // Random rolls stay server-side; choices never expose future outcomes.
  return { stage: row.stage, supplies: row.supplies, finds: row.finds, startedAt: row.started_at, expiresAt: row.expires_at,
    expired: now >= row.expires_at, journal: JSON.parse(row.journal), text: scenes[row.stage].text, choices: scenes[row.stage].choices };
}
function profile(db, guild, user, now) {
  const p = player(db, guild, user);
  return { ...p, started: Boolean(p.guild_id), level: level(p.xp), nextXP: 100 * level(p.xp) ** 2,
    coins: economy.member(db, guild, user).coins, pet: pet(db, guild, user, now),
    achievements: db.prepare('SELECT achievement,earned_at FROM arcade_achievements WHERE guild_id=? AND user_id=? ORDER BY achievement').all(guild, user),
    discoveries: db.prepare('SELECT item_id FROM arcade_discoveries WHERE guild_id=? AND user_id=? ORDER BY item_id').all(guild, user).map(r => r.item_id) };
}
function awardAchievements(db, guild, user, now) {
  const p = profile(db, guild, user, now);
  const earned = new Set(p.achievements.map(a => a.achievement));
  const awarded = achievements.filter(a => !earned.has(a.id) && a.test(p, { hasPet: Boolean(p.pet), skill: p.pet?.skill || 0, discoveries: p.discoveries.length }));
  const total = awarded.reduce((sum, a) => sum + a.coins, 0);
  if (total) coins(db, guild, user, total);
  for (const a of awarded) db.prepare('INSERT INTO arcade_achievements VALUES (?,?,?,?)').run(guild, user, a.id, now);
  return awarded.map(({ id, name, coins: amount }) => ({ id, name, coins: amount }));
}
// Normalize a fixed set of arguments before receipt lookup. A reused Discord interaction
// cannot become a different quantity, route, plot, item or member operation.
function normalize(action, args) {
  check(args && typeof args === 'object' && !Array.isArray(args), 'Invalid action options.');
  switch (action) {
    case 'start': case 'harvest': case 'train': return {};
    case 'fish': return { location: args.location ?? null };
    case 'buy': case 'sell': return { item: args.item, quantity: args.quantity ?? 1 };
    case 'plant': return { crop: args.crop, plot: args.plot };
    case 'adopt': return { species: args.species };
    case 'care': return { activity: args.activity, food: args.food ?? 'kibble' };
    case 'adventure': {
      const choice = args.choice ?? null;
      // Slash commands reference the current scene. Buttons also bind the journey and stage.
      if (args.startedAt === undefined && args.stage === undefined) return { choice };
      check(integer(args.startedAt, 0, 8_000_000_000_000_000) && integer(args.stage, 0, scenes.length - 1) &&
        scenes[args.stage].choices.includes(choice), 'Invalid adventure control. Open /arcade adventure.');
      return { choice, startedAt: args.startedAt, stage: args.stage };
    }
    default: check(false, 'Unknown arcade action.');
  }
}
function perform(db, { guild, user, interaction, action, args = {}, now = Date.now() }, rng = randomInt) {
  scope(guild, user, now);
  check(typeof interaction === 'string' && /^[^\s\x00-\x1f]{1,100}$/.test(interaction), 'An interaction ID is required.');
  const options = normalize(action, args);
  // Primitive arguments only; JSON serialization must not collapse invalid values into a valid receipt.
  check(Object.values(options).every(value => value === null || typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))), 'Invalid action options.');
  return economy.once(db, guild, interaction, user, `arcade:${action}:${JSON.stringify(options)}`, now, () => {
    const beforeCoins = economy.member(db, guild, user).coins;
    const started = ensurePlayer(db, guild, user);
    const p = player(db, guild, user);
    const roll = max => { const n = rng(max); check(integer(n, 0, max - 1), 'Invalid random result.'); return n; };
    let result;
    switch (action) {
      case 'start': result = { started }; break;
      case 'buy': {
        const { item, quantity: count } = options;
        check(integer(count, 1, 100), 'Choose a quantity from 1 to 100.');
        if (/^rod_[23]$/.test(item)) {
          const tier = Number(item.slice(-1));
          check(count === 1 && tier === p.rod + 1, 'Buy the next rod tier, one at a time.');
          check(level(p.xp) >= rods[tier].level, `This rod requires level ${rods[tier].level}.`);
          coins(db, guild, user, -rods[tier].price);
          db.prepare('UPDATE arcade_players SET rod=? WHERE guild_id=? AND user_id=?').run(tier, guild, user);
          result = { item, quantity: 1, cost: rods[tier].price }; break;
        }
        check(own(items, item) && items[item].price, 'Choose seeds, pet food, or a rod from the arcade shop.');
        check(level(p.xp) >= items[item].level, `This item requires level ${items[item].level}.`);
        coins(db, guild, user, -items[item].price * count);
        changeItem(db, guild, user, item, count);
        result = { item, quantity: count, cost: items[item].price * count }; break;
      }
      case 'sell': {
        const { item, quantity: count } = options;
        check(own(items, item) && items[item].value, 'Only catches, harvested crops, and ruins fragments can be sold.');
        check(integer(count, 1, LIMIT), `Choose a quantity from 1 to ${LIMIT}.`);
        changeItem(db, guild, user, item, -count);
        coins(db, guild, user, items[item].value * count);
        result = { item, quantity: count, earned: items[item].value * count, remaining: quantity(db, guild, user, item) }; break;
      }
      case 'fish': {
        const location = options.location ?? p.fishing_location;
        check(own(locations, location), 'Choose pond, lake, or coast.');
        const spot = locations[location];
        check(level(p.xp) >= spot.level && p.rod >= spot.rod, `${spot.name} requires level ${spot.level} and rod tier ${spot.rod}.`);
        cooldown(p.last_fish, MINUTE, now, 'Fishing');
        // Better rods shift the same roll toward rarer fish. Every cast catches something.
        const draw = Math.min(99, roll(100) + (p.rod - 1) * 4);
        let cumulative = 0;
        const item = spot.fish.find(([, weight]) => (cumulative += weight) > draw)[0];
        const companion = pet(db, guild, user, now);
        const count = healthy(companion) && companion.skill >= 3 ? 2 : 1;
        changeItem(db, guild, user, item, count);
        const discovery = db.prepare('INSERT OR IGNORE INTO arcade_discoveries VALUES (?,?,?)').run(guild, user, item);
        db.prepare('UPDATE arcade_players SET fish_caught=fish_caught+?,last_fish=?,fishing_location=? WHERE guild_id=? AND user_id=?').run(count, now, location, guild, user);
        xp(db, guild, user, 12);
        result = { item, quantity: count, location, discovered: Boolean(discovery.changes), availableAt: now + MINUTE }; break;
      }
      case 'plant': {
        const { crop, plot } = options;
        check(own(crops, crop) && integer(plot, 1, 3), 'Choose a crop and a plot from 1 to 3.');
        check(level(p.xp) >= crops[crop].level, `This crop requires level ${crops[crop].level}.`);
        check(!db.prepare('SELECT 1 FROM arcade_plots WHERE guild_id=? AND user_id=? AND plot=?').get(guild, user, plot), 'Harvest this plot before planting again.');
        changeItem(db, guild, user, crops[crop].seed, -1);
        const readyAt = now + crops[crop].duration;
        db.prepare('INSERT INTO arcade_plots VALUES (?,?,?,?,?,?)').run(guild, user, plot, crop, now, readyAt);
        result = { crop, plot, readyAt }; break;
      }
      case 'harvest': {
        const ready = farm(db, guild, user, now).filter(plot => plot.ready);
        check(ready.length > 0, 'No crops are ready. Check /arcade farm for harvest times.');
        const gathered = [];
        for (const plot of ready) {
          changeItem(db, guild, user, plot.crop, crops[plot.crop].yield);
          db.prepare('DELETE FROM arcade_plots WHERE guild_id=? AND user_id=? AND plot=?').run(guild, user, plot.plot);
          gathered.push({ plot: plot.plot, item: plot.crop, quantity: crops[plot.crop].yield });
        }
        db.prepare('UPDATE arcade_players SET crops_harvested=crops_harvested+? WHERE guild_id=? AND user_id=?').run(ready.length, guild, user);
        xp(db, guild, user, ready.length * 15);
        result = { gathered }; break;
      }
      case 'adopt': {
        const kind = options.species;
        check(own(species, kind), 'Choose cat, owl, or otter.');
        check(!pet(db, guild, user, now), 'You already have a pet in this server.');
        coins(db, guild, user, -species[kind].price);
        db.prepare('INSERT INTO arcade_pets VALUES (?,?,?,?,?,0,?,NULL,NULL)').run(guild, user, kind, 80, 80, now);
        xp(db, guild, user, 15);
        result = { species: kind, cost: species[kind].price }; break;
      }
      case 'care': {
        const companion = pet(db, guild, user, now);
        check(companion, 'Adopt a pet first.');
        check(now >= companion.updated_at, 'Pet care time cannot move backwards.');
        const { activity, food } = options;
        check(activity === 'feed' || activity === 'play', 'Choose feed or play.');
        let hunger = companion.hunger, mood = companion.mood;
        if (activity === 'feed') {
          check(own(items, food) && items[food].food, 'Choose pet food, a fish, or a harvested crop.');
          check(hunger < 100, 'Your pet is already full.');
          changeItem(db, guild, user, food, -1);
          hunger = Math.min(100, hunger + items[food].food); mood = Math.min(100, mood + 5);
        } else {
          cooldown(companion.play_at, 10 * MINUTE, now, 'Play');
          check(mood < 100, 'Your pet is already in a good mood.');
          hunger = Math.max(0, hunger - 5); mood = Math.min(100, mood + 30);
        }
        db.prepare(`UPDATE arcade_pets SET hunger=?,mood=?,updated_at=?,play_at=? WHERE guild_id=? AND user_id=?`)
          .run(hunger, mood, now, activity === 'play' ? now : companion.play_at, guild, user);
        result = { activity, food: activity === 'feed' ? food : null, hunger, mood }; break;
      }
      case 'train': {
        const companion = pet(db, guild, user, now);
        check(companion, 'Adopt a pet first.');
        check(now >= companion.updated_at, 'Pet care time cannot move backwards.');
        check(companion.skill < 10, 'Your pet has reached training level 10.');
        cooldown(companion.train_at, 30 * MINUTE, now, 'Training');
        check(healthy(companion), 'Feed and play with your pet until hunger and mood are both at least 40.');
        changeItem(db, guild, user, 'kibble', -1);
        db.prepare(`UPDATE arcade_pets SET skill=skill+1,hunger=?,mood=?,updated_at=?,train_at=? WHERE guild_id=? AND user_id=?`)
          .run(companion.hunger - 5, companion.mood - 10, now, now, guild, user);
        xp(db, guild, user, 20);
        result = { skill: companion.skill + 1, availableAt: now + 30 * MINUTE }; break;
      }
      case 'adventure': result = advanceAdventure(db, guild, user, p, options, now, roll); break;
    }
    const awarded = awardAchievements(db, guild, user, now);
    const final = player(db, guild, user);
    // Snapshot the displayed totals with the receipt so a retry never borrows later progress.
    if (['adopt', 'care', 'train'].includes(action)) {
      const { species, hunger, mood, skill, train_at, play_at } = pet(db, guild, user, now);
      result.pet = { species, hunger, mood, skill, train_at, play_at, kibble: quantity(db, guild, user, 'kibble'), at: now };
    }
    return { action, ...result, achievements: awarded, coins: economy.member(db, guild, user).coins,
      coinDelta: economy.member(db, guild, user).coins - beforeCoins, xp: final.xp, xpGain: final.xp - p.xp,
      level: level(final.xp), rod: final.rod };
  });
}

function advanceAdventure(db, guild, user, p, { choice, startedAt, stage }, now, roll) {
  let row = db.prepare('SELECT * FROM arcade_adventures WHERE guild_id=? AND user_id=?').get(guild, user);
  if (startedAt !== undefined) check(row?.started_at === startedAt && row.stage === stage,
    'This scene has changed. Open /arcade adventure for the current choices.');
  if (choice === null) {
    if (row && now < row.expires_at) return { state: 'active', adventure: adventure(db, guild, user, now) };
    cooldown(p.last_adventure, 30 * MINUTE, now, 'Adventure');
    const companion = pet(db, guild, user, now);
    const supplies = 2 + (healthy(companion) && companion.skill >= 3 ? 1 : 0);
    db.prepare(`INSERT INTO arcade_adventures VALUES (?,?,0,?,0,?,'[]',?,?) ON CONFLICT(guild_id,user_id)
      DO UPDATE SET stage=0,supplies=excluded.supplies,finds=0,rolls=excluded.rolls,journal='[]',started_at=excluded.started_at,expires_at=excluded.expires_at`)
      .run(guild, user, supplies, JSON.stringify([roll(100), roll(100), roll(100)]), now, now + 20 * MINUTE);
    db.prepare('UPDATE arcade_players SET last_adventure=? WHERE guild_id=? AND user_id=?').run(now, guild, user);
    return { state: 'started', adventure: adventure(db, guild, user, now) };
  }
  check(row && now >= row.started_at && now < row.expires_at, 'This adventure has expired or is unavailable. Start another with /arcade adventure.');
  check(scenes[row.stage].choices.includes(choice), `Choose ${scenes[row.stage].choices.join(' or ')} for this stage.`);
  const rolls = JSON.parse(row.rolls), journal = JSON.parse(row.journal);
  let { supplies, finds } = row;
  let event;
  if (choice === 'bridge') {
    supplies -= 1;
    if (rolls[0] >= 35) { finds += 2; event = 'Across the bridge, you find a courier cache.'; }
    else event = 'A loose plank costs a supply. You cross safely with no finds.';
  } else if (choice === 'woods') { supplies += 1; finds += 1; event = 'The woodland trail yields berries and a small find.'; }
  else if (choice === 'help') {
    check(supplies >= 1, 'You need one supply to help the courier. Search instead.');
    supplies -= 1; finds += 2; event = 'You share a supply. The courier points out two hidden caches.';
  } else if (choice === 'search') {
    if (rolls[1] >= 40) { finds += 3; event = 'You uncover three finds beneath the cart tracks.'; }
    else { supplies = Math.max(0, supplies - 1); event = 'The search uses a supply but turns up nothing.'; }
  } else if (choice === 'climb') {
    check(supplies >= 1, 'The climb needs one supply. Return to town instead.');
    supplies -= 1;
    const bonus = rolls[2] >= 30 ? 3 : 1;
    finds += bonus; event = `The watchtower holds ${bonus} more ${bonus === 1 ? 'find' : 'finds'}.`;
  } else event = 'You return to town with your finds.';
  journal.push(event);
  if (row.stage === 2) {
    const earned = 20 + finds * 8;
    const count = 1 + Math.floor(finds / 2);
    coins(db, guild, user, earned);
    changeItem(db, guild, user, 'relic', count);
    xp(db, guild, user, 35);
    db.prepare('UPDATE arcade_players SET adventures_completed=adventures_completed+1 WHERE guild_id=? AND user_id=?').run(guild, user);
    db.prepare('DELETE FROM arcade_adventures WHERE guild_id=? AND user_id=?').run(guild, user);
    return { state: 'completed', journal, finds, earned, item: 'relic', quantity: count, availableAt: row.started_at + 30 * MINUTE };
  }
  db.prepare('UPDATE arcade_adventures SET stage=stage+1,supplies=?,finds=?,journal=? WHERE guild_id=? AND user_id=?')
    .run(supplies, finds, JSON.stringify(journal), guild, user);
  return { state: 'active', event, adventure: adventure(db, guild, user, now) };
}

module.exports = { init, perform, profile, inventory, farm, pet, adventure, level, LIMIT,
  ensurePlayer, coins, xp, awardAchievements, InputError: economy.InputError };
