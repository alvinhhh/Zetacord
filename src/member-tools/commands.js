const { choices: counterKinds, counterKey, validateSource } = require('./counters');
const { randomBytes } = require('node:crypto');
const {
  SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags,
  ModalBuilder, ActionRowBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { init, home, fail, quiet } = require('./store');
const { administrator, isStaffOnlyChannel, managedChannel, publicText, has } = require('./access');
const { privateLists } = require('../automation/lists');
const { clean, when, relative } = require('../engagement/display');

const reply = (i, content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: quiet });
const edit = (i, content) => i.editReply({ content, allowedMentions: quiet });
function ready(i, context) {
  if (!home(context, i.guildId) || !i.guild) fail('Use this command in the configured server.');
  init(context.db);
  return context.db;
}
const integerId = text => {
  if (!/^[1-9]\d{0,14}$/.test(text)) fail('Copy the numeric ID from `/reminder list` without the # sign.');
  return Number(text);
};
function keyword(text) {
  const value = text.trim().toLocaleLowerCase('en-US');
  if (value.length < 2 || value.length > 60) fail('Keywords must contain 2–60 characters.');
  return value;
}

const lists = privateLists('member', {
  reminders(i, context) {
    const db = ready(i, context);
    const items = db.prepare(`SELECT id,body,due_ms,state,attempts FROM mt_reminders WHERE guild_id=? AND user_id=?
      AND state IN ('pending','sending','failed') ORDER BY state='failed',due_ms,id LIMIT 25`).all(i.guildId, i.user.id);
    const rows = items.map(r => {
      const state = r.state === 'failed' ? 'Delivery failed' : r.state === 'sending' ? 'Sending' :
        `${r.attempts ? 'Retry' : 'Due'} ${when(r.due_ms)}`;
      return `**#${r.id}** · ${state}\n${clean(r.body, 86)}`;
    });
    const failed = items.some(r => r.state === 'failed');
    return { title: 'DM reminders', rows, empty: 'No pending reminders. Schedule a DM with `/reminder add`.',
      hint: failed ? 'For failed reminders, check your DMs and reschedule with `/reminder add`. Remove the old ID with `/reminder cancel`.' :
        'Use `/reminder cancel` with a pending reminder ID.' };
  },
  counters(i, context) {
    const db = ready(i, context);
    const items = db.prepare(`SELECT c.kind,c.channel_id,c.updated_ms,s.template,s.notation,s.role_id,x.source
      FROM mt_counters c LEFT JOIN mt_counter_styles s USING (guild_id,kind)
      LEFT JOIN mt_counter_sources x USING (guild_id,kind) WHERE c.guild_id=? ORDER BY c.kind`).all(i.guildId);
    const rows = items.map(r => {
      const source = r.role_id ? ` · <@&${r.role_id}>` : r.source ? ` · ${clean(r.source)}` : '';
      const next = r.updated_ms + 600000;
      const timing = next > Date.now() ? `eligible for a check ${relative(next)}` : 'check due';
      return `${r.kind} · <#${r.channel_id}>${source}\n${r.notation || 'plain'}${r.template ? ` · ${clean(r.template)}` : ''} · ${timing}`;
    });
    return { title: 'Channel counters', rows, empty: 'No counters configured. Start with `/servertools counter set` and an existing voice channel.',
      hint: 'Removing a counter keeps its channel and current name.' };
  },
}, async (i, context, kind) => {
  if (kind === 'counters') await administrator(i);
});

