const sections = [
  ['General', require('./general')],
  ['Community', require('./reports')],
  ['Moderation', require('./moderation')],
  ['Administration and staff', require('./administration')],
  ['Tickets', require('./tickets')],
  ['Games and fun', require('./games')],
];

const commands = new Map();
for (const [section, feature] of sections) {
  for (const command of feature.commands) {
    const { name } = command.data;
    if (commands.has(name)) throw new Error(`Duplicate command /${name}.`);
    commands.set(name, { ...command, section });
  }
}
module.exports = { commands, features: sections.map(([, feature]) => feature) };
