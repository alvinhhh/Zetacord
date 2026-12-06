const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { commands, puzzleFor } = require('../src/games/daily');

test('the daily puzzle changes at midnight UTC and every scramble preserves the letters', () => {
  const start = Date.UTC(2026, 11, 6);
  const seen = new Set();
  for (let day = 0; day < 32; day++) {
    const midnight = start + day * 86_400_000;
    const puzzle = puzzleFor(new Date(midnight));
    assert.deepEqual(puzzleFor(new Date(midnight + 86_399_999)), puzzle);
    assert.equal(puzzle.next * 1000, midnight + 86_400_000);
    assert.notEqual(puzzle.answer, puzzle.scramble);
    assert.deepEqual([...puzzle.answer].sort(), [...puzzle.scramble].sort());
    seen.add(puzzle.answer);
  }
  assert.equal(seen.size, 32);
});

test('guesses are private and accept the answer regardless of case', async () => {
  const createdAt = new Date('2026-12-06T19:00:00Z');
  const answer = puzzleFor(createdAt).answer;
  const replies = [];
  for (const guess of [null, 'wrong', '  ' + answer.toUpperCase() + ' ']) {
    await commands[0].execute({ createdAt, options: { getString: () => guess }, reply: p => replies.push(p) });
  }
  assert.ok(replies.every(p => p.flags === MessageFlags.Ephemeral));
  assert.match(replies[0].content, /Submit your answer/);
  assert.match(replies[1].content, /Try another word/);
  assert.match(replies[2].content, /Solved/);
});
