'use strict';
const { reserved } = require('./prefix');

const { SlashCommandBuilder, ChannelType, MessageFlags,
  AutoModerationRuleTriggerType: Trigger, AutoModerationRuleEventType: Event,
  AutoModerationActionType: Action } = require('discord.js');
const { store } = require('./store');
const { privateLists } = require('./lists');
const { clean, number, when } = require('../engagement/display');
const calendar = require('./calendar');
const { privateFeed } = require('../escalation');
const { P, fail, home, admin, bot, target, name, template, csv, ids, respond } = require('./safety');

const commands = [];
const str = (d, key, description, required = true, max = 2000) => d.addStringOption(o => o.setName(key).setDescription(description).setRequired(required).setMaxLength(max));
const integer = (d, key, description, min, max, required = true) => d.addIntegerOption(o => o.setName(key).setDescription(description).setRequired(required).setMinValue(min).setMaxValue(max));
const dest = (d, required = true) => d.addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(required).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement));
const choice = (d, key, description, values, required = true) => d.addStringOption(o => o.setName(key).setDescription(description).setRequired(required).addChoices(...values.map(v => ({ name: v, value: v }))));
const sub = (d, key, description, build) => d.addSubcommand(s => { s.setName(key).setDescription(description); build?.(s); return s; });
const named = d => str(d, 'name', 'Rule name', true, 32);
const s = (i, key) => i.options.getString(key);
const n = (i, key) => i.options.getInteger(key);
const ch = i => i.options.getChannel('channel', true);
const reason = i => `Automation configured by ${i.user.id}`;

function command(key, description, permission, build, execute) {
  const data = new SlashCommandBuilder().setName(key).setDescription(description).setDMPermission(false);
  if (permission) data.setDefaultMemberPermissions(permission);
  build(data);
  commands.push({ data, async execute(i, context) {
    if (!home(i.guild, context)) fail('Use this command in the configured server.');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (permission) await admin(i, context, permission);
    await execute(i, context);
  } });
}

