const { createHash } = require('node:crypto');
const { MessageFlags, SlashCommandBuilder } = require('discord.js');

const words = [
  ['lantern', 'A portable light with a protective casing.'],
  ['octopus', 'A sea animal with three hearts.'],
  ['glacier', 'A slow-moving mass of ice.'],
  ['compass', 'An instrument with a needle that points north.'],
  ['trellis', 'A frame for climbing plants.'],
  ['trombone', 'A brass instrument with a slide.'],
  ['kestrel', 'A small falcon that can hover while hunting.'],
  ['origami', 'Paper folded into shapes.'],
  ['tundra', 'A cold, mostly treeless biome.'],
  ['mosaic', 'A picture assembled from small pieces of tile or glass.'],
  ['thimble', 'A cap that protects a finger while sewing.'],
  ['volcano', 'A mountain with a vent for magma.'],
  ['parchment', 'A writing surface traditionally made from animal skin.'],
  ['whisker', 'A sensory hair on a cat’s face.'],
  ['pendulum', 'A swinging weight used to keep time.'],
  ['lagoon', 'Shallow water sheltered by a reef or sandbar.'],
  ['quiver', 'A container for arrows.'],
  ['saffron', 'A spice gathered from the stigmas of crocuses.'],
  ['harbor', 'Sheltered water where ships can anchor.'],
  ['anagram', 'A word formed by rearranging another word’s letters.'],
  ['badger', 'A burrowing mammal with a striped face.'],
  ['cinder', 'A partly burned piece of wood or coal.'],
  ['fossil', 'Preserved evidence of an ancient organism.'],
  ['apricot', 'A small orange stone fruit.'],
  ['sundial', 'A timekeeper that casts a shadow.'],
  ['velvet', 'A fabric with a short, dense pile.'],
  ['cornea', 'The transparent front surface of the eye.'],
  ['kettle', 'A vessel with a spout for boiling water.'],
  ['turnip', 'A root vegetable often white with a purple top.'],
  ['sonnet', 'A poem traditionally written in fourteen lines.'],
  ['tunnel', 'An underground passage.'],
  ['eclipse', 'An event in which one celestial body obscures another.'],
];

function puzzleFor(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new RangeError('Provide a valid puzzle date.');
  const day = Math.floor(date.getTime() / 86_400_000);
  const [answer, clue] = words[((day % words.length) + words.length) % words.length];
  const seed = createHash('sha256').update(String(day)).digest();
  const letters = [...answer];
  for (let i = letters.length - 1; i > 0; i--) {
    const j = seed[i] % (i + 1);
    [letters[i], letters[j]] = [letters[j], letters[i]];
  }
  let scramble = letters.join('');
  if (scramble === answer) scramble = answer.slice(1) + answer[0];
  return { answer, clue, scramble, next: (day + 1) * 86_400 };
}

const data = new SlashCommandBuilder().setName('daily').setDescription('Solve today’s word scramble').setDMPermission(false)
  .addStringOption(option => option.setName('guess').setDescription('Your answer').setMaxLength(32));

async function execute(i) {
  if (!(i.createdAt instanceof Date) || !Number.isFinite(i.createdAt.getTime()))
    return i.reply({ content: 'This puzzle request is out of date. Start another with /daily.', flags: MessageFlags.Ephemeral });
  const puzzle = puzzleFor(i.createdAt);
  const guess = i.options.getString('guess')?.trim();
  const solved = guess?.trim().toLowerCase() === puzzle.answer;
  const content = solved
    ? `Solved: **${puzzle.answer.toUpperCase()}**. Next puzzle <t:${puzzle.next}:R>.`
    : [guess && 'Try another word.', `**${puzzle.scramble.toUpperCase().split('').join(' ')}**`,
      puzzle.clue, 'Submit your answer with `/daily guess`.'].filter(Boolean).join('\n');
  await i.reply({ content, flags: MessageFlags.Ephemeral });
}

module.exports = { commands: [{ data, execute }], puzzleFor };
