const { MessageFlags } = require('discord.js');

const fallback = 'Zetacord could not finish this action. Check the current state before trying again.';
const guidance = new Map([
  [50013, 'Zetacord is missing permissions. Ask a moderator to check its channel permissions and role position.'],
  [50001, 'Zetacord can’t access that channel or resource. Ask a moderator to check its access, including View Channel.'],
  [50007, 'Discord couldn’t deliver the direct message. Check whether you allow DMs from this server.'],
  [10003, 'That channel is unavailable. Choose an existing channel and try again.'],
  [10007, 'That member is no longer available. Choose a current server member.'],
  [10008, 'That message is no longer available. Open the latest message or run the command again.'],
  [10062, 'This interaction expired. Check whether the action went through before running the command again.'],
  [50035, 'Discord rejected part of the request. Check the inputs and their lengths. If it happens again, tell a moderator which command you used.'],
]);

function numeric(value) {
  return typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
}

function interactionErrorMessage(error) {
  // Discord errors may include a token in the URL and user input in the request body.
  const code = numeric(error?.code ?? error?.rawError?.code);
  const rateLimited = typeof error?.name === 'string' && /^RateLimitError(?:$|\[)/.test(error.name);
  if (rateLimited || numeric(error?.status ?? error?.statusCode) === 429 || [429, 20028, 20029].includes(code)) {
    // The API uses seconds. discord.js RateLimitError uses milliseconds.
    const retry = error?.rawError?.retry_after ?? error?.retry_after;
    const seconds = Math.ceil(retry == null ? numeric(error?.retryAfter) / 1000 : numeric(retry));
    const wait = seconds > 0 && seconds <= 86400 ? `in ${seconds} second${seconds === 1 ? '' : 's'}` : 'shortly';
    return `Discord’s rate limit is active. Try again ${wait}.`;
  }
  if (guidance.has(code)) return guidance.get(code);
  if (error?.expose === true && (error.code == null || error.code === 'USER_INPUT') &&
      error.status == null && error.statusCode == null &&
      !error.rawError && !error.request && !error.requestBody && !error.response && !error.url &&
      typeof error.message === 'string' && error.message.trim()) return error.message;
  return fallback;
}

async function replyPrivately(i, content) {
  const text = typeof content === 'string' ? content : interactionErrorMessage(content);
  const payload = {
    content: text.length <= 2000 ? text : text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '') + '…',
    allowedMentions: { parse: [] },
  };
  if (i.deferred && !i.replied && i.ephemeral === true) return i.editReply(payload);
  if (i.deferred && !i.replied && i.ephemeral === false && !i.isMessageComponent?.()) {
    // Complete the public defer before posting a follow-up with its own visibility.
    await i.editReply({ content: 'Zetacord could not finish this request.', allowedMentions: { parse: [] } });
  }
  const privatePayload = { ...payload, flags: MessageFlags.Ephemeral };
  if (i.deferred || i.replied) return i.followUp(privatePayload);
  return i.reply(privatePayload);
}
module.exports = { interactionErrorMessage, replyPrivately };
