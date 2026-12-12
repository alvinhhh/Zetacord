'use strict';

// Alternate the running order and use fresh processes to isolate module loading,
// native allocations, and SQLite files. Compare identical semantic results first.
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { resolve, join } = require('node:path');
const baseline = process.env.ZETA_BENCH_ROOT;
const current = resolve(__dirname, '..');
const rounds = Number(process.env.ZETA_BENCH_ROUNDS ?? 3);
assert(baseline && resolve(baseline) !== current, 'Set ZETA_BENCH_ROOT to an extracted baseline archive');
assert(Number.isInteger(rounds) && rounds >= 3 && rounds % 2 === 1, 'Use an odd number of runs, at least 3');
const runs = { before: [], after: [] };
for (let n = 0; n < rounds; n++) {
  for (const key of n % 2 ? ['after', 'before'] : ['before', 'after']) {
    const output = execFileSync(process.execPath, ['--expose-gc', '--no-warnings', join(__dirname, 'bench.js')], {
      encoding: 'utf8', env: { ...process.env, ZETA_BENCH_ROOT: key === 'before' ? baseline : current },
    });
    runs[key].push(JSON.parse(output));
    console.error(`Completed ${key} run ${n + 1} of ${rounds}`);
  }
}
function median(values) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}
const reference = runs.before[0], summary = {}, regressions = [];
for (const record of [...runs.before, ...runs.after]) {
  assert.equal(record.help.digest, reference.help.digest);
  assert.equal(record.configured.xp, reference.configured.xp);
  assert.equal(record.voice.awarded, reference.voice.awarded);
  assert.equal(record.trace, reference.trace);
}
for (const [name, group] of Object.entries(reference)) {
  if (!group.count) continue;
  const metrics = summary[name] = {};
  for (const [key, value] of Object.entries(group)) {
    if (typeof value !== 'number') continue;
    const read = runs => median(runs.map(row => row[name][key]));
    metrics[key] = { before: read(runs.before), after: read(runs.after) };
  }
  metrics.speedup = +(metrics.ms.before / metrics.ms.after).toFixed(2);
  // Keep host jitter away from fast unit tests. Only compare sizable samples.
  for (const key of ['cpuMs', 'databaseBytes', 'bytes', 'lookups', 'prepares']) {
    const pair = metrics[key];
    if (!pair || (key === 'cpuMs' && pair.before < 50)) continue;
    if (pair.after > pair.before * (key === 'cpuMs' ? 1.25 : 1.05)) regressions.push(name + '.' + key);
  }
}
console.log(JSON.stringify({ node: reference.node, trace: reference.trace, rounds, summary, regressions, runs }, null, 2));
if (regressions.length) process.exitCode = 1;
