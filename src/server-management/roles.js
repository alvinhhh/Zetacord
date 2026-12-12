'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const C = require('./common');
const { interactionErrorMessage } = require('../interaction-error');

const modes = { single: 'One role', many: 'Pick many', sticky: 'Add only', 'remove-only': 'Remove only' };
const roleMention = id => `<@&${id}>`;
function label(value) {
  return value.trim().replace(/\s+/g, ' ').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
}
function labelText(value) {
  return '`' + label(value).replaceAll('`', '’') + '`';
}
function delay(seconds) {
  const parts = [];
  for (const [size, unit] of [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']]) {
    if (seconds >= size) parts.push(Math.floor(seconds / size) + unit);
    seconds %= size;
  }
  return parts.join(' ');
}

async function menuList(ctx, guild, actor) {
  const rows = ctx.db.prepare(`SELECT m.*, COALESCE(l.max_selections,20) AS max_selections,
    (SELECT COUNT(*) FROM sm_options o WHERE o.guild=m.guild AND o.menu=m.name) AS n
    FROM sm_menus m LEFT JOIN sm_menu_limits l ON l.guild=m.guild AND l.name=m.name
    WHERE m.guild=? ORDER BY m.name`).all(guild.id);
  if (!rows.length) return 'No role menus yet. Start with `/rolemenu create`.';
  // A once-public channel may have been restricted or deleted since publication.
  const channels = await guild.channels.fetch().catch(() => null);
  const lines = rows.map(row => {
    const mode = row.mode === 'many' ? `Pick many (max ${row.max_selections})` : modes[row.mode];
    const channel = channels?.get(row.channel);
    const target = C.publicChannel(channel, guild) && channel.permissionsFor(actor)?.has([C.P.ViewChannel, C.P.ReadMessageHistory])
      ? `<#${row.channel}>` : 'Check channel access';
    return `\`${row.name}\` · ${target} · ${row.message ? 'published' : 'draft'}\n${mode} · ${row.transport} · ${row.n} option${row.n === 1 ? '' : 's'}`;
  });
  const hint = rows.some(row => !row.message) ? '\nUse `/rolemenu option` to edit a draft, then `/rolemenu publish`.' : '';
  const report = `**Role menus · ${rows.length}/20**\n${lines.join('\n')}${hint}`;
  return report.length <= 2000 ? report : { embeds: [{ description: report }] };
}

function menu(ctx, guild, name) { return ctx.db.prepare(`SELECT m.*,COALESCE(l.max_selections,20) AS max_selections FROM sm_menus m
  LEFT JOIN sm_menu_limits l ON l.guild=m.guild AND l.name=m.name WHERE m.guild=? AND m.name=?`).get(guild, name); }
function maximum(value, mode) {
  if (value !== null && value !== undefined && (mode !== 'many' || !Number.isInteger(value) || value < 1 || value > 20)) C.fail('Set a maximum from 1 to 20 only for pick-many menus.');
  return value;
}
function options(ctx, guild, name) { return ctx.db.prepare('SELECT * FROM sm_options WHERE guild=? AND menu=? ORDER BY role').all(guild, name); }
function constraints(ctx, guild, prospective) {
  for (const opt of ctx.db.prepare('SELECT * FROM sm_options WHERE guild=?').all(guild)) {
    if (prospective.has(opt.role) && (JSON.parse(opt.required).some(id => !prospective.has(id)) || JSON.parse(opt.excluded).some(id => prospective.has(id)))) {
      C.fail('This change conflicts with a role prerequisite or exclusion. Check the other roles you hold or ask staff for help.');
    }
  }
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx, true);
  const guild = interaction.guild;
  const o = interaction.options;
  if (o.getSubcommand() === 'list') return menuList(ctx, guild, actor);
  const name = C.key(o.getString('name', true));
  return C.serial(ctx.db, `menu:${guild.id}:${name}`, async () => {
    const action = o.getSubcommand();
    const current = menu(ctx, guild.id, name);
    if (action === 'create') {
      if (current) C.fail('That menu already exists. Check `/rolemenu list` or choose a different name.');
      if (ctx.db.prepare('SELECT count(*) AS n FROM sm_menus WHERE guild=?').get(guild.id).n >= 20) C.fail('The server can have at most 20 role menus.');
      const mode = o.getString('mode', true), transport = o.getString('transport', true);
      if (!['single', 'many', 'sticky', 'remove-only'].includes(mode) || !['buttons', 'reactions'].includes(transport)) C.fail('Select a valid menu mode and control type.');
      const limit = maximum(o.getInteger('max-selections'), mode);
      const channel = o.getChannel('channel', true);
      await C.targetChannel(guild, channel.id, { actor, publicOnly: true });
      ctx.db.exec('BEGIN IMMEDIATE');
      try {
        ctx.db.prepare('INSERT INTO sm_menus(guild,name,channel,title,mode,transport) VALUES(?,?,?,?,?,?)')
          .run(guild.id, name, channel.id, o.getString('title')?.trim() || name, mode, transport);
        if (mode === 'many' && limit != null) ctx.db.prepare('INSERT INTO sm_menu_limits VALUES(?,?,?)').run(guild.id, name, limit);
        ctx.db.exec('COMMIT');
      } catch (error) { ctx.db.exec('ROLLBACK'); throw error; }
      return `Created draft \`${name}\` in <#${channel.id}> · ${modes[mode]} · ${transport}.\nAdd roles with \`/rolemenu option\`, then run \`/rolemenu publish\`.`;
    }
    if (!current) C.fail('That menu does not exist. Check the name in `/rolemenu list`.');
    if (action === 'remove') {
      ctx.db.prepare('DELETE FROM sm_menus WHERE guild=? AND name=?').run(guild.id, name);
      ctx.db.prepare('DELETE FROM sm_options WHERE guild=? AND menu=?').run(guild.id, name);
      ctx.db.prepare('DELETE FROM sm_menu_limits WHERE guild=? AND name=?').run(guild.id, name);
      // Message bindings are invalidated first, including if Discord rejects deletion.
      if (current.message) {
        try { const channel = await guild.channels.fetch(current.channel); await channel.messages.delete(current.message); } catch { /* Old controls remain inert. */ }
      }
      return `Menu removed · \`${name}\`. Members keep their current roles.`;
    }
    await C.targetChannel(guild, current.channel, { actor, publicOnly: true });
    if (action === 'option' || action === 'remove-option') {
      const role = o.getRole('role', true);
      await C.safeRole(guild, ctx, role.id, actor);
      if (action === 'remove-option') {
        const removed = ctx.db.prepare('DELETE FROM sm_options WHERE guild=? AND menu=? AND role=?').run(guild.id, name, role.id);
        if (!removed.changes) return `${roleMention(role.id)} is not an option in \`${name}\`.`;
      } else {
        const required = C.roleIds(o.getString('requires'));
        const excluded = C.roleIds(o.getString('excludes'));
        if (required.includes(role.id) || excluded.includes(role.id) || required.some(id => excluded.includes(id))) C.fail('Prerequisites and exclusions must not conflict or include the option itself.');
        for (const id of [...required, ...excluded]) if (!await guild.roles.fetch(id)) C.fail('A prerequisite or exclusion role no longer exists.');
        // A role belongs to one menu so independent menus cannot disagree about its policy.
        const elsewhere = ctx.db.prepare('SELECT menu FROM sm_options WHERE guild=? AND role=? AND menu<>?').get(guild.id, role.id, name);
        if (elsewhere) C.fail('That role is already configured in another menu.');
        const opts = options(ctx, guild.id, name);
        if (opts.length >= 20 && !opts.some(opt => opt.role === role.id)) C.fail('A menu can have at most 20 options.');
        const emote = C.emoji(o.getString('emoji'));
        if (current.transport === 'reactions' && !emote) C.fail('Reaction menu options need an emoji.');
        if (emote && /^\d+$/.test(emote) && !guild.emojis.cache.has(emote)) C.fail('Use a custom emoji from this server.');
        if (emote && opts.some(opt => opt.role !== role.id && opt.emoji === emote)) C.fail('Each option needs a different emoji.');
        ctx.db.prepare(`INSERT INTO sm_options VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(guild,menu,role) DO UPDATE SET
          label=excluded.label,emoji=excluded.emoji,required=excluded.required,excluded=excluded.excluded,joinable=excluded.joinable`)
          .run(guild.id, name, role.id, label(o.getString('label') || '') || label(role.name), emote, JSON.stringify(required), JSON.stringify(excluded), o.getBoolean('joinable') ? 1 : 0);
      }
      // Require an explicit publish after a policy change. Stale controls cannot use new policy.
      ctx.db.prepare('UPDATE sm_menus SET message=NULL WHERE guild=? AND name=?').run(guild.id, name);
      const edit = action === 'remove-option' ? 'Removed' : 'Saved';
      const hint = options(ctx, guild.id, name).length ? 'Run `/rolemenu publish` to enable the controls.' : 'Add another role with `/rolemenu option` before publishing.';
      return `${edit} ${roleMention(role.id)} · \`${name}\` is now a draft. ${hint}`;
    }
    if (action === 'publish') {
      const limit = maximum(o.getInteger('max-selections'), current.mode) ?? current.max_selections;
      const opts = options(ctx, guild.id, name);
      if (!opts.length) C.fail('Add at least one option with `/rolemenu option` before publishing.');
      for (const opt of opts) await C.safeRole(guild, ctx, opt.role, actor);
      const channel = await C.targetChannel(guild, current.channel, { actor, publicOnly: true });
      if (current.transport === 'reactions' && !channel.permissionsFor(await C.me(guild))?.has([C.P.AddReactions, C.P.ReadMessageHistory])) C.fail('The bot needs Add Reactions and Read Message History.');
      const components = [];
      if (current.transport === 'buttons') {
        const buttons = opts.map(opt => {
          const button = new ButtonBuilder().setCustomId(`sm:role:${name}:${opt.role}`)
            .setLabel(label(opt.label) || 'Role').setStyle(ButtonStyle.Primary);
          if (opt.emoji) button.setEmoji(/^\d+$/.test(opt.emoji) ? { id: opt.emoji } : { name: opt.emoji });
          return button;
        });
        if (current.mode !== 'sticky') buttons.push(new ButtonBuilder().setCustomId(`sm:clear:${name}`).setLabel('Clear menu roles').setStyle(ButtonStyle.Secondary));
        for (let i = 0; i < buttons.length; i += 5) components.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
      }
      const lines = opts.map(opt => {
        const emoji = /^\d+$/.test(opt.emoji) ? `<:role:${opt.emoji}>` : opt.emoji;
        return `${emoji ? emoji + ' ' : ''}${labelText(opt.label)} · ${roleMention(opt.role)}`;
      });
      const reactions = current.transport === 'reactions';
      const guidance = {
        single: 'Choose one role. A new choice replaces your previous role here.',
        many: limit < 20 ? `Choose up to ${limit} role${limit === 1 ? '' : 's'}.` : 'Choose any roles.',
        sticky: 'Add roles only. Ask staff to remove a role.',
        'remove-only': 'Choose a role to remove it.',
      }[current.mode];
      const undo = ['many', 'single'].includes(current.mode)
        ? reactions ? 'Remove a reaction to leave that role.' : 'Select the same role again to leave it.' : '';
      const instruction = [reactions && 'React below.', undo].filter(Boolean).join(' ');
      const sent = await channel.send({ embeds: [{ title: current.title,
        description: `${guidance}\n\n${lines.join('\n')}`, ...(instruction && { footer: { text: instruction } }) }],
        components, allowedMentions: { parse: [] } });
      try {
        if (current.transport === 'reactions') for (const opt of opts) await sent.react(opt.emoji);
      } catch (error) { try { await sent.delete(); } catch {} throw error; }
      ctx.db.exec('BEGIN IMMEDIATE');
      try {
        if (current.mode === 'many') ctx.db.prepare('INSERT INTO sm_menu_limits VALUES(?,?,?) ON CONFLICT(guild,name) DO UPDATE SET max_selections=excluded.max_selections').run(guild.id, name, limit);
        ctx.db.prepare('UPDATE sm_menus SET message=? WHERE guild=? AND name=?').run(sent.id, guild.id, name);
        ctx.db.exec('COMMIT');
      } catch (error) { ctx.db.exec('ROLLBACK'); throw error; }
      if (current.message && current.message !== sent.id) { try { await channel.messages.delete(current.message); } catch {} }
      return `Published [${name}](https://discord.com/channels/${guild.id}/${current.channel}/${sent.id}) in <#${current.channel}> · ${opts.length} option${opts.length === 1 ? '' : 's'}.`;
    }
    C.fail('Unknown menu action.');
  });
}

