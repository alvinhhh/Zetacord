const { randomInt } = require('node:crypto');

function sample(entries, count, random = randomInt) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 20 || !Array.isArray(entries) || entries.length > 10000 ||
    entries.some(entry => typeof entry.user !== 'string' || !Number.isSafeInteger(entry.weight) || entry.weight < 1 || entry.weight > 100) ||
    new Set(entries.map(entry => entry.user)).size !== entries.length) throw new RangeError('Invalid giveaway sampling pool.');
  const pool = entries.slice(); const winners = [];
  while (winners.length < count && pool.length) {
    const total = pool.reduce((sum, entry) => sum + entry.weight, 0);
    let ticket = random(total); let index = 0;
    if (!Number.isSafeInteger(ticket) || ticket < 0 || ticket >= total) throw new RangeError('Invalid giveaway random ticket.');
    while (ticket >= pool[index].weight) { ticket -= pool[index].weight; index++; }
    winners.push(pool[index].user); pool[index] = pool[pool.length - 1]; pool.pop();
  }
  return winners;
}

module.exports = { sample };