const reminder = {
  data: new SlashCommandBuilder().setName('reminder').setDescription('Manage direct-message reminders').setDMPermission(false)
    .addSubcommand(s => s.setName('add').setDescription('Schedule a reminder by direct message')
      .addIntegerOption(o => o.setName('minutes').setDescription('Minutes from now').setMinValue(1).setMaxValue(525600).setRequired(true))
      .addStringOption(o => o.setName('text').setDescription('Reminder text').setMaxLength(1000).setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('List your pending or failed reminders'))
    .addSubcommand(s => s.setName('cancel').setDescription('Cancel one of your reminders')
      .addStringOption(o => o.setName('id').setDescription('Reminder ID').setRequired(true))),
  async execute(i, context) {
    const db = ready(i, context);
    const sub = i.options.getSubcommand();
    if (sub === 'add') {
      const count = db.prepare("SELECT count(*) AS n FROM mt_reminders WHERE guild_id=? AND user_id=? AND state IN ('pending','sending')").get(i.guildId, i.user.id).n;
      if (count >= 25) fail('You can have up to 25 pending reminders. Check `/reminder list` and free a slot with `/reminder cancel`.');
      const body = i.options.getString('text', true).trim();
      if (!body) fail('Enter reminder text.');
      const due = Date.now() + i.options.getInteger('minutes', true) * 60000;
      const result = db.prepare('INSERT INTO mt_reminders(guild_id,user_id,body,due_ms) VALUES(?,?,?,?)').run(i.guildId, i.user.id, body, due);
      return reply(i, `**Reminder #${result.lastInsertRowid}** · DM scheduled for ${when(due)}\nKeep DMs enabled. Cancel with \`/reminder cancel id:${result.lastInsertRowid}\`.`);
    }
    if (sub === 'cancel') {
      const id = integerId(i.options.getString('id', true));
      const result = db.prepare("DELETE FROM mt_reminders WHERE id=? AND guild_id=? AND user_id=? AND state IN ('pending','failed')").run(id, i.guildId, i.user.id);
      return reply(i, result.changes ? `Reminder #${id} canceled.` : 'Reminder not found, already delivered, or currently being delivered.');
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    return lists.show(i, context, 'reminders');
  },
};

const afk = {
  data: new SlashCommandBuilder().setName('afk').setDescription('Set or clear your away status').setDMPermission(false)
    .addSubcommand(s => s.setName('set').setDescription('Show your away reason when someone mentions you')
      .addStringOption(o => o.setName('reason').setDescription('Reason visible to members who mention you').setMaxLength(200)))
    .addSubcommand(s => s.setName('clear').setDescription('Clear your away status')),
  async execute(i, context) {
    const db = ready(i, context);
    if (i.options.getSubcommand() === 'clear') {
      db.prepare('DELETE FROM mt_afk WHERE guild_id=? AND user_id=?').run(i.guildId, i.user.id);
      return reply(i, 'Away status cleared.');
    }
    const reason = i.options.getString('reason')?.trim() || 'Away';
    db.prepare(`INSERT INTO mt_afk VALUES(?,?,?,?) ON CONFLICT(guild_id,user_id)
      DO UPDATE SET reason=excluded.reason,since_ms=excluded.since_ms`).run(i.guildId, i.user.id, reason, Date.now());
    return reply(i, `**Away**${reason === 'Away' ? '' : ` · ${clean(reason)}`}\nMembers see this when they mention you. Send a message or use \`/afk clear\` to return.`);
  },
};

const highlight = {
  data: new SlashCommandBuilder().setName('highlight').setDescription('Opt into keyword alerts by direct message').setDMPermission(false)
    .addSubcommand(s => s.setName('add').setDescription('Consent to direct-message alerts for a keyword')
      .addStringOption(o => o.setName('keyword').setDescription('Literal text, 2–60 characters').setMinLength(2).setMaxLength(60).setRequired(true)))
    .addSubcommand(s => s.setName('remove').setDescription('Remove one keyword')
      .addStringOption(o => o.setName('keyword').setDescription('Keyword to remove').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('List your keyword alerts'))
    .addSubcommand(s => s.setName('clear').setDescription('Remove all your keyword alerts')),
  async execute(i, context) {
    const db = ready(i, context);
    const sub = i.options.getSubcommand();
    if (sub === 'clear') {
      db.prepare('DELETE FROM mt_highlights WHERE guild_id=? AND user_id=?').run(i.guildId, i.user.id);
      return reply(i, 'Keyword alerts cleared.');
    }
    if (sub === 'list') {
      const rows = db.prepare('SELECT keyword FROM mt_highlights WHERE guild_id=? AND user_id=? ORDER BY keyword').all(i.guildId, i.user.id);
      return reply(i, rows.length ? `**Keyword alerts · ${rows.length}/10**\n${rows.map(r => `• ${clean(r.keyword)}`).join('\n')}\nUse \`/highlight remove\` for one keyword or \`/highlight clear\` for all.` :
        'No keyword alerts. Opt in to DMs with `/highlight add`.');
    }
    const value = keyword(i.options.getString('keyword', true));
    if (sub === 'remove') {
      const removed = db.prepare('DELETE FROM mt_highlights WHERE guild_id=? AND user_id=? AND keyword=?').run(i.guildId, i.user.id, value);
      return reply(i, removed.changes ? `Removed the alert for “${clean(value)}”.` : 'Keyword not found. Check `/highlight list`.');
    }
    if (db.prepare('SELECT count(*) AS n FROM mt_highlights WHERE guild_id=? AND user_id=?').get(i.guildId, i.user.id).n >= 10) fail('You can have up to 10 keywords. Remove one with `/highlight remove`.');
    const added = db.prepare('INSERT OR IGNORE INTO mt_highlights VALUES(?,?,?)').run(i.guildId, i.user.id, value);
    return reply(i, `Alert ${added.changes ? 'enabled' : 'already enabled'} for “${clean(value)}”. You’ll receive at most one link per minute from channels you can read.`);
  },
};

const form = {
  data: new SlashCommandBuilder().setName('form').setDescription('Submit a form to the configured staff channel').setDMPermission(false)
    .addSubcommand(s => s.setName('list').setDescription('List available staff forms'))
    .addSubcommand(s => s.setName('submit').setDescription('Open a form; your response will be sent to staff')
      .addStringOption(o => o.setName('name').setDescription('Form name from /form list').setRequired(true))),
  async execute(i, context) {
    const db = ready(i, context);
    if (i.options.getSubcommand() === 'list') {
      const rows = db.prepare('SELECT name FROM mt_forms WHERE guild_id=? ORDER BY name').all(i.guildId);
      return reply(i, rows.length ? `**Staff forms**\n${rows.map(r => `\`${r.name}\``).join(' · ')}\nOpen one with \`/form submit\`.` :
        'No forms configured. Staff can create one with `/servertools forms create`.');
    }
    const entry = db.prepare('SELECT * FROM mt_forms WHERE guild_id=? AND name=?').get(i.guildId, i.options.getString('name', true).trim().toLowerCase());
    if (!entry) fail('Form not found. Use /form list.');
    const now = Date.now();
    db.prepare('DELETE FROM mt_form_sessions WHERE guild_id=? AND expires_ms<?').run(i.guildId, now);
    const sessions = db.prepare('SELECT count(*) AS n, MIN(expires_ms) AS first FROM mt_form_sessions WHERE guild_id=? AND user_id=?').get(i.guildId, i.user.id);
    if (sessions.n >= 3) fail(`You have three open forms. Finish one or try again ${relative(sessions.first)}.`);
    const token = randomBytes(18).toString('hex');
    db.prepare('INSERT INTO mt_form_sessions VALUES(?,?,?,?,?)').run(token, i.guildId, i.user.id, entry.id, now + 600000);
    const modal = new ModalBuilder().setCustomId(`mt:form:${token}`).setTitle(`Form: ${entry.name}`)
      .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('response')
        .setLabel(entry.prompt).setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true)));
    try { return await i.showModal(modal); }
    catch (error) { db.prepare('DELETE FROM mt_form_sessions WHERE token=?').run(token); throw error; }
  },
};

