'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const C = require('./common');
const roles = require('./roles');
const invites = require('./invites');
const feeds = require('./feeds');
const activity = require('./activity');

const name = s => s.addStringOption(o => o.setName('name').setDescription('Menu name').setRequired(true).setMaxLength(30));
const role = s => s.addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true));
const metric = s => s.addStringOption(o => o.setName('metric').setDescription('Activity metric').setRequired(true)
  .addChoices(...activity.metrics.map(value => ({ name: value.replace('_', ' '), value }))));
const threshold = s => s.addIntegerOption(o => o.setName('threshold').setDescription('Recorded total').setRequired(true).setMinValue(1).setMaxValue(1000000000));
const channel = s => s.addChannelOption(o => o.setName('channel').setDescription('Text channel').setRequired(true).addChannelTypes(C.ChannelType.GuildText, C.ChannelType.GuildAnnouncement));

const rolemenu = new SlashCommandBuilder().setName('rolemenu').setDescription('Configure self-service role menus').setDMPermission(false)
  .setDefaultMemberPermissions(C.P.ManageGuild | C.P.ManageRoles)
  .addSubcommand(s => channel(name(s.setName('create').setDescription('Create a menu')))
    .addStringOption(o => o.setName('mode').setDescription('Role selection').setRequired(true).addChoices({ name: 'Single role', value: 'single' }, { name: 'Pick many', value: 'many' }, { name: 'Sticky (add only)', value: 'sticky' }, { name: 'Remove only', value: 'remove-only' }))
    .addStringOption(o => o.setName('transport').setDescription('Controls').setRequired(true).addChoices({ name: 'Buttons', value: 'buttons' }, { name: 'Reactions', value: 'reactions' }))
    .addStringOption(o => o.setName('title').setDescription('Menu heading').setMaxLength(100))
    .addIntegerOption(o => o.setName('max-selections').setDescription('Pick-many role limit (default 20)').setMinValue(1).setMaxValue(20)))
  .addSubcommand(s => role(name(s.setName('option').setDescription('Add or update an option')))
    .addStringOption(o => o.setName('label').setDescription('Option label').setMaxLength(80))
    .addStringOption(o => o.setName('emoji').setDescription('Unicode or server emoji').setMaxLength(100))
    .addStringOption(o => o.setName('requires').setDescription('Required role IDs separated by spaces').setMaxLength(220))
    .addStringOption(o => o.setName('excludes').setDescription('Excluded role IDs separated by spaces').setMaxLength(220))
    .addBooleanOption(o => o.setName('joinable').setDescription('Allow /rank join and leave')))
  .addSubcommand(s => role(name(s.setName('remove-option').setDescription('Remove an option'))))
  .addSubcommand(s => name(s.setName('publish').setDescription('Publish menu controls'))
    .addIntegerOption(o => o.setName('max-selections').setDescription('Set or update the pick-many role limit').setMinValue(1).setMaxValue(20)))
  .addSubcommand(s => name(s.setName('remove').setDescription('Remove a menu')))
  .addSubcommand(s => s.setName('list').setDescription('List configured menus'));
const rank = new SlashCommandBuilder().setName('rank').setDescription('Join or leave configured ranks').setDMPermission(false)
  .addSubcommand(s => s.setName('list').setDescription('List joinable ranks'))
  .addSubcommand(s => role(s.setName('join').setDescription('Join a rank')))
  .addSubcommand(s => role(s.setName('leave').setDescription('Leave a rank')));
