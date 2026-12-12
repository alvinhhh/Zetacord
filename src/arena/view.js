'use strict';
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { combat, MAX_TURNS } = require('./game');
const { noMentions } = require('../automation/safety');
const { bar, time } = require('../arcade/format');
const safe = text => String(text ?? '')
  .replace(/[\p{Cf}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/([\\`*_~|<>\[\]])/g, '\\$1')
  .replace(/^(#{1,3}|-#|[-+])(?=\s|$)/, '\\$1')
  .replace(/^([0-9]+)\.(?=\s|$)/, '$1\\.') || '—';

function board(row) {
  const state = combat(row);
  const pending = row.state === 'pending', active = row.state === 'active';
  const actor = row.next_user === row.a ? state.a : state.b;
  const line = (user, f) => [
    `${active && user === row.next_user ? '▶ ' : ''}**${safe(f.name)}** · <@${user}>`,
    `HP ${bar(f.hp, f.max)} ${f.hp}/${f.max} · ${Math.round(100 * f.hp / f.max)}%`,
    `Focus ${bar(f.focus, 3, 3)} ${f.focus}/3 · Ward ${f.shield}`,
  ].join('\n');
  const fields = [];
  if (pending) {
    fields.push({ name: 'Challenge', value: `<@${row.b}> can accept or decline. <@${row.a}> can withdraw.\nExpires ${time(row.expires)} · 3 minutes per turn` });
  } else if (active) {
    fields.push({ name: `Action ${row.turns + 1}/${MAX_TURNS}`, value: `<@${row.next_user}>'s turn · Ends ${time(row.expires)}` });
  } else {
    const outcome = row.winner ? `Winner · <@${row.winner}>` : row.turns === MAX_TURNS && row.state === 'finished' ? 'Draw' : 'No winner';
    const latest = state.log?.at(-1)?.report;
    const summary = latest && row.result?.startsWith(latest) ? row.result.slice(latest.length).trim() : row.result;
    fields.push({ name: 'Result', value: [outcome, summary && safe(summary),
      row.rated ? 'Rankings updated.' : !/ranking changes/i.test(summary) && 'No ranking changes.'].filter(Boolean).join('\n') });
  }
  const log = state.log ?? (active && row.turns && row.result ? [{ turn: row.turns, report: row.result }] : []);
  if (log.length) fields.push({ name: 'Combat log', value: log.map(entry => `**${entry.turn}** · ${safe(entry.report)}`).join('\n') });
  if (active) {
    const mend = Math.min(18, actor.max - actor.hp);
    fields.push({ name: 'Actions', value: [
      `**Strike** ${actor.power} damage · **Ward** 14 shield · Both build focus.`,
      `**Arc** ${actor.power + 14} damage · **Mend** +${mend} HP · Each costs 2 focus.`,
    ].join('\n') });
  }
  const embed = {
    title: pending ? 'Arena challenge' : active ? 'Arena duel' : 'Arena result',
    color: pending ? 0x5975c8 : active ? 0x317c90 : row.rated ? 0xc68829 : 0x757f8d,
    description: `${line(row.a, state.a)}\n\n${line(row.b, state.b)}`,
    fields,
    footer: { text: `Match ${row.id.slice(0, 8)} · ${active ? 'Highest HP percentage wins after 24 actions' : row.state}` },
  };
  const button = (action, label, style = ButtonStyle.Primary, disabled = false) => new ButtonBuilder()
    .setCustomId(`arena:${row.id}:${row.version}:${action}`).setLabel(label).setStyle(style).setDisabled(disabled);
  const buttons = pending ? [
    button('accept', 'Accept', ButtonStyle.Success), button('decline', 'Decline', ButtonStyle.Secondary), button('withdraw', 'Withdraw', ButtonStyle.Secondary),
  ] : active ? [
    button('strike', 'Strike'), button('ward', 'Ward', ButtonStyle.Secondary),
    button('arc', 'Arc · 2', ButtonStyle.Primary, actor.focus < 2),
    button('mend', 'Mend · 2', ButtonStyle.Success, actor.focus < 2),
    button('concede', 'Concede', ButtonStyle.Danger),
  ] : [];
  return { embeds: [embed], components: buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [], allowedMentions: noMentions };
}
module.exports = { board, safe };
