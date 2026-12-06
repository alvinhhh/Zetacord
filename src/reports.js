const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} = require('discord.js');

const kinds = {
  bug: { label: 'Bug report', channel: 'bugs', title: 'Bug Report from ', actions: ['review'] },
  suggest: { label: 'Suggestion', channel: 'pending_suggestions', title: 'Suggestion from ', actions: ['accept', 'deny'] },
};
const labels = { accept: 'Accept', deny: 'Deny', review: 'Mark reviewed' };
const status = { accept: 'Accepted', deny: 'Denied', review: 'Reviewed' };
const reviewing = new Set();

function configuredChannel(guild, config, key) {
  const channel = guild.channels.cache.get(config.channel[key]);
  return channel?.isSendable() ? channel : null;
}

const commands = Object.entries(kinds).map(([name, kind]) => ({
  data: new SlashCommandBuilder().setName(name).setDescription(`Submit a ${kind.label.toLowerCase()} for review`)
    .addStringOption(o => o.setName('text').setDescription(kind.label).setRequired(true).setMaxLength(3500)),
  async execute(i, { config }) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const channel = configuredChannel(i.guild, config, kind.channel);
    if (!channel) return i.editReply(`The server needs a ${kind.label.toLowerCase()} channel first.`);
    const text = i.options.getString('text', true).trim();
    if (!text) return i.editReply('Enter a description.');
    const embed = new EmbedBuilder().setColor(config.client.color).setTitle(kind.title + i.user.tag)
      .setDescription(text).addFields({ name: 'Status', value: 'Pending' }).setTimestamp();
    const row = new ActionRowBuilder().addComponents(kind.actions.map(action =>
      new ButtonBuilder().setCustomId(`report:${name}:${action}`).setLabel(labels[action])
        .setStyle(action === 'deny' ? ButtonStyle.Danger : ButtonStyle.Success)));
    const post = await channel.send({ embeds: [embed], components: [row] });
    if (name === 'suggest') {
      // Votes are optional when the bot lacks Add Reactions.
      await Promise.allSettled(['👍', '👎'].map(emoji => post.react(emoji)));
    }
    await i.editReply(`${kind.label} submitted.`);
  },
}));

async function review(message, actor, name, action, config) {
  const kind = kinds[name];
  if (actor.id !== config.client.owner && !actor.permissions.has(PermissionFlagsBits.Administrator)) {
    return 'Only a server administrator can review submissions.';
  }
  if (message.channelId !== config.channel[kind.channel] || message.author?.id !== message.client.user.id) {
    return 'This control is outside the configured review channel.';
  }
  if (reviewing.has(message.id)) return 'Someone is already reviewing this submission.';
  reviewing.add(message.id);
  try {
    // Refresh even when a queued interaction still carries the original pending embed.
    const fresh = await message.fetch(true);
    const original = fresh.embeds[0];
    const pending = original?.fields.some(f => ['Status', 'Information'].includes(f.name) && /\bPending\b/.test(f.value));
    if (!original?.title?.startsWith(kind.title) || !pending) return 'This submission has already been reviewed.';
    const result = new EmbedBuilder().setTitle(original.title).setDescription(original.description)
      .setColor(config.client.color).addFields({ name: 'Status', value: status[action] })
      .setFooter({ text: `Reviewed by ${actor.user.tag}` }).setTimestamp();
    const payload = { embeds: [result], components: [] };
    if (name === 'bug') {
      await fresh.edit(payload);
    } else {
      const destKey = action === 'accept' ? 'accepted_suggestions' : 'denied_suggestions';
      const dest = configuredChannel(message.guild, config, destKey);
      if (!dest) return 'Configure the destination channel before reviewing this suggestion.';
      // Posting first preserves the pending submission if the destination is inaccessible.
      if (dest.id === fresh.channelId) {
        await fresh.edit(payload);
      } else {
        const posted = await dest.send({ ...payload, nonce: fresh.id, enforceNonce: true });
        try {
          await fresh.edit({ ...payload, content: `[Review result](${posted.url})` });
        } catch (error) {
          // An edit can succeed at Discord even if its HTTP response is lost.
          const current = await fresh.fetch(true);
          if (!current.content?.includes(posted.url)) {
            await posted.delete();
            throw error;
          }
        }
        try {
          await fresh.delete();
        } catch (error) {
          if (error.code !== 10008) return 'Review saved. The resolved post is still in the pending channel.';
        }
      }
    }
    return `${kind.label} marked ${status[action].toLowerCase()}.`;
  } finally {
    reviewing.delete(message.id);
  }
}

async function component(i, { config }) {
  const match = /^report:(bug|suggest):(review|accept|deny)$/.exec(i.customId);
  if (!match || !kinds[match[1]].actions.includes(match[2])) return false;
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await i.editReply(await review(i.message, i.member, match[1], match[2], config));
  return true;
}

async function reaction(reaction, user, { config }) {
  const message = reaction.message;
  if (message.author?.id !== message.client.user.id || message.components.length) return;
  const name = Object.keys(kinds).find(key => message.channelId === config.channel[kinds[key].channel] &&
    message.embeds[0]?.title?.startsWith(kinds[key].title));
  const action = name === 'bug' ? { '✅': 'review' }[reaction.emoji.name] : { '✅': 'accept', '❎': 'deny' }[reaction.emoji.name];
  if (!name || !action) return;
  const member = await message.guild.members.fetch(user.id);
  await review(message, member, name, action, config);
}

module.exports = { commands, component, reaction };