const servermanage = new SlashCommandBuilder().setName('servermanage').setDescription('Server automation and activity').setDMPermission(false).setDefaultMemberPermissions(C.P.ManageGuild)
  .addSubcommandGroup(g => g.setName('autorole').setDescription('Delayed roles for future joins')
    .addSubcommand(s => role(s.setName('set').setDescription('Set a delayed autorole')).addIntegerOption(o => o.setName('seconds').setDescription('Delay after joining').setRequired(true).setMinValue(1).setMaxValue(604800)))
    .addSubcommand(s => role(s.setName('remove').setDescription('Remove an autorole')))
    .addSubcommand(s => s.setName('list').setDescription('List autoroles')))
  .addSubcommandGroup(g => g.setName('feed').setDescription('Private event feed')
    .addSubcommand(s => channel(s.setName('set').setDescription('Set the staff event channel'))
      .addStringOption(o => o.setName('events').setDescription('member,audit,channel,role,message').setMaxLength(100)))
    .addSubcommand(s => s.setName('off').setDescription('Disable the event feed')))
  .addSubcommandGroup(g => g.setName('milestone').setDescription('Announce activity thresholds')
    .addSubcommand(s => channel(threshold(metric(s.setName('set').setDescription('Set a milestone')))))
    .addSubcommand(s => threshold(metric(s.setName('remove').setDescription('Remove a milestone')))))
  .addSubcommand(s => metric(s.setName('activity').setDescription('Recorded daily activity totals'))
    .addIntegerOption(o => o.setName('days').setDescription('UTC days').setMinValue(1).setMaxValue(30))
    .addStringOption(o=>o.setName('format').setDescription('Report format').addChoices({name:'Text',value:'text'},{name:'Chart',value:'chart'})))
  .addSubcommand(s => s.setName('invites').setDescription('Recent invite attribution for a member')
    .addUserOption(o => o.setName('member').setDescription('Member').setRequired(true)));

function command(data, handler) {
  return { data, async execute(interaction, ctx) {
    try {
      if (!interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await C.reply(interaction, await handler(interaction, ctx));
    } catch (error) {
      if (!error.expose) throw error;
      await C.reply(interaction, error.message);
    }
  } };
}
const commands = [command(rolemenu, roles.configure), command(rank, roles.rank), command(servermanage, (interaction, ctx) => {
  switch (interaction.options.getSubcommandGroup(false)) {
    case 'autorole': return roles.autorole(interaction, ctx);
    case 'feed': return feeds.configure(interaction, ctx);
    case 'milestone': return activity.configure(interaction, ctx);
    default: return interaction.options.getSubcommand() === 'activity' ? activity.report(interaction, ctx) : invites.report(interaction, ctx);
  }
})];

async function ready(client, ctx, now = Date.now()) {
  if (!ctx.config.server?.id) return;
  const guild = await client.guilds.fetch(ctx.config.server.id);
  await invites.ready(guild, ctx, now);
  await activity.ready(guild, ctx, now);
}
async function memberAdd(member, ctx) {
  if (!C.scoped(member.guild, ctx)) return;
  roles.memberAdd(member, ctx);
  activity.memberAdd(member, ctx);
  const result = await invites.memberAdd(member, ctx);
  feeds.memberAdd(member, ctx, result);
}
function memberRemove(member, ctx) {
  if (!C.scoped(member.guild, ctx)) return;
  roles.memberRemove(member, ctx);
  activity.memberRemove(member, ctx);
  feeds.memberRemove(member, ctx);
}
const running = new WeakSet();
const lastActivity = new WeakMap();
async function tick(client, ctx, now = Date.now()) {
  if (!ctx.config.server?.id || running.has(ctx.db)) return;
  running.add(ctx.db);
  try {
    // Isolate each worker so an unavailable Discord endpoint does not starve other work.
    const results = await Promise.allSettled([roles.tick(client, ctx, now), feeds.tick(client, ctx, now),
      now - (lastActivity.get(ctx.db) || 0) >= 60000 ? (lastActivity.set(ctx.db, now), activity.tick(client, ctx, now)) : Promise.resolve()]);
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  } finally { running.delete(ctx.db); }
}

module.exports = { commands, init: C.init, ready, resume: ready, memberAdd, memberRemove, tick,
  component: roles.component, reaction: roles.reaction, reactionRemove: (r, u, ctx) => roles.reaction(r, u, ctx, true),
  message: activity.message, voiceStateUpdate: activity.voiceStateUpdate,
  memberUpdate: feeds.memberUpdate, auditLogEntryCreate: feeds.auditLogEntryCreate, serverEvent: feeds.serverEvent,
  inviteCreate: invites.inviteCreate, messageDelete: feeds.messageDelete, messageUpdate: feeds.messageUpdate };
module.exports.suspend = ctx => { invites.suspend(ctx); activity.suspend(ctx); };
