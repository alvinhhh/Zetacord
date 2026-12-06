'use strict';
const { SlashCommandBuilder, ChannelType, MessageFlags } = require('discord.js');
const { init, store } = require('./voice-links/store');
const { authorize, manageDestination, reconcile, ready, tick, voiceStateUpdate } = require('./voice-links/runtime');
const { P, fail, admin, respond } = require('./automation/safety');
const data = new SlashCommandBuilder().setName('voicelink').setDescription('Manage voice-linked text channel access')
  .setDefaultMemberPermissions(P.ManageChannels).setDMPermission(false)
  .addSubcommand(s => s.setName('set').setDescription('Link a private text channel to a voice channel')
    .addChannelOption(o => o.setName('voice').setDescription('Voice channel').setRequired(true).addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice))
    .addChannelOption(o => o.setName('text').setDescription('Private text channel').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a link and restore member access')
    .addStringOption(o => o.setName('voice-id').setDescription('Voice channel ID, including a deleted channel').setRequired(true).setMinLength(17).setMaxLength(20)))
  .addSubcommand(s => s.setName('list').setDescription('List links and restoration failures'))
  .addSubcommand(s => s.setName('reconcile').setDescription('Recheck voice presence and restore stale access'));
const commands = [{ data, async execute(i, context) {
  const actor = await admin(i, context, P.ManageChannels);
  if (actor.user.bot) fail('Bots cannot configure voice links.');
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') {
    const rows = db.links(i.guildId), pending = db.access(i.guildId).filter(r => r.state === 'restore' || r.last_error);
    return respond(i, rows.map(r => {
      const recovery = pending.filter(p => p.voice_id === r.voice_id);
      const error = r.last_error ?? recovery.find(p => p.last_error)?.last_error;
      return `<#${r.voice_id}> (${r.voice_id}) → <#${r.text_id}> · ${r.enabled ? 'enabled' : 'restoring'}${recovery.length ? ` · pending ${recovery.length}` : ''}${error ? ` · ${error}` : ''}`;
    }).join('\n') || 'No voice links.');
  }
  if (action === 'reconcile') { await reconcile(i.guild, context); return respond(i, 'Voice links reconciled. Check list for failures.'); }
  const voiceId = action === 'set' ? i.options.getChannel('voice', true).id : i.options.getString('voice-id');
  if (!/^\d{17,20}$/.test(voiceId)) fail('Enter a valid voice channel ID.');
  const existing = db.link(i.guildId, voiceId);
  if (action === 'set') {
    const link = { guild_id: i.guildId, voice_id: voiceId, text_id: i.options.getChannel('text', true).id, actor_id: i.user.id };
    if (existing) fail('This voice channel already has a link. Remove it and finish restoration before setting a new link.');
    if (db.links(i.guildId).length >= 25) fail('Remove a voice link first. The server limit is 25.');
    if (db.links(i.guildId).some(row => row.text_id === link.text_id)) fail('This text channel is already linked.');
    await authorize(i.guild, link);
    await admin(i, context, P.ManageChannels);
    context.db.prepare('INSERT INTO voice_text_links(guild_id,voice_id,text_id,actor_id) VALUES(?,?,?,?)').run(i.guildId, voiceId, link.text_id, i.user.id);
    await reconcile(i.guild, context);
    return respond(i, 'Voice link saved. Check list for failures.');
  }
  if (!existing) return respond(i, 'Voice link not found.');
  // Only a member who can administer the private destination may remove its configuration.
  // Invalid creator authority does not prevent the separate restoration path.
  await manageDestination(i.guild, existing.text_id, await admin(i, context, P.ManageChannels));
  context.db.prepare('UPDATE voice_text_links SET enabled=0 WHERE guild_id=? AND voice_id=?').run(i.guildId, voiceId);
  await reconcile(i.guild, context);
  return respond(i, db.link(i.guildId, voiceId) ? 'Link disabled. Access restoration is pending; check list for failures.' : 'Voice link removed and access restored.');
} }];
module.exports = { commands, init, ready, tick, voiceStateUpdate, reconcile };