const ruleLists = {
  autodelete: ['Auto-delete rules', 'autodelete'],
  autopurge: ['Scheduled cleanups', 'autopurge'],
  timedpost: ['Repeating posts', 'timedpost'],
  announcement: ['Join and leave announcements', 'announcement'],
  custom: ['Prefix commands', 'customcommand'],
  responder: ['Automatic responses', 'autoresponder'],
};
function ruleLine(row, context) {
  const data = row.data, prefix = context.config.client?.prefix;
  const details = [row.kind === 'custom' && prefix ? `**${clean(prefix + row.name)}**` : `\`${row.name}\``];
  if (data.channel) details.push(`<#${data.channel}>`);
  if (data.filter) details.push(data.filter);
  if (data.minimumAge) details.push(`at least ${number(data.minimumAge / 60000)} min old`);
  if (data.calendar) details.push(calendar.label(data.calendar));
  if (row.interval_ms) details.push(`every ${number(row.interval_ms / 60000)} min`);
  if (row.next_ms) details.push(`next ${when(row.next_ms)}`);
  if (data.trigger) details.push(`${data.match} “${clean(data.trigger, 64)}”`);
  if (data.roles?.length) details.push(`${data.roles.length} allowed role${data.roles.length === 1 ? '' : 's'}`);
  if (data.cooldown) details.push(`${number(data.cooldown / 1000)}s cooldown`);
  if (row.kind === 'custom' && !prefix) details.push('prefix off');
  return details.join(' · ') + (row.last_error ? `\nLast error · ${clean(row.last_error)}` : '');
}
const lists = privateLists('auto', {
  ...Object.fromEntries(Object.entries(ruleLists).map(([kind, [title, command]]) => [kind, async (i, context) => {
    const rows = store(context.db).list(i.guildId, kind).map(row => ruleLine(row, context));
    const start = kind === 'timedpost' ? 'Use `/timedpost set` for intervals or `/timedpost calendar` for a local time.' :
      `Start with \`/${command} set\`.`;
    return { title, rows, empty: `No ${title.toLowerCase()} yet. ${start}`,
      hint: kind === 'custom' && !context.config.client?.prefix ? 'Enable a prefix with `/appearance settings`.' : '' };
  }])),
  async automod(i, context) {
    if (!(await bot(i.guild)).permissions.has(P.ManageGuild)) fail('The bot needs Manage Server for native AutoMod.');
    const rules = await i.guild.autoModerationRules.fetch({ cache: false });
    return { title: 'Discord AutoMod', empty: 'No Discord AutoMod rules yet. Start with `/automod keyword`, `/automod preset` or `/automod mentions`.',
      rows: [...rules.values()].map(r => `**${clean(r.name)}** · ${r.enabled ? 'enabled' : 'disabled'} · \`${r.id}\``),
      hint: 'Use the rule ID with `/automod enable` or `/automod exemptions`.' };
  },
  async tag(i, context) {
    const member = await i.guild.members.fetch({ user: i.user.id, force: true });
    const rows = store(context.db).list(i.guildId, 'tag').filter(r => (!r.data.channel || r.data.channel === i.channelId) &&
      (!r.data.roles.length || r.data.roles.some(id => member.roles.cache.has(id))));
    return { title: 'Available tags', empty: 'No tags available in this channel. Staff can add one with `/tag set`.',
      rows: rows.map(r => `\`${r.name}\` · ${number(r.data.cooldown / 1000)}s cooldown`),
      hint: 'Post a tag with `/tag use`.' };
  },
}, async (i, context, kind) => {
  // The tag loader filters the caller's roles and channel on every page.
  if (kind !== 'tag') await admin(i, context);
});
function manage(kind, key, description, build, save) {
  command(key, description, P.ManageGuild, d => {
    sub(d, 'set', 'Create or replace a rule', build);
    sub(d, 'remove', 'Remove a rule', named);
    sub(d, 'list', 'List rules and last failures');
  }, async (i, context) => {
    const db = store(context.db), action = i.options.getSubcommand();
    if (action === 'list') return lists.show(i, context, kind);
    const key = name(s(i, 'name'));
    if (action === 'remove') {
      await admin(i, context);
      return respond(i, db.remove(i.guildId, kind, key) ? `Removed \`${key}\`.` : `Rule not found. Check \`/${ruleLists[kind][1]} list\`.`);
    }
    await save(i, context, key, db);
    await respond(i, `Saved ${ruleLine(db.get(i.guildId, kind, key), context)}${kind === 'custom' && !context.config.client?.prefix ? '. Enable a prefix with \`/appearance settings\`.' : ''}`);
  });
}

