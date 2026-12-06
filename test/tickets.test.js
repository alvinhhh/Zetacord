'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const tickets = require('../src/tickets');

const ids = { guild: '200000000000000001', actor: '200000000000000002', user: '200000000000000003', bot: '200000000000000004',
  panel: '200000000000000005', logs: '200000000000000006', support: '200000000000000007', category: '200000000000000008', ticket: '200000000000000009' };
function fixture() {
  const events = [];
  const guild = { id: ids.guild, name: 'Test server', ownerId: '200000000000000099' };
  const all = new PermissionsBitField(P.Administrator);
  const actor = { id: ids.actor, displayName: 'Test Person', user: { id: ids.actor, tag: 'TestPerson', username: 'TestPerson' }, permissions: new PermissionsBitField(P.MoveMembers),
    async send(payload) { events.push(['dm', payload]); } };
  actor.user.send = actor.send;
  const subject = { id: ids.user, user: { id: ids.user, tag: 'Subject' } };
  const bot = { id: ids.bot, user: { id: ids.bot, bot: true }, permissions: all };
  const members = new Collection([[actor.id, actor], [subject.id, subject], [bot.id, bot]]);
  const support = { id: ids.support };
  guild.roles = { fetch: async id => id === support.id ? support : null };
  guild.members = { me: bot, fetch: async id => members.get(id) };
  const receipt = { async edit(payload) { events.push(['log-edit', payload]); } };
  const makeChannel = (id, type = ChannelType.GuildText) => ({ id, guildId: guild.id, guild, name: 'ticket-test', type,
    permissionsFor: () => all,
    permissionOverwrites: { cache: new Collection(), async edit(...args) { events.push(['overwrite', ...args]); } },
    async send(payload) { events.push([id === ids.logs ? 'log-send' : 'send', payload]); return receipt; },
    async delete(reason) { events.push(['delete', reason]); }, async setName(name) { events.push(['rename', name]); this.name = name; } });
  const ticket = makeChannel(ids.ticket); ticket.parentId = ids.category; ticket.topic = ids.actor;
  const category = makeChannel(ids.category, ChannelType.GuildCategory);
  const panel = makeChannel(ids.panel);
  const logs = makeChannel(ids.logs);
  const channels = new Collection([[category.id, category], [panel.id, panel], [logs.id, logs]]);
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
  return { events, guild, actor, subject, bot, support, ticket, category, panel, logs, channels, messages, addMessage, options, interaction, context };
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
    const f = fixture(); f.actor.permissions = new PermissionsBitField(); f.options.type = kind;
    await run(f, 'open');
    const payload = f.events.find(event => event[0] === 'create')[1];
    assert.equal(payload.topic, f.actor.id);
    assert.equal(payload.parent, f.category.id);
    assert.deepEqual(payload.permissionOverwrites[0], { id: f.guild.id, deny: [P.ViewChannel] });
    for (const id of [f.actor.id, f.support.id, f.bot.id]) assert.ok(payload.permissionOverwrites.find(entry => entry.id === id).allow.includes(P.ViewChannel));
    const control = f.events.find(event => event[0] === 'send')[1].components[0].toJSON().components[0];
    assert.equal(control.custom_id, `zeta:ticket:close:${f.ticket.id}`);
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
  const f = fixture(); const second = { ...f.interaction };
  const results = await Promise.allSettled([tickets.commands[0].execute(f.interaction, f.context), tickets.commands[0].execute(second, f.context)]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 1);
});

test('ticket creation refuses wrong guild, missing category, and @everyone support', async () => {
  for (const modify of [f => { f.context.config.server.id = 'another'; }, f => { f.channels.delete(f.category.id); },
    f => { f.support.id = f.guild.id; f.context.config.role.support = f.guild.id; }]) {
    const f = fixture(); modify(f);
    await assert.rejects(run(f, 'open'), /configured server|category|support role/);
    assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
  }
});

