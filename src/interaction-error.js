const { MessageFlags } = require('discord.js');

async function replyPrivately(i, content) {
  const payload = { content, allowedMentions: { parse: [] } };
  if (i.deferred && !i.replied && i.ephemeral === true) return i.editReply(payload);
  if (i.deferred && !i.replied && i.ephemeral === false && !i.isMessageComponent?.()) {
    // Complete the public defer before posting a follow-up with its own visibility.
    await i.editReply({ content: 'Zetacord could not finish this request.', allowedMentions: { parse: [] } });
  }
  const privatePayload = { ...payload, flags: MessageFlags.Ephemeral };
  if (i.deferred || i.replied) return i.followUp(privatePayload);
  return i.reply(privatePayload);
}
module.exports = { replyPrivately };
