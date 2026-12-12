'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const tickets = require('../src/tickets');
const { assertStaffAudience } = require('../src/administration/common');

const ids = { guild: '200000000000000001', actor: '200000000000000002', user: '200000000000000003', bot: '200000000000000004',
  panel: '200000000000000005', logs: '200000000000000006', support: '200000000000000007', category: '200000000000000008', ticket: '200000000000000009' };
function fixture({ existingTicket = true } = {}) {
  const events = [];
  const guild = { id: ids.guild, name: 'Test server', ownerId: '200000000000000099' };
  const all = new PermissionsBitField(P.Administrator);
  const actor = { id: ids.actor, displayName: 'Test Person', user: { id: ids.actor, tag: 'TestPerson', username: 'TestPerson' }, permissions: new PermissionsBitField(P.MoveMembers),
    async send(payload) { events.push(['dm', payload]); } };
  actor.user.send = actor.send;
  const subject = { id: ids.user, user: { id: ids.user, tag: 'Subject' } };
  const bot = { id: ids.bot, user: { id: ids.bot, bot: true }, permissions: all };
  const members = new Collection([[actor.id, actor], [subject.id, subject], [bot.id, bot]]);
  const support = { id: ids.support, permissions: new PermissionsBitField() };
  const everyone = { id: guild.id, permissions: new PermissionsBitField(P.ViewChannel) };
  const roles = new Collection([[everyone.id, everyone], [support.id, support]]);
  guild.roles = { everyone, fetch: async id => id ? roles.get(id) : roles };
  guild.members = { me: bot, fetch: async value => members.get(typeof value === 'string' ? value : value.user) };
  const receipt = { async edit(payload) { events.push(['log-edit', payload]); } };
  const makeChannel = (id, type = ChannelType.GuildText) => ({ id, guildId: guild.id, guild, name: 'ticket-test', type,
    permissionsFor: who => who.id === guild.id ? new PermissionsBitField() : all,
    permissionOverwrites: { cache: new Collection(), async edit(...args) { events.push(['overwrite', ...args]); } },
    async send(payload) { events.push([id === ids.logs ? 'log-send' : 'send', payload]); return receipt; },
    async delete(reason) { events.push(['delete', reason]); channels.delete(id); }, async setName(name) { events.push(['rename', name]); this.name = name; } });
  const ticket = makeChannel(ids.ticket); ticket.parentId = ids.category; ticket.topic = ids.actor;
  ticket.permissionOverwrites.cache.set(actor.id, { id: actor.id, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
  const category = makeChannel(ids.category, ChannelType.GuildCategory);
  const panel = makeChannel(ids.panel);
  const logs = makeChannel(ids.logs);
  const channels = new Collection([[category.id, category], [panel.id, panel], [logs.id, logs]]);
  if (existingTicket) channels.set(ticket.id, ticket);
  const messages = new Collection();
  function addMessage(number, content = `Message ${number}`) {
    const id = String(300000000000000000n + BigInt(number));
    messages.set(id, { id, content, createdTimestamp: number * 1000, author: { id: ids.actor, tag: 'TestPerson' }, attachments: new Collection(), embeds: [] });
  }
  ticket.messages = { async fetch(options) {
    events.push(['history', options]);
    return new Collection([...messages.values()].filter(message => !options.before || BigInt(message.id) < BigInt(options.before))
      .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, options.limit).map(message => [message.id, message]));
  } };
  guild.channels = { fetch: async id => id ? channels.get(id) : channels,
    async create(payload) { events.push(['create', payload]); ticket.name = payload.name; ticket.topic = payload.topic; ticket.parentId = payload.parent; channels.set(ticket.id, ticket); return ticket; } };
  const options = { subcommand: 'open', type: 'general' };
  const interaction = { guild, guildId: guild.id, member: actor, user: actor.user, channel: ticket, channelId: ticket.id,
    options: { getSubcommand: () => options.subcommand, getString: key => options[key] ?? null, getUser: key => options[key] ?? null },
    async deferReply(payload) { this.deferred = true; events.push(['defer', payload]); },
    async reply(payload) { this.replied = true; events.push(['reply', payload]); },
    async editReply(payload) { events.push(['reply', payload]); },
    async showModal(modal) { events.push(['modal', modal.toJSON()]); } };
  const context = { client: { user: bot.user }, commands: new Map(), config: { client: { color: '#123456', owner: '200000000000000098' }, server: { id: guild.id },
    category: { tickets: category.id }, role: { support: support.id }, channel: { tickets: panel.id, ticketlogs: logs.id } } };
  return { events, guild, actor, subject, bot, support, everyone, roles, members, receipt, ticket, category, panel, logs, channels, messages, addMessage, options, interaction, context };
}
async function run(f, action) { f.options.subcommand = action; return tickets.commands[0].execute(f.interaction, f.context); }

test('ticket slash schemas expose all original controls and four ticket types', () => {
  const data = tickets.commands[0].data.toJSON();
  assert.deepEqual(data.options.map(value => value.name), ['open', 'add', 'remove', 'rename', 'stafflock', 'close']);
  assert.deepEqual(data.options[0].options[0].choices.map(choice => choice.value), ['general', 'purchase', 'appeal', 'report']);
  assert.equal(tickets.commands[1].data.toJSON().name, 'ticketembed');
});

test('all four ticket types create private channels with owner, support and bot access atomically', async () => {
  for (const kind of ['general', 'purchase', 'appeal', 'report']) {
    const f = fixture({ existingTicket: false }); f.actor.permissions = new PermissionsBitField(); f.options.type = kind;
    await run(f, 'open');
    const payload = f.events.find(event => event[0] === 'create')[1];
    assert.equal(payload.topic, f.actor.id);
    assert.equal(payload.parent, f.category.id);
    assert.deepEqual(payload.permissionOverwrites[0], { id: f.guild.id, deny: [P.ViewChannel] });
    for (const id of [f.actor.id, f.support.id, f.bot.id]) assert.ok(payload.permissionOverwrites.find(entry => entry.id === id).allow.includes(P.ViewChannel));
    const control = f.events.find(event => event[0] === 'send')[1].components[0].toJSON().components[0];
    assert.equal(control.custom_id, `zeta:ticket:close:${f.ticket.id}`);
    assert.match(control.label, /Close ticket.*Staff/);
    const intro = f.events.find(event => event[0] === 'send')[1];
    assert.deepEqual(intro.allowedMentions, { parse: [], users: [ids.actor], roles: [ids.support] });
    const card = intro.embeds[0].toJSON();
    assert.match(card.description, /Minecraft username.*\n\n.*Staff.*transcript.*deletes this channel/);
    if (kind === 'purchase') assert.match(card.description, /transaction ID.*card numbers/);
    assert.ok(card.footer.text.includes(ids.ticket));
    assert.ok(f.events.at(-1)[1].content.includes(ids.ticket));
  }
});

test('existing tickets are found using legacy numeric topics even when multiple exist', async () => {
  const f = fixture(); f.channels.set(f.ticket.id, f.ticket);
  f.channels.set('extra', { parentId: f.category.id, topic: f.actor.id });
  await run(f, 'open');
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
  assert.match(f.events.at(-1)[1].content, /already have an open ticket/);
});

test('simultaneous open requests create at most one ticket', async () => {
  const f = fixture({ existingTicket: false }); const second = { ...f.interaction };
  const results = await Promise.allSettled([tickets.commands[0].execute(f.interaction, f.context), tickets.commands[0].execute(second, f.context)]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 1);
});

test('ticket creation refuses wrong guild, missing category, and @everyone support', async () => {
  for (const modify of [f => { f.context.config.server.id = 'another'; }, f => { f.channels.delete(f.category.id); },
    f => { f.support.id = f.guild.id; f.context.config.role.support = f.guild.id; }]) {
    const f = fixture({ existingTicket: false }); modify(f);
    await assert.rejects(run(f, 'open'), /configured server|category|support role/);
    assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
  }
});

test('ticket creation requires bot channel and overwrite permissions', async () => {
  const f = fixture({ existingTicket: false }); f.category.permissionsFor = () => new PermissionsBitField(P.ManageChannels);
  await assert.rejects(run(f, 'open'), /Manage Channels and Manage Roles/);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
});

test('staff controls require Move Members and a valid accessible ticket', async () => {
  const f = fixture(); f.options.user = f.subject.user; f.options.reason = 'Invited'; f.actor.permissions = new PermissionsBitField();
  await assert.rejects(run(f, 'add'), /permission/);
  f.actor.permissions = new PermissionsBitField(P.MoveMembers); f.ticket.parentId = 'another-category';
  await assert.rejects(run(f, 'add'), /ticket channel/);
  f.ticket.parentId = f.category.id; f.ticket.topic = 'Staff discussion';
  await assert.rejects(run(f, 'add'), /ticket channel/);
  f.ticket.topic = f.actor.id;
  f.ticket.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField();
  await assert.rejects(run(f, 'add'), /cannot manage/);
  assert.equal(f.events.length, 0);
});

test('add and remove edit only the selected member overwrite', async () => {
  const f = fixture(); Object.assign(f.options, { user: f.subject.user, reason: 'Issue participant' });
  await run(f, 'add'); await run(f, 'remove');
  const edits = f.events.filter(event => event[0] === 'overwrite');
  assert.equal(edits.length, 2);
  assert.equal(edits[0][1], f.subject.id);
  assert.deepEqual(edits[0][2], { ViewChannel: true, SendMessages: true, ReadMessageHistory: true });
  assert.deepEqual(edits[1][2], { ViewChannel: false, SendMessages: false, ReadMessageHistory: false });
});

test('ticket controls cannot remove the bot access', async () => {
  const f = fixture(); Object.assign(f.options, { user: f.bot.user, reason: 'Test' });
  await assert.rejects(run(f, 'remove'), /must retain access/);
  assert.equal(f.events.filter(event => event[0] === 'overwrite').length, 0);
});

test('ticket controls cannot remove the owner and missing members produce a recoverable error', async () => {
  const f = fixture(); Object.assign(f.options, { user: f.actor.user, reason: 'Test' });
  await assert.rejects(run(f, 'remove'), /owner must retain access/);
  f.options.user = f.subject.user;
  f.guild.members.fetch = async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); };
  await assert.rejects(run(f, 'add'), error => error.code === 'USER_INPUT' && /not in this server/.test(error.message));
  assert.equal(f.events.filter(event => event[0] === 'overwrite').length, 0);
});

