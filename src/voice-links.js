'use strict';
const { SlashCommandBuilder, ChannelType, MessageFlags } = require('discord.js');
const { init, store } = require('./voice-links/store');
const { authorize, manageDestination, reconcile, ready, tick, voiceStateUpdate } = require('./voice-links/runtime');
const { P, fail, admin } = require('./automation/safety');
const data = new SlashCommandBuilder().setName('voicelink').setDescription('Manage voice-linked text channel access')
  .setDefaultMemberPermissions(P.ManageChannels).setDMPermission(false)
  .addSubcommand(s => s.setName('set').setDescription('Link a private text channel to a voice channel')
    .addChannelOption(o => o.setName('voice').setDescription('Voice channel').setRequired(true).addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice))
    .addChannelOption(o => o.setName('text').setDescription('Private text channel').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a link and restore member access')
    .addStringOption(o => o.setName('voice-id').setDescription('Voice channel ID, including a deleted channel').setRequired(true).setMinLength(17).setMaxLength(20)))
  .addSubcommand(s => s.setName('list').setDescription('List links and restoration failures'))
  .addSubcommand(s => s.setName('reconcile').setDescription('Recheck voice presence and restore stale access'));

function respond(i, content, embeds = []) {
  return i.editReply({ content, embeds, allowedMentions: { parse: [] } });
}

// Stored failures can include old wording. Display only specific recovery guidance.
function recovery(error) {
  if (!error) return '';
  if (/explicitly deny/.test(error)) return 'Deny View Channel for @everyone in the text channel.';
  if (/voice channel.*Zetacord/.test(error)) return 'Check access to the voice channel for the creator and Zetacord.';
  if (/configuring member|creator/.test(error)) return 'Check the creator’s channel and role permissions.';
  if (/10003|unavailable/.test(error)) return 'Check for a deleted channel or remove the stale link.';
  if (/10007/.test(error)) return 'Check whether the member is still in the server.';
  if (/50001/.test(error)) return 'Check that Zetacord can see both channels.';
  if (/Read Message History/.test(error)) return 'Check View Channel, Read Message History, Manage Channels and Manage Roles for Zetacord.';
  if (/50013|permission/.test(error)) return 'Check View Channel and Manage Roles for Zetacord.';
  if (/429/.test(error)) return 'Discord’s rate limit is active. Try again shortly.';
  if (/limit reached/.test(error)) return 'The temporary access limit was reached.';
  return 'Check channel access and retry reconciliation.';
}

function status(db, guild) {
  const access = db.access(guild);
  return db.links(guild).map(link => {
    const entries = access.filter(row => row.voice_id === link.voice_id);
    const pending = entries.filter(row => !link.enabled || row.state !== 'active' || row.last_error);
    const error = link.last_error || pending.find(row => row.last_error)?.last_error;
    const active = entries.length - pending.length;
    const state = [
      link.enabled ? (pending.length ? 'enabled · grants paused' : 'enabled') : 'restoring',
      active && `${active} active`,
      pending.length && `${pending.length} pending`,
    ];
    const route = `<#${link.voice_id}> → <#${link.text_id}>`;
    const issue = recovery(error);
    return {
      id: link.voice_id, enabled: link.enabled, route, issue, pending: pending.length,
      field: {
        name: `Voice ID ${link.voice_id}`,
        value: `${route} · ${state.filter(Boolean).join(' · ')}${issue ? `\n${issue}` : ''}`,
      },
    };
  });
}

function list(i, db) {
  const rows = status(db, i.guildId);
  if (!rows.length) return respond(i, 'No voice links. Use `/voicelink set` to pair a voice channel with a private text channel.');
  const enabled = rows.filter(row => row.enabled).length;
  const issues = rows.filter(row => row.issue || row.pending || !row.enabled).length;
  const heading = `**Voice links · ${rows.length}/25** · ${enabled} enabled · ${rows.length - enabled} restoring`;
  const hint = issues ? 'After fixing access, run `/voicelink reconcile`.'
    : 'Use the voice ID with `/voicelink remove` to end a link.';
  const fields = rows.slice(0, 25).map(row => row.field);
  const lines = fields.map(field => `${field.value}\n${field.name}`).join('\n\n');
  const text = `${heading}\n${lines}\n${hint}`;
  if (text.length <= 2000) return respond(i, text);
  // At 25 links, fixed length status fields fit in one embed without dropping a destination.
  return respond(i, heading, [{ fields, footer: { text: hint } }]);
}