async function change(guild, ctx, name, userId, roleId, action, binding) {
  return C.serial(ctx.db, `roles:${guild.id}:${userId}`, async () => {
    const current = menu(ctx, guild.id, name);
    if (!current?.message) C.fail('That menu is not published. Ask staff for the current role menu.');
    if (binding && (current.message !== binding.message || current.channel !== binding.channel || current.transport !== binding.transport)) C.fail('That menu has been replaced. Use the latest role menu.');
    const channel = await C.targetChannel(guild, current.channel, { publicOnly: true });
    const member = await C.mutableMember(guild, userId);
    if (!channel.permissionsFor(member)?.has([C.P.ViewChannel, C.P.ReadMessageHistory])) C.fail('You cannot access that menu channel.');
    const opts = options(ctx, guild.id, name);
    const selected = opts.find(opt => opt.role === roleId);
    if (action !== 'clear' && !selected) C.fail('That role is not in this menu.');
    const held = new Set(member.roles.cache.keys());
    if (!['add', 'remove', 'toggle', 'clear', 'react-add', 'react-remove'].includes(action)) C.fail('Invalid role request.');
    let intent = action === 'react-add' ? 'add' : action === 'react-remove' ? 'remove' : action;
    if (current.mode === 'sticky') {
      if (action === 'remove' || action === 'clear') C.fail('This menu only grants roles. Ask staff to remove a role.');
      intent = action === 'react-remove' ? 'retain' : 'add';
    } else if (current.mode === 'remove-only') {
      if (action === 'add') C.fail('This menu only removes roles.');
      intent = action === 'react-remove' ? 'retain' : action === 'clear' ? 'clear' : 'remove';
    }
    const adding = intent === 'add' || (intent === 'toggle' && !held.has(roleId));
    const removing = intent === 'clear' ? opts.filter(opt => held.has(opt.role)).map(opt => opt.role)
      : adding && current.mode === 'single' ? opts.filter(opt => opt.role !== roleId && held.has(opt.role)).map(opt => opt.role)
        : intent !== 'retain' && !adding && held.has(roleId) ? [roleId] : [];
    const prospective = new Set(held);
    for (const id of removing) prospective.delete(id);
    if (adding) prospective.add(roleId);
    if (current.mode === 'many' && adding && !held.has(roleId) && opts.filter(opt => prospective.has(opt.role)).length > current.max_selections) C.fail(`Choose at most ${current.max_selections} role${current.max_selections === 1 ? '' : 's'} from this menu. Remove one before adding another.`);
    constraints(ctx, guild.id, prospective);
    for (const id of new Set([...removing, ...(adding ? [roleId] : [])])) await C.safeRole(guild, ctx, id);
    const latest = menu(ctx, guild.id, name);
    if (!latest?.message || latest.message !== current.message) C.fail('That menu changed. Try its latest controls.');
    constraints(ctx, guild.id, prospective);
    const fresh = await C.mutableMember(guild, userId);
    if (fresh.roles.cache.size !== held.size || [...held].some(id => !fresh.roles.cache.has(id))) C.fail('Your roles changed. Try again.');
    if (menu(ctx, guild.id, name)?.message !== current.message) C.fail('That menu changed. Try its latest controls.');
    for (const id of removing) await fresh.roles.remove(id, 'Self-service role menu');
    if (adding && !held.has(roleId)) await fresh.roles.add(roleId, 'Self-service role menu');
    const changes = [];
    if (adding && !held.has(roleId)) changes.push(`Added ${roleMention(roleId)}.`);
    if (removing.length) changes.push(`Removed ${removing.map(roleMention).join(', ')}.`);
    if (changes.length) return changes.join('\n');
    if (action === 'clear') return 'You have no roles from this menu to clear.';
    return held.has(roleId) ? `You already have ${roleMention(roleId)}.` : `You don’t have ${roleMention(roleId)}.`;
  });
}