test('legacy ticket controls require private owner access and reject configured infrastructure channels', async () => {
  for (const change of [f => f.ticket.permissionOverwrites.cache.clear(),
    f => { f.ticket.permissionsFor = () => new PermissionsBitField(P.Administrator); },
    f => { f.context.config.channel.ticketlogs = f.ticket.id; },
    f => { f.context.config.channel.tickets = f.ticket.id; },
    f => { f.context.config.channel.stafflogs = f.ticket.id; }]) {
    const f = fixture(); f.options.name = 'renamed-ticket'; change(f);
    await assert.rejects(run(f, 'rename'), /ticket channel/);
    assert.equal(f.events.filter(event => event[0] === 'rename').length, 0);
  }
});

test('staff lock remains administrator-only and preserves unrelated overwrites', async () => {
  const f = fixture(); f.options.reason = 'Private review';
  await assert.rejects(run(f, 'stafflock'), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  await run(f, 'stafflock');
  assert.deepEqual(f.events.find(event => event[0] === 'overwrite').slice(1, 3), [f.support.id, { ViewChannel: false, SendMessages: false }]);
});

test('staff lock revokes individual staff access and preserves the owner, bot and nonstaff guests', async () => {
  const f = fixture(); f.options.reason = 'Private review'; f.actor.permissions = new PermissionsBitField(P.Administrator);
  const staff = { id: '200000000000000010', permissions: new PermissionsBitField(), roles: { cache: new Collection([[f.support.id, f.support]]) } };
  f.members.set(staff.id, staff);
  for (const subject of [f.bot, f.subject, staff]) f.ticket.permissionOverwrites.cache.set(subject.id,
    { id: subject.id, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
  await run(f, 'stafflock');
  assert.deepEqual(f.events.filter(event => event[0] === 'overwrite').map(event => event[1]), [f.support.id, staff.id]);
});

test('rename retains the existing ticket owner topic', async () => {
  const f = fixture(); f.options.name = 'purchase-review'; await run(f, 'rename');
  assert.equal(f.ticket.topic, f.actor.id);
  assert.equal(f.ticket.name, 'purchase-review');
});

test('closure paginates history, logs the transcript chronologically, then deletes', async () => {
  const f = fixture(); f.options.reason = 'Resolved';
  for (let n = 1; n <= 205; n++) f.addMessage(n);
  const first = [...f.messages.values()][0];
  first.attachments.set('attachment', { name: 'proof.png', url: 'https://cdn.discordapp.com/proof.png' });
  await run(f, 'close');
  assert.equal(f.events.filter(event => event[0] === 'history' && event[1].limit === 100).length, 3);
  assert.equal(f.events.filter(event => event[0] === 'history' && event[1].limit === 1).length, 2);
  const upload = f.events.find(event => event[0] === 'log-send')[1];
  const body = upload.files[0].attachment.toString();
  assert.match(body, /Messages: 205/);
  assert.match(body, /Attachment: proof.png https:\/\/cdn.discordapp.com\/proof.png/);
  assert.ok(body.indexOf('Message 1\n') < body.indexOf('Message 205\n'));
  assert.ok(f.events.findIndex(event => event[0] === 'log-send') < f.events.findIndex(event => event[0] === 'delete'));
  assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title, 'Ticket Closed');
  const original = upload.embeds[0].toJSON();
  assert.equal(original.title, 'Ticket Closure Requested');
  assert.match(original.description, /205 messages.*<t:\d+:f> \(<t:\d+:R>\)/);
  assert.equal(original.fields[1].name, 'Requested by');
  assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().fields[1].name, 'Closed by');
  assert.match(f.events.at(-1)[1].content, /205 messages/);
  assert.ok(f.events.at(-1)[1].content.includes(ids.ticket));
  assert.ok(!f.events.at(-1)[1].content.includes(ids.logs));
  assert.deepEqual(upload.allowedMentions, { parse: [] });
});

test('failed transcript upload retains every ticket message and channel', async () => {
  const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
  f.logs.send = async () => { throw new Error('Upload failed'); };
  await assert.rejects(run(f, 'close'), /Upload failed/);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
  assert.equal(f.messages.size, 1);
});

test('public transcript channels and nonstaff role or member audiences fail closed before uploading', async () => {
  for (const mode of ['public', 'role', 'inherited-role', 'member', 'unknown-role']) {
    const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
    if (mode === 'public') f.logs.permissionsFor = () => new PermissionsBitField(P.Administrator);
    if (mode === 'role' || mode === 'inherited-role') {
      const role = { id: '200000000000000011', permissions: new PermissionsBitField(P.ViewChannel) };
      f.roles.set(role.id, role);
      if (mode === 'role') f.logs.permissionOverwrites.cache.set(role.id, { id: role.id, type: 0, allow: new PermissionsBitField(P.ViewChannel) });
    }
    if (mode === 'member') f.logs.permissionOverwrites.cache.set(f.subject.id,
      { id: f.subject.id, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
    if (mode === 'unknown-role') f.logs.permissionOverwrites.cache.set('200000000000000011',
      { id: '200000000000000011', type: 0, allow: new PermissionsBitField(P.ViewChannel) });
    await assert.rejects(run(f, 'close'), /restricted to staff/);
    assert.equal(f.events.filter(event => event[0] === 'delete' || event[0] === 'log-send').length, 0);
  }
});

test('transcripts allow configured support, moderators, the bot and the server owner only', async () => {
  const f = fixture(); f.options.reason = 'Resolved';
  f.subject.roles = { cache: new Collection([[f.support.id, f.support]]) };
  const owner = { id: f.guild.ownerId, permissions: new PermissionsBitField() }; f.members.set(owner.id, owner);
  const moderator = { id: '200000000000000010', permissions: new PermissionsBitField(P.MoveMembers) }; f.roles.set(moderator.id, moderator);
  const botRole = { id: '200000000000000011', permissions: new PermissionsBitField(), tags: { botId: f.bot.id } }; f.roles.set(botRole.id, botRole);
  for (const role of [f.support, moderator, botRole]) f.logs.permissionOverwrites.cache.set(role.id,
    { id: role.id, type: 0, allow: new PermissionsBitField(P.ViewChannel) });
  for (const subject of [f.actor, f.subject, f.bot, owner]) f.logs.permissionOverwrites.cache.set(subject.id,
    { id: subject.id, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
  const fetch = f.guild.members.fetch;
  f.guild.members.fetch = async options => { assert.equal(options.force, true); return fetch(options); };
  await run(f, 'close');
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 1);
});

test('staff audience checks support destination-specific permissions and hidden nonstaff roles', async () => {
  const f = fixture();
  const auditor = { id: '200000000000000010', permissions: new PermissionsBitField(P.ManageGuild) };
  const guestRole = { id: '200000000000000011', permissions: new PermissionsBitField(P.ViewChannel) };
  f.roles.set(auditor.id, auditor); f.roles.set(guestRole.id, guestRole);
  f.logs.permissionsFor = who => new PermissionsBitField(who.id === auditor.id || who.id === f.bot.id ? P.ViewChannel : 0n);
  f.logs.permissionOverwrites.cache.set(auditor.id, { id: auditor.id, type: 0, allow: new PermissionsBitField(P.ViewChannel) });
  await assert.rejects(assertStaffAudience(f.guild, f.logs, f.bot.id), /restricted to staff/);
  await assertStaffAudience(f.guild, f.logs, f.bot.id, [], [P.Administrator, P.ManageGuild]);
});

test('transcript destinations are freshly fetched after history export', async () => {
  const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
  const fetch = f.ticket.messages.fetch;
  f.ticket.messages.fetch = async options => {
    const page = await fetch(options);
    if (options.limit === 100) f.channels.set(f.logs.id, { ...f.logs, permissionsFor: () => new PermissionsBitField(P.Administrator) });
    return page;
  };
  const fetchChannel = f.guild.channels.fetch;
  f.guild.channels.fetch = async (id, options) => {
    if (id === f.logs.id) { assert.equal(options.force, true); assert.ok(f.events.some(event => event[0] === 'history')); }
    return fetchChannel(id);
  };
  await assert.rejects(run(f, 'close'), /restricted to staff/);
  assert.equal(f.events.filter(event => event[0] === 'delete' || event[0] === 'log-send').length, 0);
});

test('new messages during export or upload retain the ticket and its messages', async () => {
  for (const phase of ['export', 'upload', 'empty-upload']) {
    const f = fixture(); f.options.reason = 'Resolved'; if (phase !== 'empty-upload') f.addMessage(1);
    const fetch = f.ticket.messages.fetch;
    const send = f.logs.send;
    if (phase === 'export') f.ticket.messages.fetch = async options => {
      const page = await fetch(options); if (options.limit === 100) f.addMessage(2); return page;
    };
    else f.logs.send = async payload => { const receipt = await send(payload); f.addMessage(2); return receipt; };
    await assert.rejects(run(f, 'close'), /New messages arrived/);
    assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
    assert.equal(f.messages.size, phase === 'empty-upload' ? 1 : 2);
    if (phase !== 'export') assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title,
      'Ticket Retained · Transcript Requires Refresh');
  }
});

test('closure reauthorizes fresh staff membership, ticket access and owner before upload and deletion', async () => {
  for (const phase of ['export', 'upload']) {
    for (const change of ['permission', 'missing-member', 'access', 'owner', 'missing-channel']) {
      const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
      function revoke() {
        if (change === 'permission') f.members.set(f.actor.id, { ...f.actor, permissions: new PermissionsBitField() });
        if (change === 'missing-member') f.members.delete(f.actor.id);
        if (change === 'access') f.channels.set(f.ticket.id, { ...f.ticket, permissionsFor: who =>
          new PermissionsBitField(who.id === f.bot.id ? P.Administrator : 0n) });
        if (change === 'owner') {
          const overwrites = new Collection(f.ticket.permissionOverwrites.cache);
          overwrites.set(f.subject.id, { id: f.subject.id, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
          f.channels.set(f.ticket.id, { ...f.ticket, topic: f.subject.id, permissionOverwrites: { cache: overwrites } });
        }
        if (change === 'missing-channel') f.channels.delete(f.ticket.id);
      }
      const fetch = f.ticket.messages.fetch;
      const send = f.logs.send;
      if (phase === 'export') f.ticket.messages.fetch = async options => {
        const page = await fetch(options); if (options.limit === 100) revoke(); return page;
      };
      else f.logs.send = async payload => { const receipt = await send(payload); revoke(); return receipt; };
      await assert.rejects(run(f, 'close'), /permission|not in this server|cannot manage|owner changed|ticket channel/,
        `${phase}: ${change}`);
      assert.equal(f.events.filter(event => event[0] === 'delete').length, 0, `${phase}: ${change}`);
      assert.equal(f.events.filter(event => event[0] === 'log-send').length, phase === 'export' ? 0 : 1);
      assert.equal(f.actor.permissions.has(P.MoveMembers), true, 'the original interaction member remains a stale authorized object');
      if (phase === 'upload') assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title,
        'Ticket Closure Not Completed');
    }
  }
});

test('successful legacy closure forces fresh member and ticket lookups at both mutation boundaries', async () => {
  const f = fixture(); f.options.reason = 'Resolved';
  const fetchMember = f.guild.members.fetch; const fetchChannel = f.guild.channels.fetch;
  let memberChecks = 0; let channelChecks = 0;
  f.guild.members.fetch = async options => {
    if (options.user === f.actor.id) { assert.equal(options.force, true); memberChecks++; }
    return fetchMember(options);
  };
  f.guild.channels.fetch = async (id, options) => {
    if (id === f.ticket.id) { assert.equal(options.force, true); channelChecks++; }
    return fetchChannel(id);
  };
  await run(f, 'close');
  assert.equal(memberChecks, 2); assert.equal(channelChecks, 2);
  assert.equal(f.channels.has(f.ticket.id), false);
});

test('closure refreshes role permissions before deletion instead of trusting member role cache', async () => {
  const f = fixture(); f.options.reason = 'Resolved';
  let serverPermissions = P.MoveMembers; let cachedPermissions = P.MoveMembers;
  const currentMember = { ...f.actor };
  Object.defineProperty(currentMember, 'permissions', { get: () => new PermissionsBitField(cachedPermissions) });
  f.members.set(f.actor.id, currentMember);
  const fetchRoles = f.guild.roles.fetch;
  f.guild.roles.fetch = async () => { cachedPermissions = serverPermissions; return fetchRoles(); };
  const send = f.logs.send;
  f.logs.send = async payload => { const receipt = await send(payload); serverPermissions = 0n; return receipt; };
  await assert.rejects(run(f, 'close'), /permission/);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
  assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title, 'Ticket Closure Not Completed');
});

test('failed receipt status updates still report the completed deletion and saved transcript', async () => {
  const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
  f.receipt.edit = async () => { throw new Error('Status edit failed'); };
  await run(f, 'close');
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 1);
  assert.match(f.events.at(-1)[1].content, /Ticket closed\. Transcript saved\..*status could not be updated/);
  assert.equal(f.interaction.deferred, true);
});

test('failed history read and oversized transcripts never delete the ticket', async () => {
  for (const mode of ['read', 'size']) {
    const f = fixture(); f.options.reason = 'Resolved';
    if (mode === 'read') f.ticket.messages.fetch = async () => { throw new Error('Read failed'); };
    else f.addMessage(1, 'a'.repeat(7_000_001));
    await assert.rejects(run(f, 'close'), /Read failed|exceeds the upload limit/);
    assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
    assert.equal(f.events.filter(event => event[0] === 'log-send').length, 0);
  }
});

test('a delete failure is recorded as retained and the transcript remains uploaded', async () => {
  const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
  f.ticket.delete = async () => { throw new Error('Delete failed'); };
  await assert.rejects(run(f, 'close'), /Delete failed/);
  assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title, 'Ticket Retained · Deletion Failed');
  assert.equal(f.events.filter(event => event[0] === 'log-send').length, 1);
});

test('close buttons reauthorize both modal display and modal submission', async () => {
  const f = fixture(); f.interaction.customId = `zeta:ticket:close:${f.ticket.id}`; f.interaction.message = { author: f.bot.user };
  f.actor.permissions = new PermissionsBitField();
  await assert.rejects(tickets.component(f.interaction, f.context), /permission/);
  f.actor.permissions = new PermissionsBitField(P.MoveMembers);
  assert.equal(await tickets.component(f.interaction, f.context), true);
  const modal = f.events.find(event => event[0] === 'modal')[1];
  assert.equal(modal.custom_id, `zeta:ticket:close-submit:${f.ticket.id}`);
  assert.match(modal.title, /Save transcript and close ticket/);
  assert.match(modal.components[0].components[0].placeholder, /saves a transcript and deletes this channel/);
  f.interaction.customId = modal.custom_id;
  f.interaction.fields = { getTextInputValue: () => 'Resolved' };
  f.actor.permissions = new PermissionsBitField();
  await assert.rejects(tickets.component(f.interaction, f.context), /permission/);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
});

test('close modal submissions save transcripts even when operators cannot post to configured logs', async () => {
  const f = fixture(); f.addMessage(1);
  f.logs.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) :
    new PermissionsBitField(who.id === f.guild.id ? 0n : P.ViewChannel);
  f.interaction.customId = `zeta:ticket:close-submit:${f.ticket.id}`;
  f.interaction.fields = { getTextInputValue: () => 'Resolved' };
  assert.equal(await tickets.component(f.interaction, f.context), true);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 1);
});

