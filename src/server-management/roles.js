'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const C = require('./common');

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
      C.fail('The resulting roles would violate a prerequisite or exclusion.');
    }
  }
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx, true);
  const guild = interaction.guild;
  const o = interaction.options;
  if (o.getSubcommand() === 'list') return ctx.db.prepare('SELECT * FROM sm_menus WHERE guild=? ORDER BY name').all(guild.id)
    .map(row => `${row.name}: ${row.mode}${row.mode === 'many' ? ` (max ${menu(ctx, guild.id, row.name).max_selections})` : ''}, ${row.transport}, ${row.message ? 'published' : 'unpublished'}`).join('\n') || 'No role menus are configured.';
  const name = C.key(o.getString('name', true));
  return C.serial(ctx.db, `menu:${guild.id}:${name}`, async () => {
    const action = o.getSubcommand();
    const current = menu(ctx, guild.id, name);
    if (action === 'create') {
      if (current) C.fail('That menu already exists. Remove it before changing its channel or mode.');
      if (ctx.db.prepare('SELECT count(*) AS n FROM sm_menus WHERE guild=?').get(guild.id).n >= 20) C.fail('The server can have at most 20 role menus.');
      const mode = o.getString('mode', true), transport = o.getString('transport', true);
      if (!['single', 'many', 'sticky', 'remove-only'].includes(mode) || !['buttons', 'reactions'].includes(transport)) C.fail('Select a valid menu mode and control type.');
      const limit = maximum(o.getInteger('max-selections'), mode);
      const channel = o.getChannel('channel', true);
      await C.targetChannel(guild, channel.id, { actor, publicOnly: true });
      ctx.db.exec('BEGIN IMMEDIATE');
      try {
        ctx.db.prepare('INSERT INTO sm_menus(guild,name,channel,title,mode,transport) VALUES(?,?,?,?,?,?)')
          .run(guild.id, name, channel.id, o.getString('title') || name, mode, transport);
        if (mode === 'many' && limit != null) ctx.db.prepare('INSERT INTO sm_menu_limits VALUES(?,?,?)').run(guild.id, name, limit);
        ctx.db.exec('COMMIT');
      } catch (error) { ctx.db.exec('ROLLBACK'); throw error; }
      return 'Menu created. Add options, then publish it.';
    }
    if (!current) C.fail('That menu does not exist.');
    if (action === 'remove') {
      ctx.db.prepare('DELETE FROM sm_menus WHERE guild=? AND name=?').run(guild.id, name);
      ctx.db.prepare('DELETE FROM sm_options WHERE guild=? AND menu=?').run(guild.id, name);
      ctx.db.prepare('DELETE FROM sm_menu_limits WHERE guild=? AND name=?').run(guild.id, name);
      // Message bindings are invalidated first, including if Discord rejects deletion.
      if (current.message) {
        try { const channel = await guild.channels.fetch(current.channel); await channel.messages.delete(current.message); } catch { /* Old controls remain inert. */ }
      }
      return 'Menu removed. Existing member roles were retained.';
    }
    await C.targetChannel(guild, current.channel, { actor, publicOnly: true });
    if (action === 'option' || action === 'remove-option') {
      const role = o.getRole('role', true);
      await C.safeRole(guild, ctx, role.id, actor);
      if (action === 'remove-option') {
        ctx.db.prepare('DELETE FROM sm_options WHERE guild=? AND menu=? AND role=?').run(guild.id, name, role.id);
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
          .run(guild.id, name, role.id, o.getString('label') || role.name.slice(0, 80), emote, JSON.stringify(required), JSON.stringify(excluded), o.getBoolean('joinable') ? 1 : 0);
      }
      // Require an explicit publish after a policy change. Stale controls cannot use new policy.
      ctx.db.prepare('UPDATE sm_menus SET message=NULL WHERE guild=? AND name=?').run(guild.id, name);
      return 'Options saved. Publish the menu to enable its controls.';
    }
    if (action === 'publish') {
      const limit = maximum(o.getInteger('max-selections'), current.mode) ?? current.max_selections;
      const opts = options(ctx, guild.id, name);
      if (!opts.length) C.fail('Add at least one option before publishing.');
      for (const opt of opts) await C.safeRole(guild, ctx, opt.role, actor);
      const channel = await C.targetChannel(guild, current.channel, { actor, publicOnly: true });
      if (current.transport === 'reactions' && !channel.permissionsFor(await C.me(guild))?.has([C.P.AddReactions, C.P.ReadMessageHistory])) C.fail('The bot needs Add Reactions and Read Message History.');
      const components = [];
      if (current.transport === 'buttons') {
        const buttons = opts.map(opt => new ButtonBuilder().setCustomId(`sm:role:${name}:${opt.role}`).setLabel(opt.label).setStyle(ButtonStyle.Secondary));
        if (current.mode !== 'sticky') buttons.push(new ButtonBuilder().setCustomId(`sm:clear:${name}`).setLabel('Clear roles').setStyle(ButtonStyle.Secondary));
        for (let i = 0; i < buttons.length; i += 5) components.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
      }
      const lines = opts.map(opt => `${opt.emoji ? (/^\d+$/.test(opt.emoji) ? `<:role:${opt.emoji}>` : opt.emoji) + ' ' : ''}${opt.label} — <@&${opt.role}>`);
      const guidance = { single: 'Choose one role.', many: limit < 20 ? `Choose up to ${limit} roles.` : 'Choose any roles.',
        sticky: 'Add roles. Roles cannot be removed here.', 'remove-only': 'Remove roles you no longer want.' }[current.mode];
      const sent = await channel.send({ embeds: [{ title: current.title,
        description: `${guidance}\n${lines.join('\n')}` }], components, allowedMentions: { parse: [] } });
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
      return 'Menu published.';
    }
    C.fail('Unknown menu action.');
  });
}

