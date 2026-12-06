const sections = [
  ['General', require('./general')],
  ['Automation', require('./automation')],
  ['Community', require('./reports')],
  ['Moderation', require('./moderation')],
  ['Moderation', require('./escalation')],
  ['Administration and staff', require('./administration')],
  ['Tickets', require('./tickets')],
  ['Tickets', require('./ticket-panels')],
  ['Games and fun', require('./games')],
  ['Games and fun', require('./collection')],
  ['Games and fun', require('./arena')],
  ['Games and fun', require('./arcade')],
  ['Games and fun', require('./market')],
  ['Games and fun', require('./game-shortcuts')],
  ['Music', require('./music')],
  ['Community', require('./engagement')],
  ['Member tools', require('./member-tools')],
  ['Server management', require('./voice-links')],
  ['Server management', require('./server-management')],
  ['Feeds', require('./feeds')],
  ['Server management', require('./dashboard')],
  ['Automation', require('./workflows')],
  ['Automation', require('./macros')],
  ['Community', require('./personalization')],
  ['Community', require('./membership')],
  ['Community', require('./social')],
  ['Games and fun', require('./creative')],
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