test('persistent open buttons are bound to the configured bot panel', async () => {
  const f = fixture({ existingTicket: false }); f.interaction.customId = 'zeta:ticket:open:general'; f.interaction.message = { author: f.bot.user };
  await assert.rejects(tickets.component(f.interaction, f.context), /configured tickets channel/);
  f.interaction.channelId = f.panel.id; f.interaction.message.author = f.subject.user;
  await assert.rejects(tickets.component(f.interaction, f.context), /configured tickets channel/);
  f.interaction.message.author = f.bot.user;
  assert.equal(await tickets.component(f.interaction, f.context), true);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 1);
  f.interaction.customId = 'other:button';
  assert.equal(await tickets.component(f.interaction, f.context), false);
});

test('ticket type lookup rejects inherited object properties', async () => {
  const f = fixture(); f.options.type = 'toString';
  await assert.rejects(run(f, 'open'), /valid ticket type/);
  f.interaction.customId = 'zeta:ticket:open:__proto__'; f.interaction.channelId = f.panel.id; f.interaction.message = { author: f.bot.user };
  await assert.rejects(tickets.component(f.interaction, f.context), /configured tickets channel/);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
});

test('legacy ticket reactions create tickets and ignore messages from other users', async () => {
  const f = fixture({ existingTicket: false }); const reaction = { message: { guild: f.guild, channel: f.panel, author: f.subject.user },
    emoji: { name: '🕵' }, users: { remove: async id => f.events.push(['reaction-remove', id]) } };
  assert.equal(await tickets.reaction(reaction, f.actor.user, f.context), false);
  reaction.message.author = f.bot.user;
  assert.equal(await tickets.reaction(reaction, f.actor.user, f.context), true);
  assert.equal(f.events.find(event => event[0] === 'create')[1].name, 'report-test-person');
  assert.equal(f.events.filter(event => event[0] === 'dm').length, 1);
  reaction.emoji.name = null;
  assert.equal(await tickets.reaction(reaction, f.actor.user, f.context), false);
});

