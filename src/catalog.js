const { ContextMenuCommandBuilder, ApplicationCommandType, PermissionFlagsBits, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const { InputError } = require('./engagement/store');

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
  ['Games and fun', require('./games/wordle')],
  ['Games and fun', require('./games/boardgame')],
  ['Games and fun', require('./games/cards')],
  ['Games and fun', require('./games/poker')],
  ['Games and fun', require('./games/party')],
  ['Games and fun', require('./collection')],
  ['Games and fun', require('./creatures')],
  ['Games and fun', require('./arena')],
  ['Games and fun', require('./arcade')],
  ['Games and fun', require('./market')],
  ['Games and fun', require('./game-shortcuts')],
  ['Music', require('./music')],
  ['Music', require('./music-quiz')],
  ['Community', engagement],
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
const reroll = new ContextMenuCommandBuilder().setName('Reroll giveaway').setType(ApplicationCommandType.Message)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild).setDMPermission(false);
const messageActions = new Map([[reroll.name, {
  data: reroll,
  async execute(i, context) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const payload = await engagement.rerollMessage(i, context);
      await i.editReply(payload);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      await i.editReply({ content: error.message, allowedMentions: { parse: [] } });
    }
  },
}]]);
module.exports = { commands, messageActions, features: sections.map(([, feature]) => feature) };