async function component(interaction, ctx) {
  if (!interaction.customId?.startsWith('sm:')) return false;
  if (!C.scoped(interaction.guild, ctx)) return false;
  const match = /^sm:(role|clear):([a-z0-9_-]{1,30})(?::(\d{17,20}))?$/.exec(interaction.customId);
  try {
    const page = /^sm:ranks:(\d{17,20}):(\d{1,2})$/.exec(interaction.customId);
    if (page) {
      if (page[1] !== interaction.user.id || !interaction.message?.flags?.has(MessageFlags.Ephemeral)) C.fail('Open your own list with `/rank list`.');
      await interaction.update({ ...rankList(interaction, ctx, Number(page[2])), allowedMentions: { parse: [] } });
      return true;
    }
    if (!match || (match[1] === 'role' && !match[3])) C.fail('That control is invalid. Use the latest role menu.');
    if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const message = interaction.message;
    const result = await change(interaction.guild, ctx, match[2], interaction.user.id, match[3], match[1] === 'clear' ? 'clear' : 'toggle',
      { message: message?.id, channel: message?.channelId, transport: 'buttons' });
    await C.reply(interaction, result);
  } catch (error) {
    if (!error?.expose) console.error(`Role component failed (${error?.code ?? error?.name ?? 'unknown error'}).`);
    await C.reply(interaction, interactionErrorMessage(error));
  }
  return true;
}
async function reaction(reaction, user, ctx, remove = false) {
  if (user.bot || !C.scoped(reaction.message?.guild, ctx)) return false;
  const guild = reaction.message.guild;
  const current = ctx.db.prepare("SELECT * FROM sm_menus WHERE guild=? AND message=? AND transport='reactions'").get(guild.id, reaction.message.id);
  if (!current) return false;
  const opt = options(ctx, guild.id, current.name).find(item => item.emoji === C.emojiKey(reaction.emoji));
  if (!opt) return false;
  try {
    await change(guild, ctx, current.name, user.id, opt.role, remove ? 'react-remove' : 'react-add', { message: reaction.message.id, channel: reaction.message.channelId, transport: 'reactions' });
  } catch (error) { if (!error.expose) throw error; }
  return true;
}
function rankList(interaction, ctx, requested = 1) {
  const rows = ctx.db.prepare(`SELECT o.role,o.label,o.menu,m.mode FROM sm_options o
    JOIN sm_menus m ON m.guild=o.guild AND m.name=o.menu
    WHERE o.guild=? AND o.joinable=1 AND m.message IS NOT NULL ORDER BY o.menu,o.label,o.role`).all(interaction.guild.id);
  if (!rows.length) return {
    content: 'No ranks are available. Ask staff to publish a role menu with joinable options.',
    embeds: [], components: [],
  };
  const size = 10, pages = Math.ceil(rows.length / size);
  const page = Math.max(1, Math.min(requested, pages));
  const lines = rows.slice((page - 1) * size, page * size).map(row => {
    const action = row.mode === 'remove-only' ? 'Leave only' : row.mode === 'sticky' ? 'Join only' : 'Join or leave';
    return `${roleMention(row.role)} · ${labelText(row.label)} · \`${row.menu}\` · ${action}`;
  });
  const components = [];
  if (pages > 1) {
    const button = (label, offset) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Secondary)
      .setCustomId(`sm:ranks:${interaction.user.id}:${page + offset}`).setDisabled(page + offset < 1 || page + offset > pages);
    components.push(new ActionRowBuilder().addComponents(button('Previous', -1), button('Next', 1)));
  }
  return { content: `**Ranks · ${rows.length}** · Page ${page}/${pages}\n${lines.join('\n')}\nUse \`/rank join\` or \`/rank leave\` with a role.`, components };
}
async function rank(interaction, ctx) {
  if (!C.scoped(interaction.guild, ctx)) C.fail('Use this command in the configured server.');
  const guild = interaction.guild;
  const action = interaction.options.getSubcommand();
  if (action === 'list') return rankList(interaction, ctx);
  const id = interaction.options.getRole('role', true).id;
  const opt = ctx.db.prepare('SELECT * FROM sm_options WHERE guild=? AND role=? AND joinable=1').get(guild.id, id);
  if (!opt) C.fail('That role is not a joinable rank. See `/rank list` for available roles.');
  const current = menu(ctx, guild.id, opt.menu);
  // Rank uses the same menu policy and channel access checks, without a message-binding comparison.
  if (!current) C.fail('That menu no longer exists.');
  return change(guild, ctx, opt.menu, interaction.user.id, id, action === 'join' ? 'add' : 'remove');
}
async function autorole(interaction, ctx) {
  const actor = await C.staff(interaction, ctx, true);
  const guild = interaction.guild;
  const action = interaction.options.getSubcommand();
  if (action === 'list') {
    const rows = ctx.db.prepare(`SELECT a.role,a.delay_ms,COUNT(j.member) AS queued FROM sm_autoroles a
      LEFT JOIN sm_rolejobs j ON j.guild=a.guild AND j.role=a.role WHERE a.guild=?
      GROUP BY a.role,a.delay_ms ORDER BY a.delay_ms,a.role`).all(guild.id);
    if (!rows.length) return 'No delayed autoroles yet. Use `/servermanage autorole set` for future joins.';
    return `**Delayed autoroles · ${rows.length}/20**\n` + rows.map(row =>
      `${roleMention(row.role)} · ${delay(row.delay_ms / 1000)} after joining · ${row.queued} queued`).join('\n');
  }
  const id = interaction.options.getRole('role', true).id;
  if (action === 'set') {
    await C.safeRole(guild, ctx, id, actor);
    if (ctx.db.prepare('SELECT count(*) AS n FROM sm_autoroles WHERE guild=?').get(guild.id).n >= 20 && !ctx.db.prepare('SELECT 1 FROM sm_autoroles WHERE guild=? AND role=?').get(guild.id, id)) C.fail('At most 20 autoroles can be configured.');
    ctx.db.prepare('INSERT INTO sm_autoroles VALUES(?,?,?) ON CONFLICT(guild,role) DO UPDATE SET delay_ms=excluded.delay_ms')
      .run(guild.id, id, interaction.options.getInteger('seconds', true) * 1000);
  } else ctx.db.prepare('DELETE FROM sm_autoroles WHERE guild=? AND role=?').run(guild.id, id);
  const canceled = ctx.db.prepare('DELETE FROM sm_rolejobs WHERE guild=? AND role=?').run(guild.id, id).changes;
  const result = action === 'set' ? `New members will receive ${roleMention(id)} after ${delay(interaction.options.getInteger('seconds', true))}.`
    : `Removed the autorole for ${roleMention(id)}. Members keep their current roles.`;
  return result + (canceled ? ` Canceled ${canceled} queued assignment${canceled === 1 ? '' : 's'}.` : '');
}
function memberAdd(member, ctx, now = Date.now()) {
  if (!C.scoped(member.guild, ctx) || member.user.bot || !Number.isFinite(member.joinedTimestamp)) return;
  for (const row of ctx.db.prepare('SELECT * FROM sm_autoroles WHERE guild=?').all(member.guild.id)) {
    ctx.db.prepare('INSERT OR IGNORE INTO sm_rolejobs(guild,member,role,joined,due) VALUES(?,?,?,?,?)')
      .run(member.guild.id, member.id, row.role, member.joinedTimestamp, Math.max(now, member.joinedTimestamp + row.delay_ms));
  }
}
function memberRemove(member, ctx) { ctx.db.prepare('DELETE FROM sm_rolejobs WHERE guild=? AND member=?').run(member.guild.id, member.id); }
async function tick(client, ctx, now) {
  const guildId = ctx.config.server.id;
  const jobs = ctx.db.prepare('SELECT * FROM sm_rolejobs WHERE guild=? AND due<=? ORDER BY due LIMIT 25').all(guildId, now);
  if (!jobs.length) return;
  const guild = await client.guilds.fetch(guildId);
  for (const job of jobs) await C.serial(ctx.db, `roles:${guildId}:${job.member}`, async () => {
    // Recheck after acquiring the member lock; removal/configuration may have canceled the job.
    if (!ctx.db.prepare('SELECT 1 FROM sm_rolejobs WHERE guild=? AND member=? AND role=? AND joined=?').get(guildId, job.member, job.role, job.joined)) return;
    let retry = false;
    try {
      const member = await C.mutableMember(guild, job.member);
      if (member.joinedTimestamp !== job.joined) return;
      await C.safeRole(guild, ctx, job.role);
      if (!ctx.db.prepare('SELECT 1 FROM sm_autoroles WHERE guild=? AND role=?').get(guildId, job.role)) return;
      const fresh = await C.mutableMember(guild, job.member);
      if (fresh.joinedTimestamp !== job.joined || !ctx.db.prepare('SELECT 1 FROM sm_rolejobs WHERE guild=? AND member=? AND role=? AND joined=?').get(guildId, job.member, job.role, job.joined)) return;
      if (!fresh.roles.cache.has(job.role)) await fresh.roles.add(job.role, 'Delayed autorole');
    } catch (error) {
      retry = error.code !== 10007 && (error.expose ? /screening/.test(error.message) : true) && job.attempts < 9;
    } finally {
      if (retry) ctx.db.prepare('UPDATE sm_rolejobs SET due=?,attempts=attempts+1 WHERE guild=? AND member=? AND role=? AND joined=?')
        .run(now + Math.min(3600000, 60000 * 2 ** job.attempts), guildId, job.member, job.role, job.joined);
      else ctx.db.prepare('DELETE FROM sm_rolejobs WHERE guild=? AND member=? AND role=? AND joined=?').run(guildId, job.member, job.role, job.joined);
    }
  });
}

module.exports = { configure, component, reaction, rank, autorole, memberAdd, memberRemove, tick, change };
