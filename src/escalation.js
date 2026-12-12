'use strict';

const { SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, AutoModerationActionType, MessageFlags, EmbedBuilder } = require('discord.js');
const { fail, inGuild, reply, embed, permissionName } = require('./administration/common');
const { body, duration: formatDuration, plain, when } = require('./administration/display');
const { ModerationError, requirePermission, assertTarget, auditReason } = require('./moderation/core');
const { exclusive } = require('./moderation/service');
const permission = { alert: P.ManageGuild, warn: P.ModerateMembers, timeout: P.ModerateMembers, kick: P.KickMembers, ban: P.BanMembers };
const snowflake = /^\d{17,20}$/;
const noMentions = { parse: [] };
const staff = permissions => [P.ManageGuild, P.ModerateMembers, P.KickMembers, P.BanMembers].some(bit => permissions?.has(bit));
const actions = { alert: 'Private alert', warn: 'Warning', timeout: 'Timeout', kick: 'Kick', ban: 'Ban', none: 'No action' };
const states = { reserved: 'Pending checks', observed: 'Observed', succeeded: 'Succeeded', skipped: 'Skipped',
  held: 'On hold', uncertain: 'Needs review', resolved: 'Reviewed' };
const alerts = count => `${count} alert${count === 1 ? '' : 's'}`;
function ruleSummary(row) {
  const effect = actions[row.action] + (row.duration ? ` for ${formatDuration(row.duration * 1000)}` : '');
  return `${alerts(row.threshold)} in ${formatDuration(row.window_ms)} → ${effect}`;
}
function decisionTitle(row) {
  return `#${row.id} · ${actions[row.action]} · ${states[row.state]}`;
}
function decisionRule(row) {
  return `Rule \`${row.native_rule_id}\` · ${alerts(row.count)}${row.threshold ? ` · Threshold ${row.threshold}` : ''}`;
}

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS escalation_settings (
    guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, feed_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS escalation_rules (
    guild_id TEXT NOT NULL, native_rule_id TEXT NOT NULL, threshold INTEGER NOT NULL,
    action TEXT NOT NULL, duration INTEGER NOT NULL, window_ms INTEGER NOT NULL,
    creator_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(guild_id,native_rule_id,threshold)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS escalation_events (
    guild_id TEXT NOT NULL, event_key TEXT NOT NULL, native_rule_id TEXT NOT NULL,
    user_id TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(guild_id,event_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS escalation_window ON escalation_events(guild_id,native_rule_id,user_id,received_at);
  CREATE TABLE IF NOT EXISTS escalation_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, event_key TEXT NOT NULL, user_id TEXT NOT NULL,
    native_rule_id TEXT NOT NULL, threshold INTEGER NOT NULL, revision INTEGER NOT NULL,
    creator_id TEXT NOT NULL, action TEXT NOT NULL, count INTEGER NOT NULL, created_at INTEGER NOT NULL,
    state TEXT NOT NULL, detail TEXT NOT NULL, audit_state TEXT NOT NULL DEFAULT 'pending',
    resolved_by TEXT, resolved_at INTEGER, resolution TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS escalation_decision_window ON escalation_decisions(guild_id,user_id,native_rule_id,threshold,revision,created_at);
  UPDATE escalation_decisions SET state='uncertain',detail='Interrupted operation; inspect Discord before resolving.' WHERE state='reserved';`);
}
function settings(db, guildId) { return db.prepare('SELECT * FROM escalation_settings WHERE guild_id=?').get(guildId); }
async function fresh(guild, userId) {
  const result = await guild.members.fetch({ user: userId, force: true });
  if (!result || result.guild?.id !== guild.id) throw new ModerationError('A required member is no longer in this server.');
  return result;
}
async function managers(i, c) {
  const guild = inGuild(i, c);
  await guild.roles.fetch();
  const actor = await fresh(guild, i.user.id);
  requirePermission(actor, P.ManageGuild, 'Manage Server permission is required.');
  return actor;
}
async function privateFeed(guild, id, bot, actor, callerLabel = 'The rule creator') {
  const roles = await guild.roles.fetch();
  const feed = await guild.channels.fetch(id, { force: true });
  if (!feed || feed.guildId !== guild.id || feed.type !== ChannelType.GuildText) throw new ModerationError('Select a private staff text channel.');
  requirePermission(bot, P.ManageGuild, 'The bot needs Manage Server to receive AutoMod execution events.');
  if (!feed.permissionsFor(bot)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) throw new ModerationError('The bot needs View Channel, Send Messages and Embed Links in the private staff feed.');
  if (actor && !feed.permissionsFor(actor)?.has(P.ViewChannel)) throw new ModerationError(`${callerLabel} ${callerLabel === 'You' ? 'need' : 'needs'} View Channel in the private staff feed.`);
  for (const role of roles.values()) {
    if (feed.permissionsFor(role)?.has(P.ViewChannel) && (role.id === guild.id || !staff(role.permissions))) {
      throw new ModerationError('The feed must be hidden from @everyone and roles without moderation permissions.');
    }
  }
  for (const overwrite of feed.permissionOverwrites.cache.values()) {
    if (overwrite.type === 1 && overwrite.id !== bot.id && overwrite.allow.has(P.ViewChannel)) {
      let member;
      try { member = await fresh(guild, overwrite.id); }
      catch (error) {
        if (Number(error?.code) === 10007) {
          throw new ModerationError(`Remove the channel override for departed member \`${overwrite.id}\` in <#${feed.id}> so the staff feed stays private.`);
        }
        throw error;
      }
      if (!staff(member.permissions)) throw new ModerationError('Remove nonstaff member access from the feed.');
    }
  }
  return feed;
}
async function nativeRule(guild, id, feedId) {
  const rule = await guild.autoModerationRules.fetch({ autoModerationRule: id, force: true });
  if (!rule || rule.guild?.id !== guild.id || !rule.enabled ||
      !rule.actions.some(action => action.type === AutoModerationActionType.SendAlertMessage && action.metadata?.channelId === feedId)) {
    throw new ModerationError('The enabled native AutoMod rule must send alerts to the configured private staff feed.');
  }
  return rule;
}
async function preflight(guild, policy, userId, feedId, now) {
  await guild.roles.fetch();
  const actor = await fresh(guild, policy.creator_id);
  const target = await fresh(guild, userId);
  const bot = await guild.members.fetchMe({ force: true });
  requirePermission(actor, P.ManageGuild, 'The rule creator no longer has Manage Server.');
  const needed = permissionName(permission[policy.action]);
  requirePermission(actor, permission[policy.action], `The rule creator needs ${needed}. Review the threshold with /escalation rules.`);
  requirePermission(bot, permission[policy.action], `The bot needs ${needed} for this action. Check Server Settings → Roles.`);
  assertTarget(guild, actor, bot, target);
  const feed = await privateFeed(guild, feedId, bot, actor);
  await nativeRule(guild, policy.native_rule_id, feedId);
  if (policy.action === 'timeout' && (!target.moderatable || target.permissions.has(P.Administrator) || target.communicationDisabledUntilTimestamp > now)) throw new ModerationError('An existing timeout or Discord member protection prevents this timeout.');
  if (policy.action === 'kick' && !target.kickable) throw new ModerationError('Discord does not allow the bot to kick this member.');
  if (policy.action === 'ban' && !target.bannable) throw new ModerationError('Discord does not allow the bot to ban this member.');
  return { actor, target, feed };
}
function auditPayload(row, policy) {
  const card = new EmbedBuilder().setTitle(`AutoMod decision ${decisionTitle(row)}`)
    .setColor(({ uncertain: 0xed4245, skipped: 0xfee75c, held: 0xfee75c, succeeded: 0x57f287, resolved: 0x57f287 })[row.state] || 0x5865f2)
    .setDescription([decisionRule(row), policy && ruleSummary(policy), when(row.created_at)].filter(Boolean).join('\n'))
    .addFields({ name: 'Member', value: `<@${row.user_id}>`, inline: true },
      ...(row.threshold ? [{ name: 'Rule creator', value: `<@${row.creator_id}>`, inline: true }] : []),
      { name: 'Details', value: body(row.detail, 1024, 'No details recorded.') });
  if (row.state === 'uncertain') card.addFields({ name: 'Staff review', value: `Verify the outcome in Discord, then use \`/escalation resolve decision:${row.id}\`.` });
  if (row.state === 'resolved') card.addFields({ name: 'Reviewed by', value: `<@${row.resolved_by}> · ${when(row.resolved_at)}` });
  return { embeds: [card], allowedMentions: noMentions };
}
function saveState(db, id, state, detail) {
  db.prepare('UPDATE escalation_decisions SET state=?,detail=? WHERE id=?').run(state, detail, id);
}
function reserve(db, guildId, eventKey, ruleId, userId, policies, now) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const inserted = db.prepare('INSERT OR IGNORE INTO escalation_events VALUES (?,?,?,?,?)').run(guildId, eventKey, ruleId, userId, now);
    if (!inserted.changes) { db.exec('COMMIT'); return null; }
    let selected; let maximum = 0;
    for (const policy of policies) {
      const count = db.prepare('SELECT COUNT(*) AS n FROM escalation_events WHERE guild_id=? AND native_rule_id=? AND user_id=? AND received_at>=?')
        .get(guildId, ruleId, userId, Math.max(now - policy.window_ms, policy.updated_at)).n;
      maximum = Math.max(maximum, count);
      const previous = db.prepare(`SELECT 1 FROM escalation_decisions WHERE guild_id=? AND user_id=? AND native_rule_id=?
        AND (threshold>? OR (threshold=? AND revision=?)) AND created_at>=? AND state NOT IN ('observed','held') LIMIT 1`)
        .get(guildId, userId, ruleId, policy.threshold, policy.threshold, policy.revision, now - policy.window_ms);
      if (count >= policy.threshold && !previous && (!selected || policy.threshold > selected.threshold)) selected = { ...policy, count };
    }
    const unresolved = db.prepare("SELECT 1 FROM escalation_decisions WHERE guild_id=? AND user_id=? AND state IN ('reserved','uncertain') LIMIT 1").get(guildId, userId);
    const state = unresolved ? 'held' : selected ? 'reserved' : 'observed';
    const detail = unresolved ? 'An earlier operation needs staff review.' : selected ? 'Action reserved before Discord execution.' : 'No new threshold reached.';
    const result = db.prepare(`INSERT INTO escalation_decisions(guild_id,event_key,user_id,native_rule_id,threshold,revision,creator_id,action,count,created_at,state,detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(guildId, eventKey, userId, ruleId, selected?.threshold || 0, selected?.revision || 0,
      selected?.creator_id || policies[0].creator_id, selected?.action || 'none', selected?.count || maximum, now, state, detail);
    db.exec('COMMIT');
    return { row: db.prepare('SELECT * FROM escalation_decisions WHERE id=?').get(result.lastInsertRowid), policy: selected };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function execution(event, c, now = Date.now()) {
  const guild = event.guild;
  if (!guild || guild.id !== c.config.server?.id || !c.db || !snowflake.test(event.ruleId || '') || !snowflake.test(event.userId || '')) return { ignored: true };
  const db = c.db; const config = settings(db, guild.id);
  if (!config?.enabled || event.action?.type !== AutoModerationActionType.SendAlertMessage ||
      event.action.metadata?.channelId !== config.feed_id || !snowflake.test(event.alertSystemMessageId || '')) return { ignored: true };
  const key = `${event.ruleId}:${snowflake.test(event.messageId || '') ? `message:${event.messageId}` : `alert:${event.alertSystemMessageId}`}`;
  return exclusive(`member:${guild.id}:${event.userId}`, async () => {
    const current = settings(db, guild.id);
    if (!current?.enabled || current.feed_id !== config.feed_id) return { ignored: true };
    const policies = db.prepare('SELECT * FROM escalation_rules WHERE guild_id=? AND native_rule_id=? AND enabled=1 ORDER BY threshold').all(guild.id, event.ruleId);
    if (!policies.length) return { ignored: true };
    const reservation = reserve(db, guild.id, key, event.ruleId, event.userId, policies, now);
    if (!reservation) return { duplicate: true };
    const { row, policy } = reservation;
    let feed; let attempted = false;
    try {
      if (row.state !== 'reserved') {
        feed = await privateFeed(guild, config.feed_id, await guild.members.fetchMe({ force: true }));
        await feed.send(auditPayload(row, policy));
        db.prepare("UPDATE escalation_decisions SET audit_state='delivered' WHERE id=?").run(row.id);
        return { decision: row.id, state: row.state };
      }
      let checked = await preflight(guild, policy, row.user_id, config.feed_id, now);
      feed = checked.feed;
      // The send can be delayed by Discord; authorize again afterwards, before mutation.
      await feed.send(auditPayload(row, policy));
      checked = await preflight(guild, policy, row.user_id, config.feed_id, Math.max(now, Date.now()));
      const { actor, target } = checked;
      const latest = settings(db, guild.id);
      const livePolicy = db.prepare('SELECT * FROM escalation_rules WHERE guild_id=? AND native_rule_id=? AND threshold=?').get(guild.id, policy.native_rule_id, policy.threshold);
      if (!latest?.enabled || latest.feed_id !== config.feed_id || !livePolicy?.enabled || livePolicy.revision !== policy.revision) throw new ModerationError('Escalation settings changed before execution.');
      // No asynchronous work separates the final configuration check from invocation.
      const audit = auditReason(actor.user, `Escalation ${row.id}: rule ${row.native_rule_id}, ${row.count} events in ${policy.window_ms / 1000}s`);
      attempted = true;
      if (policy.action === 'timeout') await target.timeout(policy.duration * 1000, audit);
      if (policy.action === 'kick') await target.kick(audit);
      if (policy.action === 'ban') await guild.bans.create(target.id, { reason: audit, deleteMessageSeconds: 0 });
      saveState(db, row.id, 'succeeded', policy.action === 'warn' ? 'Warning recorded locally; no member DM sent.' : policy.action === 'alert' ? 'Private staff alert recorded.' : 'Discord accepted the operation.');
    } catch (error) {
      if (row.state === 'reserved') saveState(db, row.id, attempted ? 'uncertain' : 'skipped', attempted ? 'Discord outcome is uncertain. Inspect the member and audit log before resolving.' : error instanceof ModerationError ? error.message : 'Preflight or private audit failed; no action was attempted.');
      else db.prepare("UPDATE escalation_decisions SET audit_state='unavailable' WHERE id=?").run(row.id);
    }
    const outcome = db.prepare('SELECT * FROM escalation_decisions WHERE id=?').get(row.id);
    try {
      feed = await privateFeed(guild, config.feed_id, await guild.members.fetchMe({ force: true }));
      await feed.send(auditPayload(outcome, policy));
      db.prepare("UPDATE escalation_decisions SET audit_state='delivered' WHERE id=?").run(row.id);
    } catch { db.prepare("UPDATE escalation_decisions SET audit_state='unavailable' WHERE id=?").run(row.id); }
    return { decision: row.id, state: outcome.state };
  });
}

const data = new SlashCommandBuilder().setName('escalation').setDescription('Configure repeated AutoMod violation actions').setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand(sub => sub.setName('enable').setDescription('Enable escalation with a private staff feed')
    .addChannelOption(option => option.setName('feed').setDescription('Private staff text channel').setRequired(true).addChannelTypes(ChannelType.GuildText)))
  .addSubcommand(sub => sub.setName('disable').setDescription('Stop automatic escalation'))
  .addSubcommand(sub => sub.setName('rule').setDescription('Save a threshold for a selected native AutoMod rule')
    .addStringOption(option => option.setName('native-rule').setDescription('Native AutoMod rule ID').setRequired(true))
    .addIntegerOption(option => option.setName('threshold').setDescription('Violations needed').setRequired(true).setMinValue(1).setMaxValue(100))
    .addStringOption(option => option.setName('action').setDescription('Escalation action').setRequired(true).addChoices(...Object.keys(permission).map(value => ({ name: value, value }))))
    .addIntegerOption(option => option.setName('window').setDescription('Rolling window in seconds (60–604800)').setRequired(true).setMinValue(60).setMaxValue(604800))
    .addIntegerOption(option => option.setName('duration').setDescription('Timeout seconds (10–3600), required for timeout').setMinValue(10).setMaxValue(3600)))
  .addSubcommand(sub => sub.setName('rules').setDescription('List active escalation thresholds'))
  .addSubcommand(sub => sub.setName('remove').setDescription('Remove an escalation threshold')
    .addStringOption(option => option.setName('native-rule').setDescription('Native AutoMod rule ID').setRequired(true))
    .addIntegerOption(option => option.setName('threshold').setDescription('Threshold to remove').setRequired(true).setMinValue(1).setMaxValue(100)))
  .addSubcommand(sub => sub.setName('adjudications').setDescription('List local escalation decisions')
    .addIntegerOption(option => option.setName('page').setDescription('Page').setMinValue(1).setMaxValue(100000)))
  .addSubcommand(sub => sub.setName('resolve').setDescription('Record a staff review of an uncertain action; never retry it')
    .addIntegerOption(option => option.setName('decision').setDescription('Uncertain decision ID').setRequired(true).setMinValue(1))
    .addStringOption(option => option.setName('outcome').setDescription('Verified Discord outcome').setRequired(true).addChoices({ name: 'Applied', value: 'applied' }, { name: 'Not applied', value: 'not-applied' }))
    .addStringOption(option => option.setName('note').setDescription('Verification note, without message content').setRequired(true).setMaxLength(300)));

async function execute(i, c) {
  const guild = inGuild(i, c); const db = c.db;
  if (!db) fail('Escalation requires the shared SQLite database.');
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const actor = await managers(i, c); const action = i.options.getSubcommand();
  const config = settings(db, guild.id);
  if (action === 'disable') {
    db.prepare('UPDATE escalation_settings SET enabled=0 WHERE guild_id=?').run(guild.id);
    return reply(i, 'Escalation disabled. Saved rules and decisions were retained.');
  }
  if (action === 'enable') {
    const id = i.options.getChannel('feed', true).id;
    await privateFeed(guild, id, await guild.members.fetchMe({ force: true }), actor, 'You');
    await managers(i, c);
    db.prepare('INSERT INTO escalation_settings VALUES (?,1,?) ON CONFLICT(guild_id) DO UPDATE SET enabled=1,feed_id=excluded.feed_id').run(guild.id, id);
    return reply(i, `Escalation enabled in <#${id}>. Check \`/escalation rules\` or add a threshold with \`/escalation rule\`.`);
  }
  if (action === 'rules') {
    const rows = db.prepare('SELECT * FROM escalation_rules WHERE guild_id=? AND enabled=1 ORDER BY native_rule_id,threshold LIMIT 25').all(guild.id);
    const listing = embed(c).setTitle('Escalation rules').setDescription([
      `**${config?.enabled ? 'Enabled' : 'Disabled'}** · ${rows.length} of 20 thresholds${config ? ` · <#${config.feed_id}>` : ''}`,
      !config?.enabled && 'Use `/escalation enable` to select a private staff feed and start monitoring.',
      !rows.length && config?.enabled && 'No thresholds configured. Add one with `/escalation rule`.',
    ].filter(Boolean).join('\n'));
    if (rows.length) listing.addFields(rows.map(row => ({
      name: `Rule ${row.native_rule_id} · Revision ${row.revision}`,
      value: `${ruleSummary(row)}\nSaved by <@${row.creator_id}> · ${when(row.updated_at)}`,
    })));
    return i.editReply({ embeds: [listing], allowedMentions: noMentions });
  }
  if (action === 'adjudications') {
    const page = i.options.getInteger('page') ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) fail('Choose a page from 1 to 100000.');
    const count = db.prepare('SELECT COUNT(*) AS n FROM escalation_decisions WHERE guild_id=?').get(guild.id).n;
    const pages = Math.ceil(count / 10);
    const rows = db.prepare('SELECT * FROM escalation_decisions WHERE guild_id=? ORDER BY id DESC LIMIT 10 OFFSET ?').all(guild.id, (page - 1) * 10);
    if (!rows.length) return reply(i, count ? `No decisions on page ${page}. The last page is ${pages}.` : 'No escalation decisions have been recorded.');
    const totals = new Map();
    for (const row of rows) totals.set(row.state, (totals.get(row.state) || 0) + 1);
    const listing = embed(c).setTitle('Escalation decisions').addFields(rows.map(row => ({
      name: decisionTitle(row),
      value: [`<@${row.user_id}> · ${when(row.created_at)}`, decisionRule(row),
        `Staff feed · ${row.audit_state}`,
        ['skipped', 'held'].includes(row.state) && body(row.detail, 200),
        row.state === 'uncertain' && `Check Discord before using \`/escalation resolve decision:${row.id}\`.`,
        row.state === 'resolved' && `${row.resolution?.startsWith('not-applied:') ? 'Not applied' : 'Applied'} · Reviewed by <@${row.resolved_by}> · ${when(row.resolved_at)}`,
      ].filter(Boolean).join('\n'),
    }))).setFooter({ text: `Page ${page} of ${pages} · ${count} total${page < pages && page < 100000 ? ` · Next /escalation adjudications page:${page + 1}` : ''}` });
    const content = `This page · ${[...totals].map(([state, n]) => `${n} ${(states[state] || state).toLowerCase()}`).join(' · ')}`;
    return i.editReply({ content, embeds: [listing], allowedMentions: noMentions });
  }
  if (!config) fail('Configure a private staff feed with /escalation enable first.');
  if (action === 'resolve') {
    const row = db.prepare("SELECT * FROM escalation_decisions WHERE id=? AND guild_id=? AND state='uncertain'").get(i.options.getInteger('decision', true), guild.id);
    if (!row) fail('Select an uncertain decision in this server.');
    const neededPerm = permission[row.action] || P.ManageGuild;
    requirePermission(actor, neededPerm, `You need ${permissionName(neededPerm)} to review this decision.`);
    const outcome = i.options.getString('outcome', true); const note = plain(i.options.getString('note', true));
    if (!['applied', 'not-applied'].includes(outcome) || !note || note.length > 300) fail('Select an outcome and provide a verification note.');
    const feed = await privateFeed(guild, config.feed_id, await guild.members.fetchMe({ force: true }), actor, 'You');
    const liveActor = await managers(i, c);
    requirePermission(liveActor, neededPerm, `You need ${permissionName(neededPerm)} to review this decision.`);
    const resolved = db.prepare("UPDATE escalation_decisions SET state='resolved',resolved_by=?,resolved_at=?,resolution=? WHERE id=? AND state='uncertain' RETURNING *")
      .get(liveActor.id, Date.now(), `${outcome}: ${note}`, row.id);
    if (!resolved) fail('Another moderator already reviewed this decision. Check `/escalation adjudications`.');
    const result = outcome === 'applied' ? 'Applied' : 'Not applied';
    let delivered = true;
    try { await feed.send(auditPayload({ ...resolved, detail: `${result} · ${note}` })); }
    catch { delivered = false; }
    db.prepare('UPDATE escalation_decisions SET audit_state=? WHERE id=?').run(delivered ? 'delivered' : 'unavailable', row.id);
    return reply(i, `Decision #${row.id} · ${actions[row.action]} for <@${row.user_id}> · ${result}. No action was retried.${delivered ? '' : ' Review saved, but the staff feed could not be updated.'}`);
  }
  const id = i.options.getString('native-rule', true); const threshold = i.options.getInteger('threshold', true);
  if (!snowflake.test(id) || !Number.isInteger(threshold) || threshold < 1 || threshold > 100) fail('Enter a native rule ID and a threshold from 1 to 100.');
  if (action === 'remove') {
    const changed = db.prepare('UPDATE escalation_rules SET enabled=0,revision=revision+1 WHERE guild_id=? AND native_rule_id=? AND threshold=? AND enabled=1').run(guild.id, id, threshold);
    return reply(i, `Rule \`${id}\` · ${alerts(threshold)}. ${changed.changes ? 'Threshold removed. History was retained.' : 'That threshold was not configured.'}`);
  }
  if (action !== 'rule') fail('Unknown escalation action.');
  const kind = i.options.getString('action', true); const window = i.options.getInteger('window', true); const duration = i.options.getInteger('duration') ?? 0;
  if (!Object.hasOwn(permission, kind) || !Number.isInteger(window) || window < 60 || window > 604800 ||
      (kind === 'timeout' ? !Number.isInteger(duration) || duration < 10 || duration > 3600 : duration !== 0)) fail('Choose a valid action and a window of 60–604800 seconds. Only timeouts take a duration, from 10 to 3600 seconds.');
  requirePermission(actor, permission[kind], `You need the action permission ${permissionName(permission[kind])} to create this threshold.`);
  const bot = await guild.members.fetchMe({ force: true });
  requirePermission(bot, permission[kind], `The bot needs ${permissionName(permission[kind])} before this threshold can be configured.`);
  await privateFeed(guild, config.feed_id, bot, actor, 'You'); await nativeRule(guild, id, config.feed_id);
  const liveRuleActor = await managers(i, c);
  requirePermission(liveRuleActor, permission[kind], `You need the action permission ${permissionName(permission[kind])} to create this threshold.`);
  const existing = db.prepare('SELECT enabled FROM escalation_rules WHERE guild_id=? AND native_rule_id=? AND threshold=?').get(guild.id, id, threshold);
  if (!existing?.enabled && db.prepare('SELECT COUNT(*) AS n FROM escalation_rules WHERE guild_id=? AND enabled=1').get(guild.id).n >= 20) fail('A server can configure at most 20 active thresholds.');
  db.prepare(`INSERT INTO escalation_rules(guild_id,native_rule_id,threshold,action,duration,window_ms,creator_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(guild_id,native_rule_id,threshold) DO UPDATE SET action=excluded.action,duration=excluded.duration,window_ms=excluded.window_ms,
    creator_id=excluded.creator_id,updated_at=excluded.updated_at,enabled=1,revision=escalation_rules.revision+1`)
    .run(guild.id, id, threshold, kind, duration, window * 1000, liveRuleActor.id, Date.now());
  return reply(i, [`Rule \`${id}\` saved · ${ruleSummary({ threshold, action: kind, duration, window_ms: window * 1000 })}.`,
    config.enabled ? `Only new alerts in <#${config.feed_id}> count toward this revision.` : 'Monitoring is disabled. Use `/escalation enable` to start it.',
    kind === 'warn' && 'Warnings are recorded locally. No DM is sent.',
  ].filter(Boolean).join('\n'));
}
module.exports = { init, privateFeed, commands: [{ data, execute }], execution, autoModerationActionExecution: execution };
