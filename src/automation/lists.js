'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { home, fail, noMentions } = require('./safety');

// Build pages from whole rows. The button stores only the destination page and
// owner. Each click rechecks access and rebuilds the list from current records.
function privateLists(namespace, loaders, authorizePage) {
  const prefix = `listing:${namespace}:`;
  async function show(i, context, kind, requested = 1) {
    const { title, rows, empty, hint } = await loaders[kind](i, context);
    const pages = [];
    let lines = [], size = 0;
    for (const line of rows) {
      if (lines.length && (lines.length === 10 || size + line.length > 1800)) {
        pages.push(lines.join('\n'));
        lines = []; size = 0;
      }
      lines.push(line);
      size += line.length + 1;
    }
    if (lines.length) pages.push(lines.join('\n'));
    const page = Math.min(requested, pages.length);
    const components = [];
    if (pages.length > 1) {
      const button = (label, n) => new ButtonBuilder()
        .setCustomId(`${prefix}${kind}:${i.user.id}:${n}`).setLabel(label)
        .setStyle(ButtonStyle.Secondary).setDisabled(n < 1 || n > pages.length);
      components.push(new ActionRowBuilder().addComponents(button('Previous', page - 1), button('Next', page + 1)));
    }
    const heading = `**${title} · ${rows.length}**${pages.length > 1 ? `  ·  Page ${page}/${pages.length}` : ''}`;
    const content = page ? `${heading}\n${pages[page - 1]}${hint ? `\n${hint}` : ''}` : empty;
    return i.editReply({ content, components, allowedMentions: noMentions });
  }
  async function component(i, context) {
    if (!i.customId?.startsWith(prefix)) return false;
    const [kind, user, page, ...extra] = i.customId.slice(prefix.length).split(':');
    if (!i.isButton?.() || !home(i.guild, context) || i.guildId !== i.guild.id || i.user.id !== user ||
        !i.message?.flags?.has(MessageFlags.Ephemeral) || !i.message.author?.id || i.message.author.id !== (context.client ?? i.client)?.user?.id ||
        !Object.hasOwn(loaders, kind) || extra.length || !/^[1-9]\d{0,2}$/.test(page))
      fail('This list is unavailable. Run the list command again.');
    await i.deferUpdate();
    await authorizePage?.(i, context, kind);
    await show(i, context, kind, Number(page));
    return true;
  }
  return { show, component };
}

module.exports = { privateLists };