const commands = [{ data, async execute(i, context) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const actor = await admin(i, context, P.ManageChannels);
  if (actor.user.bot) fail('Bots cannot configure voice links.');
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return list(i, db);
  if (action === 'reconcile') {
    await reconcile(i.guild, context);
    const rows = status(db, i.guildId);
    if (!rows.length) return respond(i, 'No voice links remain. Use `/voicelink set` to add a link.');
    const issues = rows.filter(row => row.issue || row.pending || !row.enabled).length;
    return respond(i, `Checked ${rows.length} voice link${rows.length === 1 ? '' : 's'}. ` +
      (issues ? `${issues} need${issues === 1 ? 's' : ''} attention. See \`/voicelink list\`.` : 'No pending changes or errors recorded.'));
  }
  const voiceId = action === 'set' ? i.options.getChannel('voice', true).id : i.options.getString('voice-id');
  if (!/^\d{17,20}$/.test(voiceId)) fail('Enter a 17–20 digit voice channel ID from `/voicelink list`.');
  const existing = db.link(i.guildId, voiceId);
  if (action === 'set') {
    const link = { guild_id: i.guildId, voice_id: voiceId, text_id: i.options.getChannel('text', true).id, actor_id: i.user.id };
    if (existing) fail('This voice channel already has a link. Use `/voicelink remove` and wait for restoration before setting a new link.');
    if (db.links(i.guildId).length >= 25) fail('The server has 25 voice links. Use `/voicelink remove` before adding another.');
    if (db.links(i.guildId).some(row => row.text_id === link.text_id)) fail('This text channel is already linked. Choose another private text channel.');
    await authorize(i.guild, link);
    await admin(i, context, P.ManageChannels);
    const current = db.links(i.guildId);
    if (current.some(row => row.voice_id === voiceId)) fail('This voice channel already has a link. Use `/voicelink remove` and wait for restoration before setting a new link.');
    if (current.length >= 25) fail('The server has 25 voice links. Use `/voicelink remove` before adding another.');
    if (current.some(row => row.text_id === link.text_id)) fail('This text channel is already linked. Choose another private text channel.');
    context.db.prepare('INSERT INTO voice_text_links(guild_id,voice_id,text_id,actor_id) VALUES(?,?,?,?)').run(i.guildId, voiceId, link.text_id, i.user.id);
    await reconcile(i.guild, context);
    const saved = status(db, i.guildId).find(row => row.id === voiceId);
    if (!saved?.enabled) return respond(i, 'The link changed during setup. Check `/voicelink list` for its current status.');
    const note = saved.issue || saved.pending ? `${saved.issue || 'Access changes are pending.'} See \`/voicelink list\`.`
      : 'Eligible members get View Channel and Read Message History while connected.';
    return respond(i, `**Voice link saved** · ${saved.route}\n${note}`);
  }
  if (!existing) return respond(i, 'Voice link not found. Copy the voice ID from `/voicelink list`.');
  // Only a member who can administer the private destination may remove its configuration.
  // Invalid creator authority does not prevent the separate restoration path.
  await manageDestination(i.guild, existing.text_id, await admin(i, context, P.ManageChannels));
  context.db.prepare('UPDATE voice_text_links SET enabled=0 WHERE guild_id=? AND voice_id=?').run(i.guildId, voiceId);
  await reconcile(i.guild, context);
  const remaining = status(db, i.guildId).find(row => row.id === voiceId);
  if (remaining) return respond(i, `**Link disabled** · ${remaining.route}\nAccess restoration is pending for ${remaining.pending} member${remaining.pending === 1 ? '' : 's'}. ${remaining.issue || 'Restoration will continue automatically.'} Check \`/voicelink list\`.`);
  return respond(i, `Voice link removed · \`${voiceId}\`. Previous member access restored.`);
} }];
module.exports = { commands, init, ready, tick, voiceStateUpdate, reconcile };
