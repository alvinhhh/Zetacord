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

test('whitespace-only guesses show the puzzle without an incorrect-answer message', async () => {
  let reply;
  await commands[0].execute({ createdAt: new Date('2026-12-06T19:00:00Z'), options: { getString: () => ' \n\t ' }, reply: p => { reply = p; } });
  assert.ok(!reply.content.includes('Try another word')); assert.match(reply.content, /Submit your answer/); assert.equal(reply.flags, MessageFlags.Ephemeral);
});
test('invalid puzzle dates fail explicitly and slash requests recover privately', async () => {
  for (const date of [new Date(NaN), null, undefined, '2026-12-06']) assert.throws(() => puzzleFor(date), /valid puzzle date/);
  let reply; await commands[0].execute({ createdAt: new Date(NaN), reply: p => { reply = p; } });
  assert.match(reply.content, /out of date/); assert.equal(reply.flags, MessageFlags.Ephemeral);
  assert.equal(commands[0].data.toJSON().dm_permission, false);
});

test('daily streaks count one solve per UTC day across restarts, skip days and isolate servers and members', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const daily = require('../src/games/daily');
  const { mkdtempSync, rmSync } = require('node:fs');
  const { join } = require('node:path');
  const dir = mkdtempSync(join(require('node:os').tmpdir(), 'daily-streak-')), path = join(dir, 'state.sqlite');
  let db = new DatabaseSync(path); daily.init(db);
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
  const start = Date.UTC(2026, 11, 11), day = 86400000;
  const run = async (at, type, guildId = 'guild', id = 'user') => {
    const createdAt = new Date(start + at), puzzle = puzzleFor(createdAt);
    const guess = type === 'solve' ? puzzle.answer : type === 'same' ? puzzle.scramble : type;
    let payload;
    await commands[0].execute({ createdAt, guildId, user: { id }, options: { getString: () => guess }, reply: p => { payload = p; } }, { db });
    assert.equal(payload.flags, 64); assert.deepEqual(payload.allowedMentions.parse, []);
    return payload;
  };
  const first = await run(0, 'same');
  assert.match(first.content, /All letters match/);
  assert.match(first.embeds[0].description, /Next puzzle <t:\d+:R>/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daily_scramble_progress').get().n, 0);
  const attempts = await Promise.all([run(day - 1, 'solve'), run(day - 1, 'solve')]);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual(await run(day - 1), attempts[0]);
  db.close(); db = new DatabaseSync(path); daily.init(db);
  assert.match((await run(day)).embeds[0].fields[0].value, /1 day.*Best 1 · 1 solved.*\nSolve today/);
  const second = await run(day, 'solve');
  assert.match(second.embeds[0].fields[0].value, /2 days.*Best 2 · 2 solved/);
  assert.equal((await run(day, null, 'other')).embeds[0].fields.length, 0);
  assert.equal((await run(day, null, 'guild', 'other')).embeds[0].fields.length, 0);
  assert.match((await run(3 * day, 'wrong')).embeds[0].fields[0].value, /0 days/);
  assert.match((await run(3 * day, 'solve')).embeds[0].fields[0].value, /1 day.*Best 2 · 3 solved/);
  await run(2 * day, 'solve');
  assert.equal(db.prepare('SELECT solved FROM daily_scramble_progress').get().solved, 3);
});