function exemptionFields(d) {
  str(d, 'exempt-roles', 'Exempt role IDs, comma separated (up to 20)', false, 450);
  str(d, 'exempt-channels', 'Exempt channel IDs, comma separated (up to 50)', false, 1100);
}
async function exemptions(i) {
  const exemptRoles = ids(s(i, 'exempt-roles'), 20, 'exempt-roles'), exemptChannels = ids(s(i, 'exempt-channels'), 50, 'exempt-channels');
  for (const id of exemptRoles) if (!await i.guild.roles.fetch(id)) fail(`Remove \`${id}\` from \`exempt-roles\`. That role no longer exists.`);
  for (const id of exemptChannels) {
    const channel = await i.guild.channels.fetch(id);
    if (!channel || channel.guildId !== i.guildId) fail(`Remove \`${id}\` from \`exempt-channels\`. That channel is outside this server or unavailable.`);
  }
  return { exemptRoles, exemptChannels };
}
command('automod', 'Manage native Discord AutoMod rules', P.ManageGuild, d => {
  for (const kind of ['keyword', 'preset', 'mentions']) sub(d, kind, `Create a ${kind} rule`, x => {
    str(x, 'name', 'Discord rule name', true, 100);
    if (kind === 'keyword') str(x, 'keywords', 'Comma-separated keywords; Discord * wildcards supported');
    if (kind === 'preset') choice(x, 'preset', 'Discord word preset', ['profanity', 'sexual-content', 'slurs', 'all']);
    if (kind === 'mentions') integer(x, 'limit', 'Maximum unique mentions per message', 1, 50);
    if (kind !== 'mentions') str(x, 'allow', 'Exempt words, comma separated', false);
    exemptionFields(x);
    str(x, 'feedback', 'Explanation sent to the member whose message was blocked', false, 150);
    x.addChannelOption(o => o.setName('alerts').setDescription('Send violations to this private staff text channel').addChannelTypes(ChannelType.GuildText));
  });
  sub(d, 'list', 'List native Discord rules');
  sub(d, 'enable', 'Enable or disable a Discord rule', x => {
    str(x, 'id', 'Discord rule ID', true, 20);
    x.addBooleanOption(o => o.setName('enabled').setDescription('Enabled').setRequired(true));
  });
  sub(d, 'remove', 'Delete a Discord rule', x => str(x, 'id', 'Discord rule ID', true, 20));
  sub(d, 'exemptions', 'Replace rule exemptions', x => { str(x, 'id', 'Discord rule ID', true, 20); exemptionFields(x); });
}, async (i, context) => {
  const manager = i.guild.autoModerationRules, action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'automod');
  if (!(await bot(i.guild)).permissions.has(P.ManageGuild)) fail('The bot needs Manage Server for native AutoMod.');
  if (['remove', 'enable', 'exemptions'].includes(action)) {
    const id = s(i, 'id');
    if (!/^\d{17,20}$/.test(id)) fail('Copy a 17–20 digit rule ID from `/automod list`.');
    const rule = await manager.fetch({ autoModerationRule: id, force: true });
    if (!rule || rule.guild.id !== i.guildId) fail('Rule not found in this server.');
    const edits = action === 'exemptions' ? await exemptions(i) : { enabled: i.options.getBoolean('enabled') };
    await admin(i, context);
    if (action === 'remove') await manager.delete(id, reason(i));
    else await manager.edit(id, { ...edits, reason: reason(i) });
    const status = action === 'remove' ? 'removed' : action === 'enable' ? (edits.enabled ? 'enabled' : 'disabled') :
      `updated · ${edits.exemptRoles.length} exempt roles · ${edits.exemptChannels.length} exempt channels`;
    return respond(i, `AutoMod · **${clean(rule.name)}** · ${status}.`);
  }
  const meta = action === 'keyword' ? { keywordFilter: csv(s(i, 'keywords'), 1000, 60, 'keywords'), allowList: csv(s(i, 'allow'), 100, 60, 'allow') }
    : action === 'preset' ? { presets: { profanity: [1], 'sexual-content': [2], slurs: [3], all: [1, 2, 3] }[s(i, 'preset')], allowList: csv(s(i, 'allow'), 1000, 60, 'allow') }
      : { mentionTotalLimit: n(i, 'limit'), mentionRaidProtectionEnabled: true };
  if (action === 'keyword' && !meta.keywordFilter.length) fail('Enter at least one keyword.');
  const except = await exemptions(i);
  const creator = await admin(i, context);
  const block = { type: Action.BlockMessage };
  const feedback = s(i, 'feedback');
  if (feedback) block.metadata = { customMessage: feedback };
  const actions = [block];
  const destination = i.options.getChannel('alerts');
  if (destination) {
    const feed = await privateFeed(i.guild, destination.id, await bot(i.guild), creator);
    actions.push({ type: Action.SendAlertMessage, metadata: { channel: feed.id } });
  }
  const rule = await manager.create({ name: s(i, 'name'), eventType: Event.MessageSend,
    triggerType: { keyword: Trigger.Keyword, preset: Trigger.KeywordPreset, mentions: Trigger.MentionSpam }[action],
    triggerMetadata: meta, actions, enabled: true, ...except, reason: reason(i) });
  return respond(i, `AutoMod enabled · **${clean(rule.name)}** · \`${rule.id}\`\nMatching messages are blocked.${destination ? ` Alerts go to <#${destination.id}>.` : ''}`);
});

