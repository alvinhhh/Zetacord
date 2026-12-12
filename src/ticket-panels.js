'use strict';

const { randomBytes } = require('node:crypto');
const { SlashCommandBuilder, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const { P, fail, inGuild, permitted, embed, reply, channel, botMember } = require('./administration/common');
const { body, clip, label, plain } = require('./administration/display');
const tickets = require('./tickets');
const noMentions = { parse: [] };
const formLifetime = 5 * 60_000;
const questionCount = count => `${count} question${count === 1 ? '' : 's'}`;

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
  // discord.js exposes guild through a prototype getter, not an own property.
  if (management) permitted({ guild, user: i.user, member: actor }, c, P.ManageGuild);
  return actor;
}
async function routing(guild, row, actor) {
  const category = await guild.channels.fetch(row.category_id, { force: true });
  const support = await guild.roles.fetch(row.support_role_id, { force: true });
  if (!category || category.guildId !== guild.id || category.type !== ChannelType.GuildCategory) fail('Ask a manager to select a ticket category in this server with `/ticketpanel setup`.');
  if (!support || support.id === guild.id) fail('Ask a manager to select a support role other than @everyone with `/ticketpanel setup`.');
  if (actor && !category.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels])) fail('You need View Channel and Manage Channels in the ticket category.');
  const bot = await botMember(guild);
  if (!category.permissionsFor(bot)?.has([P.ViewChannel, P.ManageChannels, P.ManageRoles])) fail('The bot needs View Channel, Manage Channels and Manage Roles in the ticket category.');
}
async function sourceAccess(i, c, actor) {
  const source = await i.guild.channels.fetch(i.channelId, { force: true });
  if (!source || source.guildId !== i.guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(source.type) ||
      !source.permissionsFor(actor)?.has(P.ViewChannel)) fail('You cannot use this ticket panel channel. Ask staff to check View Channel access or share the current panel.');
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
    const rows = db.prepare(`SELECT p.*, COUNT(posts.message_id) AS publications FROM ticket_panels p
      LEFT JOIN ticket_panel_posts posts ON posts.guild_id=p.guild_id AND posts.panel_id=p.panel_id AND posts.revision=p.revision
      WHERE p.guild_id=? AND p.enabled=1 GROUP BY p.panel_id ORDER BY p.panel_id LIMIT 25`).all(guild.id);
    if (!rows.length) return reply(i, 'No ticket panels configured. Create one with `/ticketpanel setup`, then post it with `/ticketpanel publish`.');
    const listing = embed(c).setTitle('Ticket panels').setDescription(`${rows.length} of 25 enabled · Saved posts for the current revision`)
      .addFields(rows.map(row => ({
        name: label(row.panel_id, 48),
        value: [label(row.title, 68, 'Support ticket'), `Category <#${row.category_id}> · Support <@&${row.support_role_id}>`,
          `Limit ${row.member_limit} · ${questionCount(JSON.parse(row.questions).length)} · ${row.publications ? `${row.publications} post${row.publications === 1 ? '' : 's'}` : 'Unpublished'}`].join('\n'),
      })));
    return i.editReply({ embeds: [listing], allowedMentions: noMentions });
  }
  const id = i.options.getString('id', true);
  if (!/^[a-z][a-z0-9_-]{0,23}$/.test(id)) fail('Use a panel ID beginning with a lowercase letter and up to 24 lowercase letters, digits, underscores or hyphens.');
  if (action === 'setup') {
    const title = plain(i.options.getString('title', true)).replace(/\s+/gu, ' ');
    const description = plain(i.options.getString('description'));
    const questions = [];
    for (let n = 1; n <= 5; n++) {
      const value = i.options.getString(`question_${n}`);
      if (value !== null && value !== undefined) {
        if (!plain(value) || value.length > 45) fail(`Question ${n} must contain 1 to 45 characters.`);
        questions.push(plain(value).replace(/\s+/gu, ' '));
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
    const updatedPanel = db.prepare('SELECT revision FROM ticket_panels WHERE guild_id=? AND panel_id=?').get(guild.id, id);
    if (updatedPanel) {
      const stale = db.prepare('SELECT * FROM ticket_panel_posts WHERE guild_id=? AND panel_id=? AND revision<?').all(guild.id, id, updatedPanel.revision);
      for (const saved of stale) {
        try {
          const target = await guild.channels.fetch(saved.channel_id);
          const post = await target.messages.fetch(saved.message_id);
          if (post.author.id !== c.client.user.id) continue;
          await post.edit({ components: [], allowedMentions: noMentions,
            embeds: [embed(c).setTitle('Support tickets').setDescription('This panel is closed. Ask staff for the current support channel.')] });
        } catch {}
      }
      db.prepare('DELETE FROM ticket_panel_posts WHERE guild_id=? AND panel_id=? AND revision<?').run(guild.id, id, updatedPanel.revision);
    }
    return reply(i, [`Ticket panel \`${id}\` saved · ${questionCount(questions.length)} · Limit ${limit} per member.`,
      `Category <#${row.category_id}> · Support <@&${row.support_role_id}>`,
      existing?.enabled && 'Earlier buttons and open forms no longer work.',
      `Post the current panel with \`/ticketpanel publish id:${id}\`.`,
    ].filter(Boolean).join('\n'));
  }
  const row = panel(c, guild.id, id);
  if (action === 'publish') {
    await routing(guild, row, actor);
    const targetId = i.options.getChannel('channel', true).id;
    await channel({ guild, user: i.user, member: actor }, c, targetId, { actorPermission: P.ManageChannels });
    if (db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_posts WHERE guild_id=?').get(guild.id).n >= 1000) fail('The saved panel publication limit has been reached. Remove unused panels before posting more.');
    const currentActor = await currentMember(i, c, true);
    const target = await channel({ guild, user: i.user, member: currentActor }, c, targetId, { actorPermission: P.ManageChannels, force: true });
    panel(c, guild.id, id, row.revision);
    const count = JSON.parse(row.questions).length;
    const instructions = count ? `Complete ${questionCount(count)} within 5 minutes. Your answers go into the private ticket with support.`
      : 'Open a private ticket with support, then describe the issue in the new channel.';
    const introduction = embed(c).setTitle(label(row.title, 160, 'Support ticket'))
      .setDescription([body(row.description, 2050), instructions].filter(Boolean).join('\n\n'))
      .setFooter({ text: `Limit of ${row.member_limit} open ticket${row.member_limit === 1 ? '' : 's'} per member across panels.` });
    const post = await target.send({ embeds: [introduction], allowedMentions: noMentions,
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`zeta:ticket-panel:open:${id}:${row.revision}`).setLabel('Open ticket').setStyle(ButtonStyle.Primary))] });
    try {
      db.prepare('INSERT INTO ticket_panel_posts VALUES (?,?,?,?,?)').run(guild.id, post.id, target.id, id, row.revision);
    } catch {
      await post.edit({ components: [], allowedMentions: noMentions }).catch(() => {});
      fail(`Could not register the panel in <#${target.id}>. Check ticket panel storage and republish \`${id}\`.`);
    }
    return reply(i, `Ticket panel \`${id}\` posted in <#${target.id}>.${post.url ? ` [View panel](${post.url})` : ''}`);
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
        // Older publications may have had different copy or a different audience.
        await post.edit({ components: [], allowedMentions: noMentions,
          embeds: [embed(c).setTitle('Support tickets').setDescription('This panel is closed. Ask staff for the current support channel.')] });
      } catch { unchanged++; }
    }
    db.prepare('DELETE FROM ticket_panel_posts WHERE guild_id=? AND panel_id=?').run(guild.id, id);
    return reply(i, `Ticket panel \`${id}\` disabled. Existing tickets remain manageable.${unchanged ? ` ${unchanged} published message${unchanged === 1 ? '' : 's'} could not be edited. The bot rejects those buttons.` : ''}`);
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
      db.prepare('DELETE FROM ticket_panel_forms WHERE guild_id=? AND owner_id=?').run(guild.id, i.user.id);
      if (db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_forms').get().n >= 500) fail('Too many ticket forms are open. Try again shortly.');
      const nonce = randomBytes(24).toString('base64url');
      db.prepare('INSERT INTO ticket_panel_forms VALUES (?,?,?,?,?,?,?)').run(nonce, guild.id, i.user.id, row.panel_id, row.revision, i.channelId, Date.now() + formLifetime);
      const modal = new ModalBuilder().setCustomId(`zeta:ticket-panel:submit:${nonce}`).setTitle(clip(plain(row.title, 'Support ticket'), 45));
      for (const [index, question] of questions.entries()) modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId(`question_${index}`).setLabel(question)
        .setPlaceholder(`${index + 1} of ${questions.length} · ${index === 0 ? 'Leave out passwords and payment card numbers.' : 'Answer here. You can attach files in the ticket.'}`)
        .setStyle(TextInputStyle.Paragraph).setRequired(true).setMinLength(1).setMaxLength(1000)));
      try { await i.showModal(modal); }
      catch (error) { db.prepare('DELETE FROM ticket_panel_forms WHERE nonce=?').run(nonce); throw error; }
    }
  } else if (parts[2] === 'submit' && parts.length === 4) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await sourceAccess(i, c, await currentMember(i, c));
    const form = db.prepare('DELETE FROM ticket_panel_forms WHERE nonce=? AND guild_id=? AND owner_id=? RETURNING *').get(parts[3], guild.id, i.user.id);
    if (!form || form.channel_id !== i.channelId || form.expires_at <= Date.now()) fail('This ticket form expired or was already submitted. Check for an open ticket before starting a new form.');
    const row = panel(c, guild.id, form.panel_id, form.revision);
    await routing(guild, row);
    const answers = JSON.parse(row.questions).map((label, index) => {
      let value;
      try { value = i.fields.getTextInputValue(`question_${index}`); } catch { fail('Complete each ticket question.'); }
      if (typeof value !== 'string' || !plain(value) || value.length > 1000) fail(`Question ${index + 1} needs an answer. Each ticket answer must contain 1 to 1000 characters. Reopen the form to try again.`);
      return { label, value: value.trim() };
    });
    await open(i, c, row, answers);
  } else fail('Invalid ticket panel control.');
  return true;
}
module.exports = { init, commands: [{ data, execute }], component };
