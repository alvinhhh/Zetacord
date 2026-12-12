const { createHash } = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { bar } = require('../arcade/format');

// The first answer in each entry is correct. Questions and choices are shuffled for each game.
const questions = [
  ['Which planet has the shortest year?', 'Mercury', 'Venus', 'Mars', 'Jupiter'],
  ['Which of these is a prime number?', '29', '21', '33', '39'],
  ['What does a seismometer measure?', 'Ground motion', 'Air pressure', 'Wind speed', 'Ocean salinity'],
  ['Which chess piece can jump over occupied squares?', 'Knight', 'Bishop', 'Rook', 'Queen'],
  ['Which element has the symbol Fe?', 'Iron', 'Fluorine', 'Francium', 'Lead'],
  ['Which instrument typically has 88 keys?', 'Piano', 'Oboe', 'Clarinet', 'Cello'],
  ['Which ocean borders both Japan and California?', 'Pacific', 'Atlantic', 'Arctic', 'Indian'],
  ['Which number is written XIV in Roman numerals?', '14', '16', '24', '19'],
  ['Which animal is a mammal?', 'Dolphin', 'Penguin', 'Stingray', 'Seahorse'],
  ['Who wrote The Hobbit?', 'J. R. R. Tolkien', 'C. S. Lewis', 'Ursula K. Le Guin', 'Mary Shelley'],
  ['How many edges does a cube have?', '12', '6', '8', '16'],
  ['Which gas accounts for most of Earth’s atmosphere?', 'Nitrogen', 'Oxygen', 'Argon', 'Carbon dioxide'],
  ['How many squares are on a standard chessboard?', '64', '32', '81', '48'],
  ['Which of these languages uses the Hangul alphabet?', 'Korean', 'Greek', 'Thai', 'Japanese'],
  ['Which color of visible light has the longest wavelength?', 'Red', 'Blue', 'Green', 'Violet'],
];
const rounds = 3;
const explanations = {
  Mercury: 'Mercury is closest to the Sun and completes an orbit in about 88 Earth days.',
  29: 'Only 1 and 29 divide 29 evenly. The other three choices are multiples of 3.',
  'Ground motion': 'A seismometer records movement of the ground as seismic waves pass.',
  Knight: 'The knight moves in an L and can jump over pieces along the way.',
  Iron: 'Fe comes from ferrum, the Latin word for iron.',
  Piano: 'A standard piano has 52 white keys and 36 black keys.',
  Pacific: 'The Pacific lies east of Japan and west of California.',
  14: 'X is 10 and IV is 4. Together they make 14.',
  Dolphin: 'Dolphins breathe air and nurse their young with milk.',
  'J. R. R. Tolkien': 'Tolkien introduced Bilbo Baggins in The Hobbit before writing The Lord of the Rings.',
  12: 'A cube has 4 edges on top, 4 on the bottom and 4 joining the two faces.',
  Nitrogen: 'Nitrogen makes up about 78% of dry air.',
  64: 'A standard board has 8 ranks and 8 files. 8 × 8 gives 64 squares.',
  Korean: 'Hangul letters form syllable blocks used to write Korean.',
  Red: 'Visible wavelengths run from shorter violet waves to longer red waves.',
};

function shuffle(values, key) {
  const copy = [...values];
  const bytes = createHash('sha256').update(key).digest();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = bytes[i % bytes.length] % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function question(seed, round) {
  const [text, ...answers] = shuffle(questions, seed)[round];
  return { text, correct: answers[0], choices: shuffle(answers, `${seed}/${round}`) };
}

function display(owner, seed, end, round, score, feedback, streak = 0, explanation) {
  const { text, choices } = question(seed, round);
  const parts = [feedback, `**Trivia · ${round + 1}/${rounds}** · Ends <t:${end}:R>`,
    `${bar(round, rounds, rounds)} ${score} correct · Streak ${streak}`].filter(Boolean);
  const embed = { title: text, color: 0x4385db };
  if (explanation) embed.footer = { text: `Previous answer · ${explanation}` };
  return { content: parts.join('\n'), embeds: [embed], allowedMentions: { parse: [] },
    components: [new ActionRowBuilder().addComponents(choices.map((choice, n) =>
    new ButtonBuilder().setCustomId(`quiz:${owner}:${seed}:${end}:${round}:${score}:${n}`)
      .setLabel(choice).setStyle(ButtonStyle.Secondary))) ] };
}

function move(i, fields, now, message = i.message) {
  const [owner, seed, endText, roundText, scoreText, indexText] = fields;
  if (i.user.id !== owner) return { error: 'Start your own round with /trivia.' };
  if (fields.length !== 6 || !/^\d{17,20}$/.test(owner) || !/^[a-f0-9]{12}$/.test(seed) ||
      !/^\d{1,12}$/.test(endText) || !/^[0-2]$/.test(roundText) || !/^[0-2]$/.test(scoreText) ||
      !Number.isSafeInteger(now) || now < 0 || Number(endText) <= 0 ||
      Number(scoreText) > Number(roundText) || !/^[0-3]$/.test(indexText)) {
    return { error: 'This quiz control is out of date. Start another with /trivia.' };
  }
  if (now >= Number(endText)) return { content: 'This quiz expired. Start another with /trivia.', components: [], embeds: [] };
  const round = Number(roundText);
  const { correct, choices } = question(seed, round);
  const won = choices[Number(indexText)] === correct;
  const score = Number(scoreText) + Number(won);
  const feedback = won ? `Correct · **${correct}**` : `Answer · **${correct}** · You chose ${choices[Number(indexText)]}`;
  // In a three-question game only a split first pair is ambiguous. Its most recent
  // feedback survives restarts on the bot's message. Scoring relies solely on the control.
  const prior = Number(scoreText) === round ? round : Number(scoreText) === 1 && message?.content?.startsWith('Correct ·') ? 1 : 0;
  const streak = won ? prior + 1 : 0;
  const explanation = explanations[correct];
  if (round + 1 === rounds) return {
    content: `${feedback}\n**Final score: ${score}/${rounds}** · Streak ${streak}`,
    embeds: [{ color: score === rounds ? 0x27886f : 0x4385db, title: `${bar(score, rounds, rounds)} ${score === rounds ? 'Perfect round' : 'Quiz complete'}`,
      description: explanation, footer: { text: 'Play again with /trivia' } }],
    components: [], allowedMentions: { parse: [] },
  };
  return display(owner, seed, Number(endText), round + 1, score, feedback, streak, explanation);
}
module.exports = { display, move, shuffle };
