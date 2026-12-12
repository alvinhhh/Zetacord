'use strict';

const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits, SlashCommandBuilder,
} = require('discord.js');
const { embed } = require('./administration/common');
const { body, label, plain, when } = require('./administration/display');

const kinds = {
  bug: { label: 'Bug report', channel: 'bugs', title: 'Bug Report from ', actions: ['review'] },
  suggest: { label: 'Suggestion', channel: 'pending_suggestions', title: 'Suggestion from ', actions: ['accept', 'deny'] },
};
const labels = { accept: 'Accept', deny: 'Deny', review: 'Mark reviewed' };
const status = { accept: 'Accepted', deny: 'Denied', review: 'Reviewed' };
const reviewing = new Set();
const noMentions = { parse: [] };

function configuredChannel(guild, config, key) {
  const channel = guild.channels.cache.get(config.channel?.[key]);
  return channel?.isSendable() ? channel : null;
}

function receipt(summary, post, channel, actor) {
  // A reporter may be allowed to submit to a staff channel they cannot read.
  if (!post?.id) return summary;
  const visible = channel?.permissionsFor?.(actor)?.has(PermissionFlagsBits.ViewChannel);
  const reference = visible && post.url ? `[View post](${post.url}) in <#${channel.id}>` : `Reference \`${post.id}\``;
  return { content: `${summary}\n${reference}`, allowedMentions: noMentions };
}

const commands = Object.entries(kinds).map(([name, kind]) => ({
  data: new SlashCommandBuilder().setName(name).setDescription(`Submit a ${kind.label.toLowerCase()} for review`)
    .addStringOption(o => o.setName('text').setDescription(kind.label).setRequired(true).setMaxLength(3500)),
  async execute(i, { config }) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const channel = configuredChannel(i.guild, config, kind.channel);
    if (!channel) return i.editReply({ content: `Ask an administrator to set \`channel.${kind.channel}\` to a channel where the bot can post.`, allowedMentions: noMentions });
    const text = plain(i.options.getString('text', true));
    if (!text) return i.editReply({ content: name === 'bug' ? 'Describe what happened and how to reproduce it.' : 'Describe the change you would like to see.', allowedMentions: noMentions });
    const card = embed({ config }).setTitle(kind.title + label(i.user.tag || i.user.username, 160, i.user.id))
      .setDescription(body(text, 4096)).addFields({ name: 'Status', value: 'Pending', inline: true },
        { name: 'Submitted by', value: `<@${i.user.id}> · ${when(Date.now())}` });
    if (name === 'suggest') card.setFooter({ text: 'React with 👍 or 👎 to vote. Administrators review suggestions.' });
    const row = new ActionRowBuilder().addComponents(kind.actions.map(action =>
      new ButtonBuilder().setCustomId(`report:${name}:${action}`).setLabel(labels[action])
        .setStyle(action === 'deny' ? ButtonStyle.Danger : ButtonStyle.Success)));
    const post = await channel.send({ embeds: [card], components: [row], allowedMentions: noMentions });
    let warning = '';
    if (name === 'suggest') {
      // Votes are optional when the bot lacks Add Reactions.
      const results = await Promise.allSettled(['👍', '👎'].map(async emoji => post.react(emoji)));
      if (results.some(result => result.status === 'rejected')) warning = ' Some voting reactions could not be added.';
    }
    await i.editReply(receipt(`${kind.label} submitted for review.${warning}`, post, channel, i.member));
  },
}));

async function review(message, actor, name, action, config) {
  const kind = kinds[name];
  if (actor.id !== config.client.owner && !actor.permissions.has(PermissionFlagsBits.Administrator)) {
    return 'Only a server administrator can review submissions.';
  }
  if (message.channelId !== config.channel?.[kind.channel] || message.author?.id !== message.client.user.id) {
    return 'This control is outside the configured review channel.';
  }
  if (reviewing.has(message.id)) return 'Someone is already reviewing this submission.';
  reviewing.add(message.id);
  try {
    // Refresh even when a queued interaction still carries the original pending embed.
    let fresh;
    try { fresh = await message.fetch(true); }
    catch (error) {
      if (Number(error.code) === 10008) return 'This post is no longer pending. Check the review channel for the outcome.';
      throw error;
    }
    const original = fresh.embeds[0];
    const pending = original?.fields?.some(f => ['Status', 'Information'].includes(f.name) && /\bPending\b/.test(f.value));
    if (!original?.title?.startsWith(kind.title) || !pending) return 'This submission has already been reviewed.';
    const submitted = original.fields.find(field => field.name === 'Submitted by' &&
      /^<@\d{17,20}> · <t:\d+:f> \(<t:\d+:R>\)$/.test(field.value));
    // Older reaction panels stored the reporter's raw name and Markdown.
    const title = submitted ? original.title : kind.title + label(original.title.slice(kind.title.length), 160, 'Unknown member');
    const description = submitted ? plain(original.description) : body(original.description, 4096);
    const result = embed({ config }).setTitle(title).setDescription(description || 'No description recorded.')
      .setColor(action === 'deny' ? 0xed4245 : 0x57f287)
      .addFields({ name: 'Status', value: status[action], inline: true },
        ...(submitted ? [submitted] : []), { name: 'Reviewed by', value: `<@${actor.id}> · ${when(Date.now())}` });
    const payload = { embeds: [result], components: [], allowedMentions: noMentions };
    let saved = fresh, destination = message.channel || fresh.channel;
    if (name === 'bug') {
      await fresh.edit(payload);
    } else {
      const destKey = action === 'accept' ? 'accepted_suggestions' : 'denied_suggestions';
      const dest = configuredChannel(message.guild, config, destKey);
      if (!dest) return `The suggestion is still pending. Configure \`channel.${destKey}\` before reviewing it.`;
      destination = dest;
      // Posting first preserves the pending submission if the destination is inaccessible.
      if (dest.id === fresh.channelId) {
        await fresh.edit(payload);
      } else {
        const posted = await dest.send({ ...payload, nonce: fresh.id, enforceNonce: true });
        saved = posted;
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
          if (error.code !== 10008) return receipt(`Suggestion ${status[action].toLowerCase()}. The resolved post is still in the pending channel.`, posted, dest, actor);
        }
      }
    }
    return receipt(`${kind.label} ${status[action].toLowerCase()}.`, saved, destination, actor);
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