command('slowmode', 'Set channel slowmode', P.ManageChannels, d => {
  integer(d, 'seconds', 'Seconds between messages; 0 disables slowmode', 0, 21600); dest(d);
}, async (i, context) => {
  const actor = await admin(i, context, P.ManageChannels);
  const channel = await target(i.guild, ch(i).id, actor, [P.ManageChannels], [P.ViewChannel, P.ManageChannels]);
  await admin(i, context, P.ManageChannels);
  await channel.setRateLimitPerUser(n(i, 'seconds'), reason(i));
  const seconds = n(i, 'seconds');
  await respond(i, `<#${channel.id}> · Slowmode ${seconds ? `set to ${number(seconds)} second${seconds === 1 ? '' : 's'}` : 'disabled'}.`);
});

const filters = ['links', 'invites', 'attachments', 'no-attachments', 'contains', 'missing-text'];
function filterFields(d, purge = false) {
  choice(d, 'filter', 'Messages to delete', purge ? ['all', 'bots', ...filters] : filters);
}
function filterText(d) { str(d, 'text', 'Required for contains or missing-text filters', false, 200); }
function checkFilter(i) {
  const filter = s(i, 'filter'), text = s(i, 'text') ?? '';
  if (['contains', 'missing-text'].includes(filter) && !text.trim()) fail(`The \`${filter}\` filter requires text. Fill in the \`text\` option.`);
  return { filter, text };
}
manage('autodelete', 'autodelete', 'Delete matching new messages in a channel', d => {
  named(d); dest(d); filterFields(d); filterText(d);
  str(d, 'exempt-roles', 'Exempt role IDs, comma separated', false, 450);
}, async (i, context, key, db) => {
  const actor = await admin(i, context);
  const channel = await target(i.guild, ch(i).id, actor, [P.ManageMessages], [P.ViewChannel, P.ManageMessages]);
  const data = { channel: channel.id, ...checkFilter(i), exemptRoles: ids(s(i, 'exempt-roles'), 20, 'exempt-roles') };
  for (const id of data.exemptRoles) if (!await i.guild.roles.fetch(id)) fail('An exempt role no longer exists.');
  await admin(i, context);
  db.put(i.guildId, 'autodelete', key, i.user.id, data);
});
manage('autopurge', 'autopurge', 'Schedule bounded message cleanup', d => {
  named(d); dest(d); integer(d, 'interval-minutes', 'Minutes between cleanup runs', 5, 10080);
  integer(d, 'minimum-age-minutes', 'Only delete messages at least this old', 1, 20159);
  filterFields(d, true); filterText(d);
}, async (i, context, key, db) => {
  const actor = await admin(i, context);
  const channel = await target(i.guild, ch(i).id, actor, [P.ManageMessages], [P.ViewChannel, P.ManageMessages, P.ReadMessageHistory]);
  const data = { channel: channel.id, ...checkFilter(i), minimumAge: n(i, 'minimum-age-minutes') * 60000 };
  await admin(i, context);
  db.put(i.guildId, 'autopurge', key, i.user.id, data, n(i, 'interval-minutes') * 60000);
});
command('timedpost', 'Schedule repeating channel messages', P.ManageGuild, d => {
  sub(d, 'set', 'Create or replace an interval post', x => {
    named(x); dest(x); integer(x, 'interval-minutes', 'Minutes between posts', 5, 10080); str(x, 'text', 'Message template');
  });
  sub(d, 'calendar', 'Create or replace a calendar post', x => {
    named(x); dest(x); str(x, 'time', 'Daily time in 24-hour HH:MM format', true, 5);
    str(x, 'timezone', 'IANA timezone, for example America/Los_Angeles', true, 100); str(x, 'text', 'Message template');
    str(x, 'weekdays', 'Optional comma-separated days: mon,tue,wed,thu,fri,sat,sun', false, 40);
  });
  sub(d, 'remove', 'Remove a repeating post', named);
  sub(d, 'list', 'List repeating posts and last failures');
}, async (i, context) => {
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'timedpost');
  const key = name(s(i, 'name'));
  if (action === 'remove') {
    await admin(i, context);
    return respond(i, db.remove(i.guildId, 'timedpost', key) ? `Removed \`${key}\`.` : 'Post not found. Check `/timedpost list`.');
  }
  const actor = await admin(i, context);
  const channel = await target(i.guild, ch(i).id, actor, [P.SendMessages]);
  const data = { channel: channel.id, template: template(s(i, 'text')) };
  if (action === 'calendar') data.calendar = calendar.normalize({ time: s(i, 'time'), timezone: s(i, 'timezone'), weekdays: calendar.weekdays(s(i, 'weekdays')) });
  else if (action !== 'set') fail('Unknown timed-post action.');
  await admin(i, context);
  db.put(i.guildId, 'timedpost', key, i.user.id, data, action === 'set' ? n(i, 'interval-minutes') * 60000 : 0);
  await respond(i, `Scheduled ${ruleLine(db.get(i.guildId, 'timedpost', key), context)}`);
});

