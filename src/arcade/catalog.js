const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const items = Object.freeze({
  minnow: { name: 'Minnow', value: 6, food: 25 },
  perch: { name: 'Perch', value: 12, food: 25 },
  glassfish: { name: 'Glassfish', value: 40, food: 25 },
  carp: { name: 'Carp', value: 12, food: 25 },
  trout: { name: 'Trout', value: 20, food: 25 },
  starlight_koi: { name: 'Starlight koi', value: 60, food: 25 },
  mackerel: { name: 'Mackerel', value: 20, food: 25 },
  moonray: { name: 'Moonray', value: 35, food: 25 },
  pearlfin: { name: 'Pearlfin', value: 90, food: 25 },
  turnip: { name: 'Turnip', value: 4, food: 15 },
  berry: { name: 'Berry', value: 9, food: 15 },
  moonflower: { name: 'Moonflower', value: 32, food: 15 },
  relic: { name: 'Ruins fragment', value: 18 },
  seed_turnip: { name: 'Turnip seed', price: 5, level: 1 },
  seed_berry: { name: 'Berry seed', price: 12, level: 2 },
  seed_moonflower: { name: 'Moonflower seed', price: 25, level: 3 },
  kibble: { name: 'Pet food', price: 8, level: 1, food: 35 },
});
const crops = Object.freeze({
  turnip: { seed: 'seed_turnip', duration: 10 * MINUTE, yield: 2, level: 1 },
  berry: { seed: 'seed_berry', duration: 30 * MINUTE, yield: 3, level: 2 },
  moonflower: { seed: 'seed_moonflower', duration: 2 * HOUR, yield: 2, level: 3 },
});
const rods = Object.freeze({
  1: { name: 'Reed rod', price: 0, level: 1 },
  2: { name: 'Willow rod', price: 100, level: 3 },
  3: { name: 'Tide rod', price: 300, level: 5 },
});
const locations = Object.freeze({
  pond: { name: 'Reed pond', level: 1, rod: 1, fish: [['minnow', 65], ['perch', 30], ['glassfish', 5]] },
  lake: { name: 'Lantern lake', level: 2, rod: 1, fish: [['carp', 55], ['trout', 38], ['starlight_koi', 7]] },
  coast: { name: 'Moon coast', level: 4, rod: 2, fish: [['mackerel', 60], ['moonray', 35], ['pearlfin', 5]] },
});
const species = Object.freeze({
  cat: { name: 'Moss cat', price: 60 }, owl: { name: 'Lantern owl', price: 80 }, otter: { name: 'Marsh otter', price: 80 },
});
const scenes = Object.freeze([
  { text: 'A creek divides the trail. Cross the old bridge or follow the woods.', choices: ['bridge', 'woods'] },
  { text: 'A stranded cart waits beside a clearing. Help the courier or search the clearing.', choices: ['help', 'search'] },
  { text: 'You reach a watchtower. Climb for a final find or return to town.', choices: ['climb', 'return'] },
]);
const achievements = Object.freeze([
  { id: 'first_catch', name: 'First catch', coins: 10, test: p => p.fish_caught >= 1 },
  { id: 'green_thumb', name: 'Green thumb', coins: 25, test: p => p.crops_harvested >= 3 },
  { id: 'companion', name: 'Companion', coins: 15, test: (p, s) => s.hasPet },
  { id: 'pet_trainer', name: 'Pet trainer', coins: 30, test: (p, s) => s.skill >= 3 },
  { id: 'trailblazer', name: 'Trailblazer', coins: 40, test: p => p.adventures_completed >= 3 },
  { id: 'collector', name: 'Fish collector', coins: 35, test: (p, s) => s.discoveries >= 4 },
  { id: 'level_five', name: 'Level five', coins: 100, test: p => p.xp >= 1600 },
]);
module.exports = { MINUTE, HOUR, items, crops, rods, locations, species, scenes, achievements };