async function change(guild, ctx, name, userId, roleId, action, binding) {
  return C.serial(ctx.db, `roles:${guild.id}:${userId}`, async () => {
    const current = menu(ctx, guild.id, name);
    if (!current?.message) C.fail('That menu is not published.');
    if (binding && (current.message !== binding.message || current.channel !== binding.channel || current.transport !== binding.transport)) C.fail('That menu has been replaced.');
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
    if (current.mode === 'many' && adding && !held.has(roleId) && opts.filter(opt => prospective.has(opt.role)).length > current.max_selections) C.fail(`Choose at most ${current.max_selections} roles from this menu.`);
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
    return 'Roles updated.';
  });
}

async function component(interaction, ctx) {
  if (!interaction.customId?.startsWith('sm:')) return false;
  if (!C.scoped(interaction.guild, ctx)) return false;
  const match = /^sm:(role|clear):([a-z0-9_-]{1,30})(?::(\d{17,20}))?$/.exec(interaction.customId);
  try {
    if (!match || (match[1] === 'role' && !match[3])) C.fail('That control is invalid.');
    if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: 64 });
    const message = interaction.message;
    const result = await change(interaction.guild, ctx, match[2], interaction.user.id, match[3], match[1] === 'clear' ? 'clear' : 'toggle',
      { message: message?.id, channel: message?.channelId, transport: 'buttons' });
    await C.reply(interaction, result);
  } catch (error) { await C.reply(interaction, error.expose ? error.message : 'Roles could not be updated. Check your current roles before trying again.'); }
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
async function rank(interaction, ctx) {
  if (!C.scoped(interaction.guild, ctx)) C.fail('Use this command in the configured server.');
  const guild = interaction.guild;
  const action = interaction.options.getSubcommand();
  if (action === 'list') {
    const rows = ctx.db.prepare(`SELECT o.role,o.label,o.menu FROM sm_options o JOIN sm_menus m ON m.guild=o.guild AND m.name=o.menu
      WHERE o.guild=? AND o.joinable=1 AND m.message IS NOT NULL ORDER BY o.menu,o.label LIMIT 50`).all(guild.id);
    return rows.length ? rows.map(row => `${row.label} — ${row.role} (${row.menu})`).join('\n').slice(0, 1900) : 'No joinable ranks are configured.';
  }
  const id = interaction.options.getRole('role', true).id;
  const opt = ctx.db.prepare('SELECT * FROM sm_options WHERE guild=? AND role=? AND joinable=1').get(guild.id, id);
  if (!opt) C.fail('That role is not a joinable rank.');
  const current = menu(ctx, guild.id, opt.menu);
  // Rank uses the same menu policy and channel access checks, without a message-binding comparison.
  if (!current) C.fail('That menu no longer exists.');
  return change(guild, ctx, opt.menu, interaction.user.id, id, action === 'join' ? 'add' : 'remove');
}
async function autorole(interaction, ctx) {
  const actor = await C.staff(interaction, ctx, true);
  const guild = interaction.guild;
  const action = interaction.options.getSubcommand();
  if (action === 'list') return ctx.db.prepare('SELECT role,delay_ms FROM sm_autoroles WHERE guild=?').all(guild.id).map(row => `${row.role}: ${row.delay_ms / 1000} seconds`).join('\n') || 'No delayed autoroles are configured.';
  const id = interaction.options.getRole('role', true).id;
  if (action === 'set') {
    await C.safeRole(guild, ctx, id, actor);
    if (ctx.db.prepare('SELECT count(*) AS n FROM sm_autoroles WHERE guild=?').get(guild.id).n >= 20 && !ctx.db.prepare('SELECT 1 FROM sm_autoroles WHERE guild=? AND role=?').get(guild.id, id)) C.fail('At most 20 autoroles can be configured.');
    ctx.db.prepare('INSERT INTO sm_autoroles VALUES(?,?,?) ON CONFLICT(guild,role) DO UPDATE SET delay_ms=excluded.delay_ms')
      .run(guild.id, id, interaction.options.getInteger('seconds', true) * 1000);
  } else ctx.db.prepare('DELETE FROM sm_autoroles WHERE guild=? AND role=?').run(guild.id, id);
  ctx.db.prepare('DELETE FROM sm_rolejobs WHERE guild=? AND role=?').run(guild.id, id);
  return action === 'set' ? 'Autorole saved for future joins. Existing queued jobs for this role were canceled.' : 'Autorole removed and queued jobs canceled.';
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