const servertools = {
  data: new SlashCommandBuilder().setName('servertools').setDescription('Configure member and server tools').setDMPermission(false).setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommandGroup(g => g.setName('starboard').setDescription('Configure the public message starboard')
      .addSubcommand(s => s.setName('set').setDescription('Use a public text channel for starred message links')
        .addChannelOption(o => o.setName('channel').setDescription('Public text channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
        .addIntegerOption(o => o.setName('threshold').setDescription('Distinct human stars, excluding the author').setMinValue(2).setMaxValue(20).setRequired(true)))
      .addSubcommand(s => s.setName('off').setDescription('Disable starboard and remove tracked posts')))
    .addSubcommandGroup(g => g.setName('forms').setDescription('Configure staff forms')
      .addSubcommand(s => s.setName('create').setDescription('Create or update a form that sends responses to staff')
        .addStringOption(o => o.setName('name').setDescription('Lowercase letters, numbers and hyphens').setMaxLength(30).setRequired(true))
        .addStringOption(o => o.setName('prompt').setDescription('Response field label').setMaxLength(45).setRequired(true))
        .addChannelOption(o => o.setName('channel').setDescription('Staff channel; @everyone must not have access').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(s => s.setName('remove').setDescription('Remove a form and cancel undelivered responses')
        .addStringOption(o => o.setName('name').setDescription('Form name').setRequired(true))))
    .addSubcommandGroup(g => g.setName('voice').setDescription('Configure temporary voice rooms')
      .addSubcommand(s => s.setName('set').setDescription('Create a room when a member joins this lobby')
        .addChannelOption(o => o.setName('lobby').setDescription('Voice lobby whose permissions will be copied').addChannelTypes(ChannelType.GuildVoice).setRequired(true))
        .addIntegerOption(o => o.setName('limit').setDescription('Room member limit').setMinValue(2).setMaxValue(99).setRequired(true)))
      .addSubcommand(s => s.setName('off').setDescription('Stop creating rooms; empty tracked rooms are still removed')))
    .addSubcommandGroup(g => g.setName('counter').setDescription('Rename designated voice channels with server counts')
      .addSubcommand(s => s.setName('set').setDescription('Use an existing voice channel as a counter')
        .addStringOption(o => o.setName('kind').setDescription('Count to display').setRequired(true).addChoices(
          ...counterKinds))
        .addChannelOption(o => o.setName('channel').setDescription('Voice channel to rename').addChannelTypes(ChannelType.GuildVoice).setRequired(true))
        .addStringOption(o=>o.setName('template').setDescription('Channel name with {count}, such as Members · {count}').setMaxLength(80))
        .addStringOption(o=>o.setName('notation').setDescription('Number format').addChoices(...['plain','grouped','compact'].map(value=>({name:value,value}))))
        .addRoleOption(o => o.setName('role').setDescription('Role to count for role members'))
        .addStringOption(o => o.setName('source').setDescription('GitHub owner/repo, Steam app ID, Bluesky handle or YouTube channel ID').setMaxLength(150))
        .addStringOption(o => o.setName('slot').setDescription('Name for an additional counter of this kind').setMaxLength(20)))
      .addSubcommand(s => s.setName('list').setDescription('List configured counters and their channels'))
      .addSubcommand(s => s.setName('remove').setDescription('Stop updating a counter; keep its channel')
        .addStringOption(o => o.setName('kind').setDescription('Counter kind').setRequired(true).addChoices(
          ...counterKinds))
        .addStringOption(o => o.setName('slot').setDescription('Slot name, if one was used').setMaxLength(20)))),
  async execute(i, context) {
    const db = ready(i, context);
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    await administrator(i);
    const group = i.options.getSubcommandGroup();
    const sub = i.options.getSubcommand();
    if (group === 'starboard') {
      if (sub === 'off') {
        db.prepare('DELETE FROM mt_starboards WHERE guild_id=?').run(i.guildId);
        return edit(i, 'Starboard disabled. Cleanup of tracked links starts on the next maintenance check.');
      }
      const channel = await managedChannel(i, i.options.getChannel('channel', true).id, [P.SendMessages]);
      if (!publicText(channel)) fail('Select a public, non-NSFW text channel with no restricted view or history overwrites.');
      db.prepare(`INSERT INTO mt_starboards VALUES(?,?,?) ON CONFLICT(guild_id)
        DO UPDATE SET channel_id=excluded.channel_id,threshold=excluded.threshold`).run(i.guildId, channel.id, i.options.getInteger('threshold', true));
      return edit(i, `Starboard · <#${channel.id}> · ${i.options.getInteger('threshold', true)} distinct stars required.\nOnly links to public, non-NSFW text messages qualify. Bots and the author don’t count.`);
    }
    if (group === 'forms') {
      const name = i.options.getString('name', true).trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(name)) fail('Use 1–30 lowercase letters, numbers or hyphens for the form name.');
      const existing = db.prepare('SELECT id FROM mt_forms WHERE guild_id=? AND name=?').get(i.guildId, name);
      if (sub === 'remove') {
        if (existing) {
          db.prepare('DELETE FROM mt_forms WHERE id=?').run(existing.id);
          db.prepare('DELETE FROM mt_form_sessions WHERE form_id=?').run(existing.id);
          db.prepare("UPDATE mt_submissions SET state='canceled',body='' WHERE form_id=? AND state='pending'").run(existing.id);
        }
        return edit(i, existing ? `Removed \`${name}\` and cancelled pending responses.` : 'Form not found. Check `/form list`.');
      }
      const channel = await managedChannel(i, i.options.getChannel('channel', true).id, [P.SendMessages, P.EmbedLinks]);
      if (!await isStaffOnlyChannel(i.guild, channel, i.client.user.id)) {
        fail('Use a private staff text channel restricted from @everyone and non-staff roles or members.');
      }
      if (!existing && db.prepare('SELECT count(*) AS n FROM mt_forms WHERE guild_id=?').get(i.guildId).n >= 20) fail('You can configure up to 20 forms.');
      const prompt = i.options.getString('prompt', true).trim();
      if (!prompt) fail('Enter a response field label.');
      db.prepare(`INSERT INTO mt_forms(guild_id,name,prompt,channel_id) VALUES(?,?,?,?) ON CONFLICT(guild_id,name)
        DO UPDATE SET prompt=excluded.prompt,channel_id=excluded.channel_id`).run(i.guildId, name, prompt, channel.id);
      return edit(i, `Responses to \`${name}\` go to <#${channel.id}>. Members can use \`/form submit name:${name}\`.`);
    }
    if (group === 'voice') {
      if (sub === 'off') {
        db.prepare('DELETE FROM mt_voice_config WHERE guild_id=?').run(i.guildId);
        return edit(i, 'Temporary room creation disabled.');
      }
      const lobby = await managedChannel(i, i.options.getChannel('lobby', true).id, [P.ManageChannels, P.MoveMembers, P.Connect]);
      if (lobby.type !== ChannelType.GuildVoice) fail('Select a voice channel.');
      if (db.prepare('SELECT 1 FROM mt_counters WHERE guild_id=? AND channel_id=?').get(i.guildId, lobby.id)
        || db.prepare('SELECT 1 FROM mt_voice_rooms WHERE channel_id=?').get(lobby.id)) fail('A counter or temporary room cannot be used as the lobby.');
      db.prepare(`INSERT INTO mt_voice_config VALUES(?,?,?) ON CONFLICT(guild_id)
        DO UPDATE SET lobby_id=excluded.lobby_id,user_limit=excluded.user_limit`).run(i.guildId, lobby.id, i.options.getInteger('limit', true));
      return edit(i, `Voice lobby · <#${lobby.id}> · ${i.options.getInteger('limit', true)} members per room.\nNew rooms copy lobby permissions. Creators receive no extra permissions.`);
    }
    if (sub === 'list') return lists.show(i, context, 'counters');
    const kind = i.options.getString('kind', true);
    const key = counterKey(kind, i.options.getString('slot'));
    if (sub === 'remove') {
      const removed = db.prepare('DELETE FROM mt_counters WHERE guild_id=? AND kind=?').run(i.guildId, key);
      db.prepare('DELETE FROM mt_counter_styles WHERE guild_id=? AND kind=?').run(i.guildId, key);
      db.prepare('DELETE FROM mt_counter_sources WHERE guild_id=? AND kind=?').run(i.guildId, key);
      return edit(i, removed.changes ? `Stopped \`${key}\`. The channel keeps its current name.` : 'Counter not found. Check the kind and slot with `/servertools counter list`.');
    }
    const channel = await managedChannel(i, i.options.getChannel('channel', true).id, [P.ManageChannels]);
    if (channel.type !== ChannelType.GuildVoice) fail('Select a voice channel.');
    if (db.prepare('SELECT 1 FROM mt_voice_config WHERE guild_id=? AND lobby_id=?').get(i.guildId, channel.id)
      || db.prepare('SELECT 1 FROM mt_voice_rooms WHERE channel_id=?').get(channel.id)) fail('The lobby and temporary rooms cannot be used as counters.');
    const used = db.prepare('SELECT kind FROM mt_counters WHERE guild_id=? AND channel_id=?').get(i.guildId, channel.id);
    if (used && used.kind !== key) fail('That channel is already used by another counter.');
    const template=i.options.getString('template'), notation=i.options.getString('notation') || 'plain';
    if (template && !template.includes('{count}')) fail('Include `{count}` in the template, such as `Members · {count}`.');
    const role=kind==='role' ? i.options.getRole('role') : null;
    if (kind==='role' && (!role || role.guild.id!==i.guildId)) fail('Choose the role to count.');
    const source = i.options.getString('source')?.trim();
    validateSource(kind, source);
    const existing = db.prepare('SELECT 1 FROM mt_counters WHERE guild_id=? AND kind=?').get(i.guildId, key);
    if (!existing && db.prepare('SELECT count(*) AS n FROM mt_counters WHERE guild_id=?').get(i.guildId).n >= 25)
      fail('This server already has 25 counter channels.');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO mt_counters(guild_id,kind,channel_id) VALUES(?,?,?) ON CONFLICT(guild_id,kind)
        DO UPDATE SET channel_id=excluded.channel_id,updated_ms=0`).run(i.guildId, key, channel.id);
      db.prepare(`INSERT INTO mt_counter_styles VALUES(?,?,?,?,?) ON CONFLICT(guild_id,kind)
        DO UPDATE SET template=excluded.template,notation=excluded.notation,role_id=excluded.role_id`)
        .run(i.guildId, key, template ?? null, notation, role?.id ?? null);
      if (source) db.prepare('INSERT OR REPLACE INTO mt_counter_sources VALUES(?,?,?)').run(i.guildId, key, source);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return edit(i, `Saved \`${key}\` · <#${channel.id}> · ${notation}${template ? ` · ${clean(template)}` : ''}\nChecks run at most once every ten minutes.`);
  },
};

async function component(i, context) {
  if (await lists.component(i, context)) return true;
  if (!i.isModalSubmit?.() || !/^mt:form:[a-f0-9]{36}$/.test(i.customId)) return false;
  const db = ready(i, context);
  const token = i.customId.slice(8);
  const now = Date.now();
  const session = db.prepare('SELECT * FROM mt_form_sessions WHERE token=? AND guild_id=? AND user_id=? AND expires_ms>?').get(token, i.guildId, i.user.id, now);
  if (!session) { await reply(i, 'This form has expired or was already submitted. Open /form submit again.'); return true; }
  const entry = db.prepare('SELECT * FROM mt_forms WHERE id=? AND guild_id=?').get(session.form_id, i.guildId);
  if (!entry) { await reply(i, 'This form is no longer available.'); return true; }
  const body = i.fields.getTextInputValue('response').trim();
  if (!body || body.length > 2000) fail('Enter a response of 1–2000 characters.');
  const recent = db.prepare('SELECT count(*) AS n, MIN(created_ms) AS first FROM mt_submissions WHERE guild_id=? AND user_id=? AND created_ms>?').get(i.guildId, i.user.id, now - 86400000);
  if (recent.n >= 10) fail(`You can submit up to 10 forms per day. The next slot opens ${relative(recent.first + 86400000)}.`);
  db.exec('SAVEPOINT mt_submit');
  try {
    const claimed = db.prepare('DELETE FROM mt_form_sessions WHERE token=? AND guild_id=? AND user_id=? AND expires_ms>?')
      .run(token, i.guildId, i.user.id, now);
    if (!claimed.changes) fail('This form has expired or was already submitted.');
    db.prepare('INSERT INTO mt_submissions(guild_id,user_id,form_id,form_name,channel_id,body,created_ms,due_ms) VALUES(?,?,?,?,?,?,?,?)')
      .run(i.guildId, i.user.id, entry.id, entry.name, entry.channel_id, body, now, now);
    db.exec('RELEASE mt_submit');
  } catch (error) {
    db.exec('ROLLBACK TO mt_submit; RELEASE mt_submit');
    throw error;
  }
  await reply(i, `Response saved for delivery to staff · \`${entry.name}\`. You have ${9 - recent.n} of 10 submissions left in the rolling 24-hour window.`);
  return true;
}

module.exports = { commands: [reminder, afk, highlight, form, servertools], component };