command('announcement', 'Configure join and leave messages', P.ManageGuild, d => {
  sub(d, 'set', 'Set an announcement', x => {
    choice(x, 'event', 'Member event', ['join', 'leave']); dest(x); str(x, 'text', 'Message template');
  });
  sub(d, 'remove', 'Remove an announcement', x => choice(x, 'event', 'Member event', ['join', 'leave']));
  sub(d, 'list', 'List announcements and last failures');
}, async (i, context) => {
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'announcement');
  const event = s(i, 'event');
  if (action === 'remove') { await admin(i, context); db.remove(i.guildId, 'announcement', event); return respond(i, 'Announcement removed.'); }
  const actor = await admin(i, context);
  const channel = await target(i.guild, ch(i).id, actor, [P.SendMessages]);
  const data = { channel: channel.id, template: template(s(i, 'text')) };
  await admin(i, context); db.put(i.guildId, 'announcement', event, i.user.id, data);
  await respond(i, `Saved the ${event} announcement for <#${channel.id}>.`);
});

command('joinpolicy', 'Configure account age policy for new members', P.ManageGuild, d => {
  sub(d, 'set', 'Set minimum Discord account age', x => {
    integer(x, 'minimum-age-hours', 'Minimum Discord account age in hours', 1, 8760);
    choice(x, 'action', 'Action on younger accounts', ['alert', 'kick']); dest(x);
  });
  sub(d, 'remove', 'Disable the join policy'); sub(d, 'show', 'Show the join policy');
}, async (i, context) => {
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'show') {
    const row = db.get(i.guildId, 'joinpolicy', 'age');
    return respond(i, row ? `Minimum account age · ${number(row.data.minimumAge / 3600000)}h · ${row.data.action} · <#${row.data.channel}>${row.last_error ? `\nLast error · ${clean(row.last_error)}` : ''}` : 'No join policy configured. Start with `/joinpolicy set`.');
  }
  if (action === 'remove') { await admin(i, context); db.remove(i.guildId, 'joinpolicy', 'age'); return respond(i, 'Join policy removed.'); }
  const actor = await admin(i, context);
  if (s(i, 'action') === 'kick') {
    await admin(i, context, P.KickMembers);
    if (!(await bot(i.guild)).permissions.has(P.KickMembers)) fail('The bot needs Kick Members.');
  }
  const channel = await target(i.guild, ch(i).id, actor, [P.SendMessages]);
  await admin(i, context);
  db.put(i.guildId, 'joinpolicy', 'age', i.user.id, { minimumAge: n(i, 'minimum-age-hours') * 3600000, action: s(i, 'action'), channel: channel.id });
  await respond(i, `Accounts under ${number(n(i, 'minimum-age-hours'))}h · ${s(i, 'action')} · log in <#${channel.id}>.`);
});

