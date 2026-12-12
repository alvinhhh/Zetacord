'use strict';

// Convert the DISCO study's XML on stdin to event shapes. Never retain
// message text, author names, timestamps, or Discord identifiers.
const { SaxesParser } = require('saxes');
const parser = new SaxesParser();
const authors = new Map(), rows = [];
let field, timestamp, user, length, start;
parser.on('opentag', ({ name }) => {
  field = name;
  if (name === 'message') { timestamp = user = undefined; length = 0; }
});
parser.on('text', text => {
  if (field === 'user') user = text;
  if (field === 'ts') timestamp = Date.parse(text + 'Z');
  if (field === 'text') length += text.length;
});
parser.on('closetag', ({ name }) => {
  field = undefined;
  if (name !== 'message' || !user || !Number.isFinite(timestamp)) return;
  if (!authors.has(user)) authors.set(user, authors.size);
  start ??= timestamp;
  rows.push([timestamp - start, authors.get(user), Math.min(2000, length)]);
});
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => parser.write(chunk));
process.stdin.on('end', () => {
  parser.close();
  if (rows.length < 4096) throw new Error('Expected at least 4,096 complete messages.');
  rows.sort((a,b) => a[0] - b[0]);
  let first = 0, shortest = Infinity;
  for (let i = 0; i + 4096 <= rows.length; i++) {
    const elapsed = rows[i + 4095][0] - rows[i][0];
    if (elapsed < shortest) { first = i; shortest = elapsed; }
  }
  const batch = rows.slice(first, first + 4096);
  const lengths = batch.map(r => r[2]).sort((a,b) => a-b);
  console.error(JSON.stringify({ messages: rows.length, participants: authors.size, windowMs: shortest,
    active: new Set(batch.map(r => r[1])).size, medianLength: lengths[2048], p95Length: lengths[3891] }));
  process.stdout.write(JSON.stringify(batch.map(([at, id, n]) => [at - batch[0][0], id, n])));
});