test('ticket creation requires bot channel and overwrite permissions', async () => {
  const f = fixture(); f.category.permissionsFor = () => new PermissionsBitField(P.ManageChannels);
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

test('staff lock remains administrator-only and preserves unrelated overwrites', async () => {
  const f = fixture(); f.options.reason = 'Private review';
  await assert.rejects(run(f, 'stafflock'), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  await run(f, 'stafflock');
  assert.deepEqual(f.events.find(event => event[0] === 'overwrite').slice(1, 3), [f.support.id, { ViewChannel: false, SendMessages: false }]);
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
  assert.equal(f.events.filter(event => event[0] === 'history').length, 3);
  const upload = f.events.find(event => event[0] === 'log-send')[1];
  const body = upload.files[0].attachment.toString();
  assert.match(body, /Messages: 205/);
  assert.match(body, /Attachment: proof.png https:\/\/cdn.discordapp.com\/proof.png/);
  assert.ok(body.indexOf('Message 1\n') < body.indexOf('Message 205\n'));
  assert.ok(f.events.findIndex(event => event[0] === 'log-send') < f.events.findIndex(event => event[0] === 'delete'));
  assert.equal(f.events.find(event => event[0] === 'log-edit')[1].embeds[0].toJSON().title, 'Ticket Closed');
  assert.deepEqual(upload.allowedMentions, { parse: [] });
});

test('failed transcript upload retains every ticket message and channel', async () => {
  const f = fixture(); f.options.reason = 'Resolved'; f.addMessage(1);
  f.logs.send = async () => { throw new Error('Upload failed'); };
  await assert.rejects(run(f, 'close'), /Upload failed/);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
  assert.equal(f.messages.size, 1);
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
  f.interaction.customId = modal.custom_id;
  f.interaction.fields = { getTextInputValue: () => 'Resolved' };
  f.actor.permissions = new PermissionsBitField();
  await assert.rejects(tickets.component(f.interaction, f.context), /permission/);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 0);
});

test('close modal submissions save transcripts even when operators cannot post to configured logs', async () => {
  const f = fixture(); f.addMessage(1);
  f.logs.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField(P.ViewChannel);
  f.interaction.customId = `zeta:ticket:close-submit:${f.ticket.id}`;
  f.interaction.fields = { getTextInputValue: () => 'Resolved' };
  assert.equal(await tickets.component(f.interaction, f.context), true);
  assert.equal(f.events.filter(event => event[0] === 'delete').length, 1);
});

test('persistent open buttons are bound to the configured bot panel', async () => {
  const f = fixture(); f.interaction.customId = 'zeta:ticket:open:general'; f.interaction.message = { author: f.bot.user };
  await assert.rejects(tickets.component(f.interaction, f.context), /configured tickets channel/);
  f.interaction.channelId = f.panel.id; f.interaction.message.author = f.subject.user;
  await assert.rejects(tickets.component(f.interaction, f.context), /configured tickets channel/);
  f.interaction.message.author = f.bot.user;
  assert.equal(await tickets.component(f.interaction, f.context), true);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 1);
  f.interaction.customId = 'other:button';
  assert.equal(await tickets.component(f.interaction, f.context), false);
});

test('legacy ticket reactions create tickets and ignore messages from other users', async () => {
  const f = fixture(); const reaction = { message: { guild: f.guild, channel: f.panel, author: f.subject.user },
    emoji: { name: '🕵' }, users: { remove: async id => f.events.push(['reaction-remove', id]) } };
  assert.equal(await tickets.reaction(reaction, f.actor.user, f.context), false);
  reaction.message.author = f.bot.user;
  assert.equal(await tickets.reaction(reaction, f.actor.user, f.context), true);
  assert.equal(f.events.find(event => event[0] === 'create')[1].name, 'report-test-person');
  assert.equal(f.events.filter(event => event[0] === 'dm').length, 1);
});

test('ticket panel posting is administrator-only and targets the configured channel', async () => {
  const f = fixture();
  await assert.rejects(tickets.commands[1].execute(f.interaction, f.context), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator);
  await tickets.commands[1].execute(f.interaction, f.context);
  const panel = f.events.find(event => event[0] === 'send')[1];
  assert.equal(panel.components[0].toJSON().components.length, 4);
});