function responseFields(d, responder) {
  named(d);
  if (responder) { str(d, 'trigger', 'Literal text trigger', true, 200); choice(d, 'match', 'Case-insensitive match type', ['exact', 'contains', 'starts-with']); }
  str(d, 'text', 'Response template');
  dest(d, false);
  str(d, 'roles', 'Restrict callers to these role IDs, comma separated', false, 220);
  integer(d, 'cooldown-seconds', 'Shared rule cooldown in seconds (default 30)', 5, 3600, false);
}
for (const [kind, root, responder] of [['custom', 'customcommand', false], ['responder', 'autoresponder', true]]) {
  manage(kind, root, responder ? 'Manage literal message responses' : 'Manage prefix text commands', d => responseFields(d, responder),
    async (i, context, key, db) => {
      const actor = await admin(i, context);
      if (!responder && reserved(key, context.commands)) fail('That name is reserved for a built-in command. Choose a different name, such as `team-info`.');
      const selected = i.options.getChannel('channel');
      if (selected) await target(i.guild, selected.id, actor, [P.SendMessages]);
      const roles = ids(s(i, 'roles'), 10);
      for (const id of roles) if (!await i.guild.roles.fetch(id)) fail('A restricted role no longer exists.');
      const data = { channel: selected?.id ?? null, template: template(s(i, 'text')), roles,
        cooldown: (n(i, 'cooldown-seconds') ?? 30) * 1000 };
      if (responder) {
        if (!s(i, 'trigger')?.trim()) fail('Enter a nonempty trigger.');
        data.trigger = s(i, 'trigger'); data.match = s(i, 'match');
      }
      await admin(i, context); db.put(i.guildId, kind, key, i.user.id, data);
    });
}

command('tag', 'Use and manage saved responses', null, d => {
  sub(d, 'use', 'Post a saved response', x => { named(x); str(x, 'args', 'Template arguments', false, 500); });
  sub(d, 'set', 'Create or replace a response (Manage Server)', x => responseFields(x, false));
  sub(d, 'remove', 'Delete a saved response (Manage Server)', named);
  sub(d, 'list', 'List available tag names');
}, async (i, context) => {
  const { sendResponse } = require('./runtime');
  const db = store(context.db), action = i.options.getSubcommand();
  if (action === 'list') return lists.show(i, context, 'tag');
  const key = name(s(i, 'name'));
  if (action === 'use') {
    const row = db.get(i.guildId, 'tag', key);
    if (!row || !await sendResponse(row, { guild: i.guild, author: i.user, channelId: i.channelId }, context, s(i, 'args') ?? '')) {
      return respond(i, 'Tag unavailable here or on cooldown. Check `/tag list` for tags you can use in this channel.');
    }
    return respond(i, 'Tag posted.');
  }
  const actor = await admin(i, context);
  if (action === 'remove') { db.remove(i.guildId, 'tag', key); return respond(i, 'Tag removed.'); }
  const selected = i.options.getChannel('channel');
  if (selected) await target(i.guild, selected.id, actor, [P.SendMessages]);
  const roles = ids(s(i, 'roles'), 10);
  for (const id of roles) if (!await i.guild.roles.fetch(id)) fail('A restricted role no longer exists.');
  const data = { channel: selected?.id ?? null, template: template(s(i, 'text')), roles,
    cooldown: (n(i, 'cooldown-seconds') ?? 30) * 1000 };
  await admin(i, context); db.put(i.guildId, 'tag', key, i.user.id, data);
  await respond(i, `Saved \`${key}\`. Post it with \`/tag use name:${key}\`.`);
});

module.exports = { commands, component: lists.component };
