'use strict';
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { combat } = require('./game');
const { noMentions } = require('../automation/safety');
const safe = text => String(text).replace(/([\\`*_~|>])/g, '\\$1');
function board(row) {
  const state = combat(row);
  const line = (user, f) => `<@${user}> · ${safe(f.name)}\nVitality ${f.hp}/${f.max} · Focus ${f.focus}/3 · Ward ${f.shield}`;
  const embed = { title: row.state === 'pending' ? 'Arena challenge' : 'Character arena', color: 3447003,
    description: `${line(row.a, state.a)}\n\n${line(row.b, state.b)}`,
    fields: [{ name: 'Status', value: row.state === 'pending' ? `Waiting for <@${row.b}> to accept.` : row.state === 'active' ? `<@${row.next_user}>'s turn · Action ${row.turns + 1}/24` : `${row.result ?? row.state}\n${row.winner ? `Winner: <@${row.winner}>` : 'No winner.'}${row.rated ? '\nRankings updated.' : '\nNo ranking changes.'}` }],
    footer: { text: `Match ${row.id.slice(0, 8)} · ${row.state}` } };
  if (['pending', 'active'].includes(row.state)) embed.fields.push({ name: 'Clock', value: `<t:${Math.ceil(row.expires / 1000)}:R>` });
  if (row.result && row.state === 'active') embed.fields.push({ name: 'Last action', value: row.result.slice(0, 1024) });
  const button = (action, label, style = ButtonStyle.Primary, disabled = false) => new ButtonBuilder().setCustomId(`arena:${row.id}:${row.version}:${action}`).setLabel(label).setStyle(style).setDisabled(disabled);
  const buttons = row.state === 'pending' ? [button('accept', 'Accept'), button('decline', 'Decline', ButtonStyle.Secondary), button('withdraw', 'Withdraw', ButtonStyle.Secondary)] : row.state === 'active' ? [button('strike', 'Strike'), button('ward', 'Ward'), button('arc', 'Arc · 2 focus', ButtonStyle.Primary, (row.next_user === row.a ? state.a : state.b).focus < 2), button('mend', 'Mend · 2 focus', ButtonStyle.Secondary, (row.next_user === row.a ? state.a : state.b).focus < 2), button('concede', 'Concede', ButtonStyle.Danger)] : [];
  return { embeds: [embed], components: buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [], allowedMentions: noMentions };
}
module.exports = { board };
