const { commands } = require('../src/catalog');

function leaves(command, path = command.name) {
  const options = command.options || [];
  const children = options.filter((o) => o.type === 1 || o.type === 2);
  if (children.length) return children.flatMap((child) => leaves(child, path + ' ' + child.name));
  const args = options.map((o) => (o.required ? '<' + o.name + '>' : '[' + o.name + ']'));
  return [{ usage: '/' + [path, ...args].join(' '), description: command.description }];
}

function reference(registry) {
  const groups = new Map();
  for (const entry of registry.values()) {
    if (!groups.has(entry.section)) groups.set(entry.section, []);
    groups.get(entry.section).push(...leaves(entry.data.toJSON()));
  }
  const count = [...groups.values()].reduce((n, rows) => n + rows.length, 0);
  const lines = [
    '# Slash commands',
    '',
    registry.size +
      ' top-level commands with ' +
      count +
      ' callable command paths. Angle brackets indicate required arguments. Square brackets indicate optional arguments. The Discord command picker shows available values.',
    '',
  ];
  for (const [section, rows] of groups) {
    lines.push('## ' + section, '', '| Command | Action |', '| --- | --- |');
    for (const r of rows.sort((a, b) => a.usage.localeCompare(b.usage, 'en')))
      lines.push('| `' + r.usage + '` | ' + r.description.replaceAll('|', '\\|') + ' |');
    lines.push('');
  }
  return lines.join('\n');
}
if (require.main === module) process.stdout.write(reference(commands));
module.exports = { leaves, reference };
