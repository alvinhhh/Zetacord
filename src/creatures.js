'use strict';

const { randomInt } = require('node:crypto');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');

const { number, time, bar } = require('./arcade/format');
const COOLDOWN = 30 * 60 * 1000;
const MAX_COPIES = 1_000_000;
const MAX_ESSENCE = 1_000_000_000;
const species = Object.freeze([
  { id: 'wickroot', name: 'Wickroot', rarity: 'Common', weight: 300, description: 'A walking root with a candle-shaped leaf.' },
  { id: 'puddlecap', name: 'Puddlecap', rarity: 'Common', weight: 300, description: 'A rain-loving creature sheltered by a broad cap.' },
  { id: 'pebbleskip', name: 'Pebbleskip', rarity: 'Common', weight: 250, description: 'A smooth stone creature that bounds across streams.' },
  { id: 'fernwhorl', name: 'Fernwhorl', rarity: 'Rare', weight: 70, description: 'A curled fern creature that drifts on warm air.' },
  { id: 'duskspindle', name: 'Duskspindle', rarity: 'Rare', weight: 60, description: 'A tiny dusk creature that spins soft violet threads.' },
  { id: 'starweft', name: 'Starweft', rarity: 'Mythic', weight: 20, description: 'A quiet creature with a shifting constellation along its back.' },
  { id: 'groveglow', name: 'Groveglow', rarity: 'Rare', weight: 0, description: 'An evolved root creature carrying a canopy of lantern leaves.' },
  { id: 'rainmantle', name: 'Rainmantle', rarity: 'Rare', weight: 0, description: 'An evolved rain creature wrapped in a flowing silver cap.' },
  { id: 'cragwhorl', name: 'Cragwhorl', rarity: 'Rare', weight: 0, description: 'An evolved stone creature with a ring of orbiting pebbles.' },
].map(value => Object.freeze(value)));
const byId = new Map(species.map(value => [value.id, value]));
const evolution = Object.freeze({ wickroot: 'groveglow', puddlecap: 'rainmantle', pebbleskip: 'cragwhorl' });
const drawPool = species.filter(value => value.weight > 0);
const totalWeight = drawPool.reduce((sum, value) => sum + value.weight, 0);
class InputError extends Error {}
function requireValue(ok, message) { if (!ok) throw new InputError(message); }
function integer(value, minimum, maximum) { return Number.isSafeInteger(value) && value >= minimum && value <= maximum; }

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS creature_players (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, last_draw INTEGER,
    draws INTEGER NOT NULL DEFAULT 0 CHECK(draws BETWEEN 0 AND ${MAX_ESSENCE}),
    essence INTEGER NOT NULL DEFAULT 0 CHECK(essence BETWEEN 0 AND ${MAX_ESSENCE}),
    PRIMARY KEY(guild_id,user_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS creature_inventory (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, species_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND ${MAX_COPIES}),
    PRIMARY KEY(guild_id,user_id,species_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS creature_receipts (
    guild_id TEXT NOT NULL, interaction_id TEXT NOT NULL, user_id TEXT NOT NULL,
    action TEXT NOT NULL, arguments TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(guild_id,interaction_id)
  ) STRICT;`);
}
function player(db, guild, user) {
  return db.prepare('SELECT * FROM creature_players WHERE guild_id=? AND user_id=?').get(guild, user) || { last_draw: null, draws: 0, essence: 0 };
}
function quantity(db, guild, user, id) {
  return db.prepare('SELECT quantity FROM creature_inventory WHERE guild_id=? AND user_id=? AND species_id=?').get(guild, user, id)?.quantity || 0;
}
function setQuantity(db, guild, user, id, value) {
  db.prepare(`INSERT INTO creature_inventory VALUES (?,?,?,?) ON CONFLICT(guild_id,user_id,species_id)
    DO UPDATE SET quantity=excluded.quantity`).run(guild, user, id, value);
}
function collect(db, guild, user) {
  return { ...player(db, guild, user), creatures: db.prepare('SELECT species_id,quantity FROM creature_inventory WHERE guild_id=? AND user_id=? ORDER BY species_id').all(guild, user) };
}
function draw(db, request, roll) {
  const { guild, user, now } = request; const current = player(db, guild, user);
  const availableAt = current.last_draw === null ? now : current.last_draw + COOLDOWN;
  requireValue(now >= availableAt, `Next capsule: <t:${Math.ceil(availableAt / 1000)}:R>.`);
  requireValue(current.draws < MAX_ESSENCE, 'The capsule count is at its limit.');
  const value = roll(totalWeight);
  if (!integer(value, 0, totalWeight - 1)) throw new Error('Invalid creature draw result.');
  let cursor = value;
  const chosen = drawPool.find(item => { cursor -= item.weight; return cursor < 0; });
  const copies = quantity(db, guild, user, chosen.id);
  requireValue(copies < MAX_COPIES, 'This creature stack is full. Release duplicates before opening another capsule.');
  setQuantity(db, guild, user, chosen.id, copies + 1);
  db.prepare('UPDATE creature_players SET last_draw=?,draws=draws+1 WHERE guild_id=? AND user_id=?').run(now, guild, user);
  const known = db.prepare('SELECT COUNT(*) AS n FROM creature_inventory WHERE guild_id=? AND user_id=?').get(guild, user).n;
  return { ok: true, action: 'draw', species: chosen.id, copies: copies + 1, availableAt: now + COOLDOWN, known, essence: current.essence };
}
function release(db, request) {
  const { guild, user, species: id, count } = request; const chosen = byId.get(id);
  requireValue(chosen && integer(count, 1, 100), 'Choose a creature and a whole duplicate count from 1 to 100.');
  const copies = quantity(db, guild, user, id); const current = player(db, guild, user);
  requireValue(copies > count, 'Release only duplicates. Keep at least one copy of that creature.');
  requireValue(current.essence + count <= MAX_ESSENCE, 'Essence is at its limit. Evolve a creature before releasing more.');
  setQuantity(db, guild, user, id, copies - count);
  db.prepare('UPDATE creature_players SET essence=essence+? WHERE guild_id=? AND user_id=?').run(count, guild, user);
  return { ok: true, action: 'release', species: id, count, copies: copies - count, essence: current.essence + count };
}
function evolve(db, request) {
  const { guild, user, species: id } = request; const next = Object.hasOwn(evolution, id) ? evolution[id] : null;
  requireValue(next, 'That creature has no evolution. Use /creature guide for recipes.');
  const copies = quantity(db, guild, user, id); const current = player(db, guild, user);
  requireValue(copies >= 3, 'Evolution needs three copies: two duplicates are consumed and one original remains.');
  requireValue(current.essence >= 2, 'Evolution needs two essence. Release duplicate creatures to earn essence.');
  const evolved = quantity(db, guild, user, next);
  requireValue(evolved < MAX_COPIES, 'The evolved creature stack is full. Release duplicates first.');
  setQuantity(db, guild, user, id, copies - 2); setQuantity(db, guild, user, next, evolved + 1);
  db.prepare('UPDATE creature_players SET essence=essence-2 WHERE guild_id=? AND user_id=?').run(guild, user);
  return { ok: true, action: 'evolve', species: id, evolved: next, copies: copies - 2, evolvedCopies: evolved + 1, essence: current.essence - 2 };
}

function perform(db, input, roll = randomInt) {
  const request = { ...input, species: input.species ?? null, count: input.action === 'release' ? input.count ?? 1 : null };
  const { guild, user, interaction, action, now } = request;
  requireValue([guild, user, interaction].every(id => typeof id === 'string' && /^\d{17,20}$/.test(id)) &&
    ['draw', 'release', 'evolve'].includes(action) && integer(now, 0, Number.MAX_SAFE_INTEGER - COOLDOWN), 'Invalid creature request.');
  const argumentsText = JSON.stringify({ species: request.species, count: request.count });
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT * FROM creature_receipts WHERE guild_id=? AND interaction_id=?').get(guild, interaction);
    if (previous) {
      requireValue(previous.user_id === user && previous.action === action && previous.arguments === argumentsText, 'This interaction was already used for a different request.');
      const result = JSON.parse(previous.result); db.exec('COMMIT'); return result;
    }
    let result;
    db.exec('SAVEPOINT creature_action');
    try {
      db.prepare('INSERT OR IGNORE INTO creature_players(guild_id,user_id) VALUES (?,?)').run(guild, user);
      result = action === 'draw' ? draw(db, request, roll) : action === 'release' ? release(db, request) : evolve(db, request);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      db.exec('ROLLBACK TO creature_action'); result = { ok: false, message: error.message };
    }
    db.exec('RELEASE creature_action');
    db.prepare('INSERT INTO creature_receipts VALUES (?,?,?,?,?,?,?)').run(guild, interaction, user, action, argumentsText, JSON.stringify(result), now);
    db.exec('COMMIT'); return result;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
const colors = { Common: 0x288b79, Rare: 0x4976ca, Mythic: 0xb36cd7 };
const dex = known => `${bar(known, species.length, species.length)} ${known}/${species.length} species`;

function recipe(item, copies, essence) {
  const next = byId.get(evolution[item.id]);
  if (!next) return copies > 1 ? `${number(copies - 1)} spare · \`/creature release\` for 1 essence each` : 'Last copy protected.';
  const needs = [];
  if (copies < 3) needs.push(`${3 - copies} more ${item.name}`);
  if (essence < 2) needs.push(`${2 - essence} more essence`);
  return `${item.name} → ${next.name} · ` + (needs.length ? `Need ${needs.join(' and ')}.` :
    `Ready · \`/creature evolve species:${item.id}\``);
}
function resultCard(result, isPublic = false) {
  if (!result.ok) return { content: result.message };
  const item = byId.get(result.species);
  if (result.action === 'draw') {
    const fields = [{ name: `${item.rarity} · ${100 * item.weight / totalWeight}% draw chance`, value: item.description }];
    if (!isPublic && result.known !== undefined) fields.push({ name: 'Creature dex', value: `${dex(result.known)} · ${number(result.essence)} essence` });
    fields.push({ name: 'Next step', value: isPublic || result.essence === undefined ? 'View copies with \`/creature collection\`.' : recipe(item, result.copies, result.essence) });
    const copyLabel = result.copies === 1 ? 'New species' : isPublic ? 'Duplicate copy' : `Copy ${number(result.copies)}`;
    return { content: `Capsule opened: **${item.name}** · ${copyLabel}\nNext capsule: ${time(result.availableAt)}.`,
      embeds: [{ color: colors[item.rarity], fields }] };
  }
  if (result.action === 'release') return { content: `Released ${number(result.count)} × ${item.name} · +${number(result.count)} essence\n` +
    `${number(result.copies)} remaining · ${number(result.essence)} essence total\n${recipe(item, result.copies, result.essence)}` };
  const evolved = byId.get(result.evolved);
  return { content: `Evolved **${item.name} → ${evolved.name}** · ${evolved.rarity}\nUsed 2 duplicates and 2 essence.`,
    embeds: [{ color: colors[evolved.rarity], description: evolved.description,
      fields: [{ name: 'After evolution', value: `${number(result.copies)} × ${item.name} · ${number(result.evolvedCopies)} × ${evolved.name} · ${number(result.essence)} essence` }] }] };
}
function collectionCard(current, now) {
  const copies = new Map(current.creatures.map(row => [row.species_id, row.quantity]));
  const ready = current.last_draw === null || now >= current.last_draw + COOLDOWN;
  const timer = ready ? 'Capsule ready · \`/creature draw\`' : `Next capsule: ${time(current.last_draw + COOLDOWN)}`;
  const fields = ['Common', 'Rare', 'Mythic'].map(rarity => {
    const group = species.filter(item => item.rarity === rarity);
    const owned = group.filter(item => copies.has(item.id));
    return { name: `${rarity} · ${owned.length}/${group.length}`, value: group.map(item =>
      `${copies.has(item.id) ? `**${item.name}** × ${number(copies.get(item.id))}` : `○ ${item.name}`}${!item.weight ? ' · Evolution only' : ''}`).join('\n') };
  });
  const recipes = species.filter(item => evolution[item.id] && copies.has(item.id))
    .map(item => recipe(item, copies.get(item.id), current.essence));
  if (recipes.length) fields.push({ name: 'Evolution · 2 duplicates + 2 essence', value: recipes.join('\n') });
  if (current.creatures.some(row => row.quantity > 1)) fields.push({ name: 'Spare copies', value: 'Use \`/creature release\` for 1 essence each. Keep 2 duplicates for each evolution.' });
  return { content: `**Creature collection** · ${dex(copies.size)}\n${number(current.draws)} capsules · ${number(current.essence)} essence · ${timer}`,
    embeds: [{ color: colors.Rare, fields }] };
}
const guide = `**Creature capsules**\nOpen one free capsule every 30 minutes with /creature draw.\n` +
  `Draw odds: Common 85% · Rare 13% · Mythic 2%.\n` +
  `Collect copies with /creature collection. Release duplicates for one essence each; your last copy is protected.\n` +
  `Evolution uses two duplicate copies and two essence, preserving one original. Recipes:\n` +
  Object.entries(evolution).map(([first, next]) => `${byId.get(first).name} → ${byId.get(next).name}`).join('\n') +
  `\nEvolved creatures come from evolution only. Creatures and essence stay in this server.`;
const data = new SlashCommandBuilder().setName('creature').setDescription('Collect and evolve original capsule creatures').setDMPermission(false)
  .addSubcommand(sub => sub.setName('draw').setDescription('Open a free creature capsule every 30 minutes'))
  .addSubcommand(sub => sub.setName('collection').setDescription('View creature copies and essence'))
  .addSubcommand(sub => sub.setName('release').setDescription('Release duplicates for essence; retain your last copy')
    .addStringOption(option => option.setName('species').setDescription('Creature').setRequired(true).addChoices(...species.map(item => ({ name: item.name, value: item.id }))))
    .addIntegerOption(option => option.setName('count').setDescription('Duplicates to release (default 1)').setMinValue(1).setMaxValue(100)))
  .addSubcommand(sub => sub.setName('evolve').setDescription('Use two duplicate copies and two essence to evolve')
    .addStringOption(option => option.setName('species').setDescription('Creature to evolve').setRequired(true).addChoices(...Object.keys(evolution).map(id => ({ name: byId.get(id).name, value: id })))))
  .addSubcommand(sub => sub.setName('guide').setDescription('Read capsule odds and evolution recipes'));
async function execute(i, c, action) {
  const send = payload => i.reply({ ...(typeof payload === 'string' ? { content: payload } : payload), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (!i.guildId || i.guildId !== c.config.server?.id || i.user.bot) return send('Use this command as a member of the configured server.');
  action ??= i.options.getSubcommand();
  if (action === 'guide') return send(guide);
  if (action === 'collection') return send(collectionCard(collect(c.db, i.guildId, i.user.id), Date.now()));
  try {
    const result = perform(c.db, { guild: i.guildId, user: i.user.id, interaction: i.id, action, now: Date.now(),
      species: ['release', 'evolve'].includes(action) ? i.options.getString('species', true) : null,
      count: action === 'release' ? i.options.getInteger('count') ?? 1 : null });
    return send(resultCard(result, i.publicShortcut));
  } catch (error) { if (error instanceof InputError) return send(error.message); throw error; }
}
module.exports = { startGame: (i, context) => execute(i, context, 'draw'), init, commands: [{ data, execute }], species, evolution, COOLDOWN, perform, collect, InputError };
