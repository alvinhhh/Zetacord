'use strict';

const { randomBytes } = require('node:crypto');
const { SlashCommandBuilder, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, channel, botMember } = require('./administration/common');
const tickets = require('./tickets');

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_panels (
    guild_id TEXT NOT NULL, panel_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
    category_id TEXT NOT NULL, support_role_id TEXT NOT NULL, member_limit INTEGER NOT NULL,
    questions TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(guild_id,panel_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_panel_posts (
    guild_id TEXT NOT NULL, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
    panel_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(guild_id,message_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_panel_forms (
    nonce TEXT PRIMARY KEY, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, panel_id TEXT NOT NULL,
    revision INTEGER NOT NULL, channel_id TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ticket_panel_channels (
    guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, panel_id TEXT NOT NULL, owner_id TEXT NOT NULL,
    support_role_id TEXT NOT NULL, PRIMARY KEY(guild_id,channel_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ticket_panel_owners ON ticket_panel_channels(guild_id,owner_id);
  CREATE INDEX IF NOT EXISTS ticket_panel_form_expiry ON ticket_panel_forms(expires_at);`);
}
function database(c) { if (!c.db) fail('Ticket panels require the configured SQLite database.'); return c.db; }
function panel(c, guildId, id, revision) {
  const row = database(c).prepare('SELECT * FROM ticket_panels WHERE guild_id=? AND panel_id=? AND enabled=1').get(guildId, id);
  if (!row || (revision !== undefined && row.revision !== revision)) fail('This ticket panel is unavailable. Ask staff for the current panel.');
  return row;
}
async function currentMember(i, c, management = false) {
  const guild = inGuild(i, c);
  await guild.roles.fetch();
  const actor = await guild.members.fetch({ user: i.user.id, force: true });
  if (!actor) fail('You must be a current member of this server.');
  if (management) permitted({ ...i, member: actor }, c, P.ManageGuild);
  return actor;
}
async function routing(guild, row, actor) {
  const category = await guild.channels.fetch(row.category_id);
  const support = await guild.roles.fetch(row.support_role_id);
  if (!category || category.guildId !== guild.id || category.type !== ChannelType.GuildCategory) fail('Select a ticket category in this server.');
  if (!support || support.id === guild.id) fail('Select a support role other than @everyone.');
  if (actor && !category.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels])) fail('You need View Channel and Manage Channels in the ticket category.');
  const bot = await botMember(guild);
  if (!category.permissionsFor(bot)?.has([P.ViewChannel, P.ManageChannels, P.ManageRoles])) fail('The bot needs View Channel, Manage Channels and Manage Roles in the ticket category.');
}
async function sourceAccess(i, c, actor) {
  const source = await i.guild.channels.fetch(i.channelId);
  if (!source || source.guildId !== i.guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(source.type) ||
      !source.permissionsFor(actor)?.has(P.ViewChannel)) fail('You cannot use this ticket panel channel.');
}
async function open(i, c, row, answers) {
  const result = await tickets.createTicket(i.guild, i.user, c, null, {
    id: row.panel_id, label: row.title, categoryId: row.category_id, supportId: row.support_role_id,
    limit: row.member_limit, answers,
    validate() { panel(c, i.guild.id, row.panel_id, row.revision); },
  });
  await reply(i, result);
}

const data = new SlashCommandBuilder().setName('ticketpanel').setDescription('Configure ticket panels')
  .setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand(sub => {
    sub.setName('setup').setDescription('Create or update a ticket panel')
      .addStringOption(option => option.setName('id').setDescription('Panel ID: lowercase letters, digits, underscores or hyphens').setRequired(true).setMaxLength(24))
      .addStringOption(option => option.setName('title').setDescription('Panel and ticket title').setRequired(true).setMaxLength(80))
      .addChannelOption(option => option.setName('category').setDescription('Category for new tickets').setRequired(true).addChannelTypes(ChannelType.GuildCategory))
      .addRoleOption(option => option.setName('support').setDescription('Support role for new tickets').setRequired(true))
      .addIntegerOption(option => option.setName('limit').setDescription('Maximum open tickets per member, across all panels (1–5)').setMinValue(1).setMaxValue(5))
      .addStringOption(option => option.setName('description').setDescription('Text shown on the public panel').setMaxLength(1000));
    for (let n = 1; n <= 5; n++) sub.addStringOption(option => option.setName(`question_${n}`).setDescription(`Required question ${n} on the ticket form`).setMaxLength(45));
    return sub;
  })
  .addSubcommand(sub => sub.setName('publish').setDescription('Post a configured panel')
    .addStringOption(option => option.setName('id').setDescription('Panel ID').setRequired(true))
    .addChannelOption(option => option.setName('channel').setDescription('Panel channel').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
  .addSubcommand(sub => sub.setName('list').setDescription('List configured ticket panels'))
  .addSubcommand(sub => sub.setName('remove').setDescription('Disable a panel and its published buttons')
    .addStringOption(option => option.setName('id').setDescription('Panel ID').setRequired(true)));

async function execute(i, c) {
  const guild = inGuild(i, c); const db = database(c);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const actor = await currentMember(i, c, true);
  const action = i.options.getSubcommand();
  if (action === 'list') {
    const rows = db.prepare('SELECT * FROM ticket_panels WHERE guild_id=? AND enabled=1 ORDER BY panel_id LIMIT 25').all(guild.id);
    if (!rows.length) return reply(i, 'No ticket panels configured.');
    return i.editReply({ embeds: [embed(c).setTitle('Ticket panels').addFields(rows.map(row => ({ name: row.panel_id,
      value: `${row.title}\nCategory <#${row.category_id}> · Support <@&${row.support_role_id}>\nOpen ticket limit: ${row.member_limit} · Questions: ${JSON.parse(row.questions).length}` })))], allowedMentions: { parse: [] } });
  }
  const id = i.options.getString('id', true);
  if (!/^[a-z][a-z0-9_-]{0,23}$/.test(id)) fail('Use a panel ID beginning with a lowercase letter and up to 24 lowercase letters, digits, underscores or hyphens.');
  if (action === 'setup') {
    const title = i.options.getString('title', true).trim();
    const description = (i.options.getString('description') || '').trim();
    const questions = [];
    for (let n = 1; n <= 5; n++) {
      const value = i.options.getString(`question_${n}`);
      if (value !== null && value !== undefined) {
        if (!value.trim() || value.length > 45) fail('Each question must contain 1 to 45 characters.');
        questions.push(value.trim());
      }
    }
    const limit = i.options.getInteger('limit') ?? 1;
    if (!title || title.length > 80 || description.length > 1000 || !Number.isInteger(limit) || limit < 1 || limit > 5) fail('Enter a title, up to five questions and an open ticket limit from 1 to 5.');
    const row = { category_id: i.options.getChannel('category', true).id, support_role_id: i.options.getRole('support', true).id };
    await routing(guild, row, actor);
    const existing = db.prepare('SELECT enabled FROM ticket_panels WHERE guild_id=? AND panel_id=?').get(guild.id, id);
    const count = db.prepare('SELECT COUNT(*) AS n FROM ticket_panels WHERE guild_id=? AND enabled=1').get(guild.id).n;
    if (!existing?.enabled && count >= 25) fail('A server can have at most 25 enabled ticket panels.');
    // Recheck management permission after the route lookups and immediately before saving.
    await routing(guild, row, await currentMember(i, c, true));
    db.prepare(`INSERT INTO ticket_panels(guild_id,panel_id,title,description,category_id,support_role_id,member_limit,questions)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,panel_id) DO UPDATE SET title=excluded.title,description=excluded.description,
      category_id=excluded.category_id,support_role_id=excluded.support_role_id,member_limit=excluded.member_limit,
      questions=excluded.questions,enabled=1,revision=ticket_panels.revision+1`).run(guild.id, id, title, description, row.category_id, row.support_role_id, limit, JSON.stringify(questions));
    return reply(i, `Ticket panel ${id} saved. Publish it to activate its current settings.`);
  }
  const row = panel(c, guild.id, id);
  if (action === 'publish') {
    await routing(guild, row, actor);
    const targetId = i.options.getChannel('channel', true).id;
    await channel({ ...i, member: actor }, c, targetId, { actorPermission: P.ManageChannels });
    if (db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_posts WHERE guild_id=?').get(guild.id).n >= 1000) fail('The saved panel publication limit has been reached. Remove unused panels before posting more.');
    const currentActor = await currentMember(i, c, true);
    const target = await channel({ ...i, member: currentActor }, c, targetId, { actorPermission: P.ManageChannels });
    panel(c, guild.id, id, row.revision);
    const introduction = embed(c).setTitle(row.title);
    if (row.description) introduction.setDescription(row.description);
    const post = await target.send({ embeds: [introduction], allowedMentions: { parse: [] },
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`zeta:ticket-panel:open:${id}:${row.revision}`).setLabel('Open ticket').setStyle(ButtonStyle.Primary))] });
    try {
      db.prepare('INSERT INTO ticket_panel_posts VALUES (?,?,?,?,?)').run(guild.id, post.id, target.id, id, row.revision);
    } catch (error) { await post.edit({ components: [] }).catch(() => {}); throw error; }
    return reply(i, `Ticket panel ${id} posted in <#${target.id}>.`);
  }
  if (action === 'remove') {
    db.prepare('UPDATE ticket_panels SET enabled=0,revision=revision+1 WHERE guild_id=? AND panel_id=?').run(guild.id, id);
    db.prepare('DELETE FROM ticket_panel_forms WHERE guild_id=? AND panel_id=?').run(guild.id, id);
    const posts = db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id=? AND panel_id=?').all(guild.id, id);
    let unchanged = 0;
    for (const saved of posts) {
      try {
        const target = await guild.channels.fetch(saved.channel_id);
        const post = await target.messages.fetch(saved.message_id);
        if (post.author.id !== c.client.user.id) throw new Error('Not a bot panel.');
        await post.edit({ components: [] });
      } catch { unchanged++; }
    }
    db.prepare('DELETE FROM ticket_panel_posts WHERE guild_id=? AND panel_id=?').run(guild.id, id);
    return reply(i, `Ticket panel ${id} disabled. Existing tickets remain manageable.${unchanged ? ` ${unchanged} published message(s) could not be edited; their buttons are disabled by the bot.` : ''}`);
  }
  fail('Unknown ticket panel action.');
}

async function component(i, c) {
  if (!i.customId?.startsWith('zeta:ticket-panel:')) return false;
  const guild = inGuild(i, c); const db = database(c);
  db.prepare('DELETE FROM ticket_panel_forms WHERE expires_at<=?').run(Date.now());
  const parts = i.customId.split(':');
  if (parts[2] === 'open' && parts.length === 5) {
    const revision = Number(parts[4]);
    if (!Number.isSafeInteger(revision) || revision < 1) fail('Invalid ticket panel.');
    const row = panel(c, guild.id, parts[3], revision);
    const post = db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id=? AND message_id=? AND channel_id=? AND panel_id=? AND revision=?')
      .get(guild.id, i.message?.id || '', i.channelId, row.panel_id, revision);
    if (!post || i.message?.author?.id !== c.client.user.id) fail('Use a published ticket panel from this bot.');
    const questions = JSON.parse(row.questions);
    if (!questions.length) {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      await sourceAccess(i, c, await currentMember(i, c));
      await routing(guild, row);
      await open(i, c, row, []);
    }
    else {
      if (db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_forms').get().n >= 500) fail('Too many ticket forms are open. Try again shortly.');
      const nonce = randomBytes(24).toString('base64url');
      db.prepare('INSERT INTO ticket_panel_forms VALUES (?,?,?,?,?,?,?)').run(nonce, guild.id, i.user.id, row.panel_id, row.revision, i.channelId, Date.now() + 300_000);
      const modal = new ModalBuilder().setCustomId(`zeta:ticket-panel:submit:${nonce}`).setTitle(row.title.slice(0, 45));
      for (const [index, question] of questions.entries()) modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId(`question_${index}`).setLabel(question).setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(1).setMaxLength(1000)));
      try { await i.showModal(modal); }
      catch (error) { db.prepare('DELETE FROM ticket_panel_forms WHERE nonce=?').run(nonce); throw error; }
    }
  } else if (parts[2] === 'submit' && parts.length === 4) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await sourceAccess(i, c, await currentMember(i, c));
    const form = db.prepare('DELETE FROM ticket_panel_forms WHERE nonce=? AND guild_id=? AND owner_id=? RETURNING *').get(parts[3], guild.id, i.user.id);
    if (!form || form.channel_id !== i.channelId || form.expires_at <= Date.now()) fail('This ticket form expired. Open the panel again.');
    const row = panel(c, guild.id, form.panel_id, form.revision);
    await routing(guild, row);
    const answers = JSON.parse(row.questions).map((label, index) => {
      let value;
      try { value = i.fields.getTextInputValue(`question_${index}`); } catch { fail('Complete each ticket question.'); }
      if (typeof value !== 'string' || !value.trim() || value.length > 1000) fail('Each ticket answer must contain 1 to 1000 characters.');
      return { label, value: value.trim() };
    });
    await open(i, c, row, answers);
  } else fail('Invalid ticket panel control.');
  return true;
}
module.exports = { init, commands: [{ data, execute }], component };