test('ticket panel posting is administrator-only and targets the configured channel', async () => {
  const f = fixture();
  await assert.rejects(tickets.commands[1].execute(f.interaction, f.context), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  await tickets.commands[1].execute(f.interaction, f.context);
  const panel = f.events.find(event => event[0] === 'send')[1];
  assert.equal(panel.components[0].toJSON().components.length, 4);
  assert.match(panel.embeds[0].toJSON().description, /private channel.*attachments/);
  assert.deepEqual(panel.allowedMentions, { parse: [] });
  assert.ok(f.events.at(-1)[1].content.includes(ids.panel));
});

test('ticket changes show actor, affected channel, access outcome and literal reasons', async () => {
  const f = fixture();
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { user: f.subject.user, name: '**renamed**', reason: '||private|| <@123>\n# heading' });
  for (const action of ['add', 'remove', 'stafflock', 'rename']) {
    if (action === 'rename') delete f.options.reason;
    await run(f, action);
    const payload = f.events.at(-2)[1], ack = f.events.at(-1)[1];
    assert.deepEqual(payload.allowedMentions, { parse: [] });
    assert.deepEqual(ack.allowedMentions, { parse: [] });
    const card = payload.embeds[0].toJSON();
    assert.equal(card.description, ack.content);
    assert.ok(card.description.includes(ids.ticket));
    assert.ok(card.fields[0].value.includes(ids.actor));
    if (action === 'rename') {
      assert.ok(card.description.includes('ticket-test'));
      assert.ok(card.description.includes('\\*\\*renamed'));
      assert.equal(card.fields.length, 1);
    } else {
      assert.doesNotMatch(card.fields[1].value, /\|\|private|<@123>|\n# /);
      assert.ok(card.description.includes(action === 'stafflock' ? ids.support : ids.user));
    }
    if (action === 'add') assert.match(ack.content, /earlier messages/);
    if (action === 'stafflock') assert.match(ack.content, /Administrators.*still allow access/);
  }
});

test('ticket staff actions reject blank reasons before mutating and distinguish notice failures', async () => {
  const f = fixture();
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { user: f.subject.user, reason: '   ' });
  for (const action of ['add', 'remove', 'stafflock', 'close']) await assert.rejects(run(f, action), /reason/);
  assert.equal(f.events.some(([event]) => ['overwrite', 'log-send', 'delete'].includes(event)), false);
  f.options.reason = 'Approved';
  f.ticket.send = async () => { throw new Error('private ticket detail'); };
  await run(f, 'add');
  assert.equal(f.events.filter(([event]) => event === 'overwrite').length, 1);
  assert.match(f.events.at(-1)[1].content, /change succeeded.*ticket notice/);
  assert.doesNotMatch(f.events.at(-1)[1].content, /private ticket detail/);
});

