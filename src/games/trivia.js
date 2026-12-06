const { createHash } = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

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

function display(owner, seed, end, round, score, feedback) {
  const { text, choices } = question(seed, round);
  const parts = [feedback, `**Trivia · ${round + 1}/${rounds}** · Ends <t:${end}:R>`, text].filter(Boolean);
  return { content: parts.join('\n'), components: [new ActionRowBuilder().addComponents(choices.map((choice, n) =>
    new ButtonBuilder().setCustomId(`quiz:${owner}:${seed}:${end}:${round}:${score}:${n}`)
      .setLabel(choice).setStyle(ButtonStyle.Secondary))) ] };
}

function move(i, fields, now) {
  const [owner, seed, endText, roundText, scoreText, indexText] = fields;
  if (i.user.id !== owner) return { error: 'Start your own round with /trivia.' };
  if (fields.length !== 6 || !/^\d{17,20}$/.test(owner) || !/^[a-f0-9]{12}$/.test(seed) ||
      !/^\d{1,12}$/.test(endText) || !/^[0-2]$/.test(roundText) || !/^[0-2]$/.test(scoreText) ||
      !Number.isSafeInteger(now) || now < 0 || Number(endText) <= 0 ||
      Number(scoreText) > Number(roundText) || !/^[0-3]$/.test(indexText)) {
    return { error: 'This quiz control is out of date. Start another with /trivia.' };
  }
  if (now >= Number(endText)) return { content: 'This quiz expired. Start another with /trivia.', components: [] };
  const round = Number(roundText);
  const { correct, choices } = question(seed, round);
  const won = choices[Number(indexText)] === correct;
  const score = Number(scoreText) + Number(won);
  const feedback = won ? `Correct · ${correct}` : `Answer · ${correct}`;
  if (round + 1 === rounds) return { content: `${feedback}\n**Final score: ${score}/${rounds}**`, components: [] };
  return display(owner, seed, Number(endText), round + 1, score, feedback);
}
module.exports = { display, move, shuffle };
