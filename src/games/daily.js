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

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_scramble_progress (
    guild TEXT NOT NULL, user TEXT NOT NULL, last_day INTEGER NOT NULL, streak INTEGER NOT NULL,
    best INTEGER NOT NULL, solved INTEGER NOT NULL, PRIMARY KEY(guild,user)
  ) STRICT`);
}

function progress(db, guild, user, day, correct) {
  if (!db || !guild || !user) return null;
  // A single conditional write covers simultaneous solves and stale deliveries.
  if (correct) db.prepare(`INSERT INTO daily_scramble_progress VALUES(?,?,?,1,1,1)
    ON CONFLICT(guild,user) DO UPDATE SET last_day=excluded.last_day,
      streak=CASE WHEN excluded.last_day=last_day+1 THEN streak+1 ELSE 1 END,
      best=MAX(best,CASE WHEN excluded.last_day=last_day+1 THEN streak+1 ELSE 1 END), solved=solved+1
    WHERE excluded.last_day>last_day`).run(guild, user, day);
  const row = db.prepare('SELECT * FROM daily_scramble_progress WHERE guild=? AND user=?').get(guild, user);
  if (!row || row.last_day > day) return null;
  return { ...row, streak: row.last_day < day - 1 ? 0 : row.streak };
}

async function execute(i, context) {
  const send = payload => i.reply({ ...payload, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (!(i.createdAt instanceof Date) || !Number.isFinite(i.createdAt.getTime()))
    return send({ content: 'This puzzle request is out of date. Start another with /daily.' });
  const puzzle = puzzleFor(i.createdAt);
  const day = puzzle.next / 86400 - 1;
  const guess = i.options.getString('guess')?.trim().toLowerCase();
  const correct = guess === puzzle.answer;
  const stats = progress(context?.db, i.guildId, i.user?.id, day, correct);
  const solved = correct || stats?.last_day === day;
  const timer = `Next puzzle <t:${puzzle.next}:R>`;
  const fields = [];
  if (stats) fields.push({ name: 'Daily streak', value:
    `**${stats.streak} day${stats.streak === 1 ? '' : 's'}** · Best ${stats.best} · ${stats.solved.toLocaleString('en-US')} solved` +
    (!solved && stats.streak ? '\nSolve today to keep the streak.' : '') });
  if (solved) return send({
    content: `Solved: **${puzzle.answer.toUpperCase()}** · ${timer}`,
    embeds: [{ color: 0x27886f, title: 'Daily scramble complete', description: puzzle.clue, fields }],
  });
  const lettersMatch = guess && [...guess].sort().join('') === [...puzzle.answer].sort().join('');
  const hint = lettersMatch ? 'All letters match. Check the order.' : `Use all ${puzzle.answer.length} letters exactly once.`;
  return send({
    content: [guess && `Try another word. ${hint}`, 'Submit your answer with \`/daily guess\`.'].filter(Boolean).join('\n'),
    embeds: [{ color: 0x4385db, title: `Daily scramble · ${puzzle.answer.length} letters`,
      description: `**${puzzle.scramble.toUpperCase().split('').join(' ')}**\n${puzzle.clue}\n${timer}`, fields }],
  });
}

module.exports = { init, commands: [{ data, execute }], puzzleFor };