test('closure keeps reasons in staff logs and returns safe actionable errors for unavailable infrastructure', async () => {
  const f = fixture(); f.options.reason = '**reason** @everyone <t:123:f>'; f.addMessage(1, 'private content');
  await run(f, 'close');
  const record = f.events.find(([event]) => event === 'log-send')[1].embeds[0].toJSON();
  assert.doesNotMatch(record.fields.find(field => field.name === 'Reason').value, /\*\*reason|@everyone|<t:123:f>/);
  assert.match(record.description, /1 message ·/);
  assert.doesNotMatch(f.events.at(-1)[1].content, /reason|private content|@everyone/);
  for (const mode of ['read', 'upload', 'delete', 'config']) {
    const fixtureCase = fixture(); fixtureCase.options.reason = 'Resolved';
    const reject = async () => { throw new Error('private backend detail'); };
    if (mode === 'read') fixtureCase.ticket.messages.fetch = reject;
    if (mode === 'upload') fixtureCase.logs.send = reject;
    if (mode === 'delete') fixtureCase.ticket.delete = reject;
    if (mode === 'config') delete fixtureCase.context.config.channel.ticketlogs;
    await assert.rejects(run(fixtureCase, 'close'), error => {
      assert.equal(error.expose, true);
      assert.doesNotMatch(error.message, /private backend detail/);
      assert.match(error.message, { read: /Read Message History/, upload: /Attach Files/, delete: /transcript was saved/, config: /channel\.ticketlogs/ }[mode]);
      return true;
    });
    assert.ok(fixtureCase.channels.has(ids.ticket));
  }
});

test('a failed staff lock update reports partial access changes without confirming success', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator); f.options.reason = 'Review';
  f.ticket.permissionOverwrites.cache.set(ids.user, { id: ids.user, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
  f.guild.members.fetch = async () => { throw new Error('private backend detail'); };
  await assert.rejects(run(f, 'stafflock'), /Partial staff lock.*Review channel permissions/);
  assert.deepEqual(f.events.filter(([event]) => event === 'overwrite').map(([, id]) => id), [ids.support]);
  assert.equal(f.events.filter(([event]) => event === 'send').length, 0);
});
