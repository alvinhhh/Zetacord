'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType } = require('discord.js');
const panels = require('../src/ticket-panels');
const tickets = require('../src/tickets');

const ids = { guild: '200000000000000001', actor: '200000000000000002', bot: '200000000000000004',
  source: '200000000000000005', logs: '200000000000000006', support: '200000000000000007', category: '200000000000000008',
  legacyCategory: '200000000000000011', legacySupport: '200000000000000012', other: '200000000000000013' };
function fixture(t) {
  const db = new DatabaseSync(':memory:'); panels.init(db); panels.init(db); t.after(() => db.close());
  const events = []; let serial = 300000000000000000n;
  const all = new PermissionsBitField(P.Administrator);
  const actor = { id: ids.actor, displayName: 'Test Member', user: { id: ids.actor, username: 'member', tag: 'member' }, permissions: all };
  const bot = { id: ids.bot, user: { id: ids.bot, bot: true }, permissions: all };
  const other = { id: ids.other, user: { id: ids.other }, permissions: all };
  const members = new Collection([[actor.id, actor], [bot.id, bot], [other.id, other]]);
  const everyone = { id: ids.guild, permissions: new PermissionsBitField(P.ViewChannel) };
  const roles = new Collection([[ids.guild, everyone], [ids.support, { id: ids.support, permissions: new PermissionsBitField() }],
    [ids.legacySupport, { id: ids.legacySupport, permissions: new PermissionsBitField() }]]);
  const guild = { id: ids.guild, roles: { everyone, async fetch(id) { events.push(['roles-fetch', id]); return id ? roles.get(id) : roles; } },
    members: { me: bot, async fetch(value) { events.push(['member-fetch', value]); return members.get(typeof value === 'string' ? value : value.user); } } };
  const channels = new Collection();
  function makeChannel(id, type = ChannelType.GuildText) {
    const messages = new Collection();
    const target = { id, type, guild, guildId: guild.id, name: 'ticket-member',
      permissionsFor: who => who.id === guild.id ? new PermissionsBitField() : all,
      permissionOverwrites: { cache: new Collection(), async edit(...args) { events.push(['overwrite', ...args]); } },
      async send(payload) {
        events.push(['send', id, payload]); const messageId = String(++serial);
        const post = { id: messageId, author: bot.user, createdTimestamp: Date.now(), content: payload.content || '', embeds: payload.embeds || [], attachments: new Collection(),
          async edit(value) { events.push(['post-edit', messageId, value]); } };
        messages.set(messageId, post); return post;
      },
      messages: { async fetch(value) {
        if (typeof value === 'string') { if (!messages.has(value)) throw new Error('Missing message'); return messages.get(value); }
        return new Collection([...messages].filter(([messageId]) => !value.before || BigInt(messageId) < BigInt(value.before)).reverse().slice(0, value.limit));
      } },
      async delete() { events.push(['delete', id]); channels.delete(id); },
      async setName(name) { events.push(['rename', id, name]); target.name = name; },
    };
    channels.set(id, target); return target;
  }
  const category = makeChannel(ids.category, ChannelType.GuildCategory);
  makeChannel(ids.legacyCategory, ChannelType.GuildCategory);
  const source = makeChannel(ids.source); makeChannel(ids.logs);
  guild.channels = { async fetch(id) { return id ? channels.get(id) : channels; }, async create(payload) {
    events.push(['create', payload]); const target = makeChannel(String(++serial)); Object.assign(target, { topic: payload.topic, parentId: payload.parent }); return target;
  } };
  const values = { subcommand: 'setup', id: 'support', title: 'Account support', category, support: roles.get(ids.support), channel: source, limit: 1 };
  function interaction(user = actor) {
    return { guild, guildId: guild.id, channelId: source.id, channel: source, user: user.user, member: user,
      options: { getSubcommand: () => values.subcommand, getString: key => values[key] ?? null, getInteger: key => values[key] ?? null,
        getChannel: key => values[key] ?? null, getRole: key => values[key] ?? null, getUser: key => values[key] ?? null },
      async deferReply(payload) { this.deferred = true; events.push(['defer', payload]); },
      async reply(payload) { this.replied = true; events.push(['reply', payload]); }, async editReply(payload) { events.push(['reply', payload]); },
      async showModal(modal) { events.push(['modal', modal.toJSON()]); },
    };
  }
  const c = { db, client: { user: bot.user }, config: { client: { color: '#123456' }, server: { id: guild.id },
    category: { tickets: ids.legacyCategory }, role: { support: ids.legacySupport }, channel: { tickets: source.id, ticketlogs: ids.logs } } };
  async function command(action) { values.subcommand = action; return panels.commands[0].execute(interaction(), c); }
  async function setup(questions = []) { questions.forEach((value, index) => { values[`question_${index + 1}`] = value; }); await command('setup'); }
  async function publish() {
    await command('publish');
    const row = db.prepare('SELECT * FROM ticket_panel_posts ORDER BY message_id DESC LIMIT 1').get();
    const i = interaction(); i.message = { id: row.message_id, author: bot.user };
    i.customId = `zeta:ticket-panel:open:${row.panel_id}:${row.revision}`; return i;
  }
  function submitted(modal, value = 'Private account details') {
    const i = interaction(); i.customId = modal.custom_id;
    i.fields = { getTextInputValue: () => value }; return i;
  }
  return { db, c, events, guild, channels, category, source, actor, bot, other, members, roles, values, interaction, command, setup, publish, submitted };
}

test('ticketpanel schema provides setup, publish, list, remove and five custom questions', () => {
  const schema = panels.commands[0].data.toJSON();
  assert.equal(schema.name, 'ticketpanel');
  assert.deepEqual(schema.options.map(row => row.name), ['setup', 'publish', 'list', 'remove']);
  assert.equal(schema.options[0].options.filter(row => row.name.startsWith('question_')).length, 5);
});

test('commands, direct opens and modal submissions acknowledge before any Discord lookup', async t => {
  const f = fixture(t);
  let start = f.events.length; await f.setup();
  assert.equal(f.events[start][0], 'defer');
  start = f.events.length; const button = await f.publish();
  assert.equal(f.events[start][0], 'defer');
  start = f.events.length; await panels.component(button, f.c);
  assert.equal(f.events[start][0], 'defer');

  const form = fixture(t); await form.setup(['Question']); const questionButton = await form.publish();
  start = form.events.length; await panels.component(questionButton, form.c);
  assert.deepEqual(form.events.slice(start).map(event => event[0]), ['modal']);
  const modal = form.events.at(-1)[1];
  start = form.events.length; await panels.component(form.submitted(modal), form.c);
  assert.equal(form.events[start][0], 'defer');
  assert.ok(form.events.slice(start).some(event => event[0] === 'member-fetch'));
});

test('multiple panels persist independently and listing stays within Discord embed limits', async t => {
  const f = fixture(t); await f.setup(['Account name', 'Request']);
  f.values.id = 'purchase'; f.values.title = 'Purchase support'; await f.command('setup');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panels').get().n, 2);
  await f.command('list');
  const payload = f.events.at(-1)[1]; const data = payload.embeds[0].toJSON();
  assert.deepEqual(data.fields.map(field => field.name), ['purchase', 'support']);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.ok(JSON.stringify(data).length < 6000);
});

test('setup and publication reauthorize actual current members and channel permissions', async t => {
  const f = fixture(t); f.actor.permissions = new PermissionsBitField();
  await assert.rejects(f.setup(), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator); await f.setup();
  f.source.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField(P.ViewChannel | P.SendMessages);
  await assert.rejects(f.command('publish'), /required permission/);
  f.source.permissionsFor = () => new PermissionsBitField(P.Administrator);
  f.category.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.ViewChannel) : new PermissionsBitField(P.Administrator);
  await assert.rejects(f.command('publish'), /bot needs/);
  f.category.permissionsFor = () => new PermissionsBitField(P.Administrator);
  f.roles.delete(ids.support); await assert.rejects(f.command('publish'), /support role/);
  assert.ok(f.events.some(event => event[0] === 'member-fetch' && event[1].force === true));
});

test('published buttons are bound to the exact bot message, channel, guild and current revision', async t => {
  const f = fixture(t); await f.setup(); const button = await f.publish();
  button.message.author = f.other.user; await assert.rejects(panels.component(button, f.c), /published ticket panel/);
  button.message.author = f.bot.user; button.message.id = 'not-the-published-message';
  await assert.rejects(panels.component(button, f.c), /published ticket panel/);
  const current = await f.publish(); f.c.config.server.id = ids.other;
  await assert.rejects(panels.component(current, f.c), /configured server/);
  f.c.config.server.id = ids.guild; await f.command('setup');
  await assert.rejects(panels.component(current, f.c), /unavailable/);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
});

test('five-question modal submission creates a routed private ticket without storing or publicly echoing answers', async t => {
  const f = fixture(t); await f.setup(['Account', 'Order', 'Issue', 'Evidence', 'Request']);
  const button = await f.publish(); await panels.component(button, f.c);
  const modal = f.events.find(event => event[0] === 'modal')[1];
  assert.equal(modal.components.length, 5);
  for (const row of modal.components) assert.equal(row.components[0].max_length, 1000);
  await panels.component(f.submitted(modal), f.c);
  const create = f.events.find(event => event[0] === 'create')[1];
  assert.equal(create.parent, ids.category); assert.equal(create.topic, ids.actor);
  assert.deepEqual(create.permissionOverwrites[0], { id: ids.guild, deny: [P.ViewChannel] });
  assert.ok(create.permissionOverwrites.some(row => row.id === ids.support && row.allow.includes(P.ViewChannel)));
  assert.ok(!create.permissionOverwrites.some(row => row.id === ids.legacySupport));
  const tracked = f.db.prepare('SELECT * FROM ticket_panel_channels').get();
  assert.equal(tracked.support_role_id, ids.support);
  const publicPosts = f.events.filter(event => event[0] === 'send' && event[1] === ids.source);
  assert.doesNotMatch(JSON.stringify(publicPosts), /Private account details/);
  assert.doesNotMatch(JSON.stringify(f.events.filter(event => event[0] === 'reply')), /Private account details/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_forms').get().n, 0);
  const privatePost = f.events.find(event => event[0] === 'send' && event[1] === tracked.channel_id)[2];
  assert.equal(privatePost.embeds[0].toJSON().fields.length, 5);
  assert.match(privatePost.embeds[0].toJSON().fields[0].value, /Private account details/);
  await assert.rejects(panels.component(f.submitted(modal), f.c), /expired/);
});

test('modal submission rejects another member, revoked source access, expiry and disabled panels', async t => {
  const f = fixture(t); await f.setup(['Question']); const button = await f.publish();
  await panels.component(button, f.c); const modal = f.events.find(event => event[0] === 'modal')[1];
  const impostor = f.submitted(modal); impostor.user = f.other.user; impostor.member = f.other;
  await assert.rejects(panels.component(impostor, f.c), /expired/);
  f.source.permissionsFor = who => who.id === f.actor.id ? new PermissionsBitField() : new PermissionsBitField(P.Administrator);
  await assert.rejects(panels.component(f.submitted(modal), f.c), /cannot use/);
  f.source.permissionsFor = () => new PermissionsBitField(P.Administrator);
  f.db.prepare('UPDATE ticket_panel_forms SET expires_at=0').run();
  await assert.rejects(panels.component(f.submitted(modal), f.c), /expired/);
  await panels.component(button, f.c); const latest = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  await f.command('remove');
  await assert.rejects(panels.component(f.submitted(latest), f.c), /expired/);
  await assert.rejects(panels.component(button, f.c), /unavailable/);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
});

test('panel opens enforce a member limit across panels, including simultaneous attempts', async t => {
  const f = fixture(t); await f.setup(); const first = await f.publish();
  const results = await Promise.allSettled([panels.component(first, f.c), panels.component({ ...first }, f.c)]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 1);
  f.values.id = 'other'; await f.command('setup'); const second = await f.publish();
  await assert.rejects(panels.component(second, f.c), /open ticket limit/);
  f.values.limit = 2; await f.command('setup'); const updated = await f.publish();
  assert.equal(await panels.component(updated, f.c), true);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 2);
});

test('legacy numeric-topic tickets count toward panel member limits', async t => {
  const f = fixture(t); await f.setup(); const button = await f.publish();
  f.channels.set('legacy', { id: 'legacy', type: ChannelType.GuildText, parentId: ids.legacyCategory, topic: ids.actor });
  await assert.rejects(panels.component(button, f.c), /open ticket limit/);
});

test('removing a panel retains routed staff controls, original support role and transcript closure', async t => {
  const f = fixture(t); await f.setup(['Question']); const button = await f.publish();
  await panels.component(button, f.c); const modal = f.events.find(event => event[0] === 'modal')[1];
  await panels.component(f.submitted(modal), f.c);
  const tracked = f.db.prepare('SELECT * FROM ticket_panel_channels').get(); const target = f.channels.get(tracked.channel_id);
  await f.command('remove');
  assert.equal(f.db.prepare('SELECT enabled FROM ticket_panels').get().enabled, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 1);
  const i = f.interaction(); i.channel = target; i.channelId = target.id;
  const logs = f.channels.get(ids.logs);
  logs.permissionOverwrites.cache.set(ids.support, { id: ids.support, type: 0, allow: new PermissionsBitField(P.ViewChannel) });
  f.values.subcommand = 'stafflock'; f.values.reason = 'Review';
  await tickets.commands[0].execute(i, f.c);
  assert.equal(f.events.find(event => event[0] === 'overwrite')[1], ids.support);
  f.values.subcommand = 'rename'; f.values.name = 'account-review'; await tickets.commands[0].execute(i, f.c);
  assert.equal(target.topic, ids.actor);
  f.values.subcommand = 'close'; f.values.reason = 'Resolved';
  await tickets.commands[0].execute(i, f.c);
  const log = f.events.find(event => event[0] === 'send' && event[1] === ids.logs);
  assert.match(log[2].files[0].attachment.toString(), /Private account details/);
  assert.ok(f.events.findIndex(event => event === log) < f.events.findIndex(event => event[0] === 'delete'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 0);
});

test('tracked tickets reject changed numeric owners even after moving to the legacy category', async t => {
  const f = fixture(t); await f.setup(); const button = await f.publish(); await panels.component(button, f.c);
  const tracked = f.db.prepare('SELECT * FROM ticket_panel_channels').get(); const target = f.channels.get(tracked.channel_id);
  target.parentId = ids.legacyCategory; target.topic = ids.other;
  target.permissionOverwrites.cache.set(ids.other, { id: ids.other, type: 1, allow: new PermissionsBitField(P.ViewChannel) });
  const i = f.interaction(); i.channel = target; i.channelId = target.id; f.values.reason = 'Resolved'; f.values.name = 'review';
  for (const action of ['rename', 'close']) {
    f.values.subcommand = action;
    await assert.rejects(tickets.commands[0].execute(i, f.c), /ticket channel/);
  }
  assert.equal(f.events.filter(event => event[0] === 'delete' || event[0] === 'rename').length, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 1);
});

test('receipt status failures after deletion still remove routing and confirm closure', async t => {
  const f = fixture(t); await f.setup(); const button = await f.publish(); await panels.component(button, f.c);
  const tracked = f.db.prepare('SELECT * FROM ticket_panel_channels').get(); const target = f.channels.get(tracked.channel_id);
  f.channels.get(ids.logs).send = async payload => {
    f.events.push(['send', ids.logs, payload]); return { async edit() { throw new Error('Edit failed'); } };
  };
  const i = f.interaction(); i.channel = target; i.channelId = target.id;
  f.values.subcommand = 'close'; f.values.reason = 'Resolved'; await tickets.commands[0].execute(i, f.c);
  assert.equal(f.channels.has(target.id), false);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 0);
  assert.match(f.events.at(-1)[1].content, /Ticket closed\. Transcript saved\..*status could not be updated/);
});

test('routing cleanup failures after deletion still update the receipt and truthfully confirm closure', async t => {
  for (const statusFailure of [false, true]) {
    const f = fixture(t); await f.setup(); const button = await f.publish(); await panels.component(button, f.c);
    const tracked = f.db.prepare('SELECT * FROM ticket_panel_channels').get(); const target = f.channels.get(tracked.channel_id);
    const prepare = f.db.prepare.bind(f.db);
    f.c.db = { prepare(sql) {
      if (sql.startsWith('DELETE FROM ticket_panel_channels')) throw new Error('Private SQLite cleanup detail');
      return prepare(sql);
    } };
    let receiptEdits = 0;
    f.channels.get(ids.logs).send = async payload => {
      f.events.push(['send', ids.logs, payload]); return { async edit(value) {
        receiptEdits++; f.events.push(['receipt-edit', value]); if (statusFailure) throw new Error('Edit failed');
      } };
    };
    const i = f.interaction(); i.channel = target; i.channelId = target.id;
    f.values.subcommand = 'close'; f.values.reason = 'Resolved'; await tickets.commands[0].execute(i, f.c);
    assert.equal(f.channels.has(target.id), false);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 1);
    assert.equal(receiptEdits, 1);
    assert.equal(f.events.find(event => event[0] === 'receipt-edit')[1].embeds[0].toJSON().title, 'Ticket Closed');
    const confirmation = f.events.at(-1)[1].content;
    assert.match(confirmation, /Ticket closed\. Transcript saved\. Ticket routing cleanup could not be completed\./);
    assert.equal(confirmation.includes('transcript status could not be updated'), statusFailure);
    assert.doesNotMatch(confirmation, /Private SQLite/);
    assert.equal(i.deferred, true);
  }
});

test('failed routed introductions remove the empty ticket and allow the member to retry', async t => {
  const f = fixture(t); await f.setup(['Question']); const button = await f.publish(); await panels.component(button, f.c);
  const modal = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  const create = f.guild.channels.create;
  f.guild.channels.create = async payload => {
    const target = await create(payload); target.send = async () => { throw new Error('Post failed'); }; return target;
  };
  await assert.rejects(panels.component(f.submitted(modal), f.c), /empty ticket was removed.*Try opening/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 0);
  const removed = f.events.find(event => event[0] === 'delete')[1]; assert.equal(f.channels.has(removed), false);
  f.guild.channels.create = create;
  await panels.component(button, f.c); const retry = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  await panels.component(f.submitted(retry, 'Retried account details'), f.c);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_channels').get().n, 1);
  const newTicket = f.db.prepare('SELECT channel_id FROM ticket_panel_channels').get().channel_id;
  const intro = f.events.find(event => event[0] === 'send' && event[1] === newTicket)[2];
  assert.match(intro.embeds[0].toJSON().fields[0].value, /Retried account details/);
});

test('failed introduction cleanup retains routing and reports that answers were not posted', async t => {
  const f = fixture(t); await f.setup(['Question']); const button = await f.publish(); await panels.component(button, f.c);
  const modal = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  const create = f.guild.channels.create;
  f.guild.channels.create = async payload => {
    const target = await create(payload);
    target.send = async () => { throw new Error('Post failed'); };
    target.delete = async () => { throw new Error('Delete failed'); }; return target;
  };
  await assert.rejects(panels.component(f.submitted(modal), f.c), /answers could not be posted.*retained; contact staff/);
  const retained = f.db.prepare('SELECT channel_id FROM ticket_panel_channels').get().channel_id;
  assert.equal(f.channels.has(retained), true);
  assert.doesNotMatch(f.events.filter(event => event[0] === 'reply').at(-1)?.[1]?.content || '', /Ticket created/);
});

test('removed or reconfigured routing is rechecked before submission and invalid answers never create channels', async t => {
  const f = fixture(t); await f.setup(['Question']); const button = await f.publish();
  await panels.component(button, f.c); let modal = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  await assert.rejects(panels.component(f.submitted(modal, ' '), f.c), /answer must/);
  await panels.component(button, f.c); modal = f.events.filter(event => event[0] === 'modal').at(-1)[1];
  f.roles.delete(ids.support);
  await assert.rejects(panels.component(f.submitted(modal), f.c), /support role/);
  assert.equal(f.events.filter(event => event[0] === 'create').length, 0);
});

function embedSize(card) {
  return (card.title?.length || 0) + (card.description?.length || 0) + (card.footer?.text.length || 0) +
    (card.fields || []).reduce((total, field) => total + field.name.length + field.value.length, 0);
}

test('panel management keeps the discord.js guild getter through fresh authorization', async t => {
  const f = fixture(t);
  for (const action of ['setup', 'publish']) {
    f.values.subcommand = action;
    const i = f.interaction();
    delete i.guild;
    Object.setPrototypeOf(i, { get guild() { return f.guild; } });
    await panels.commands[0].execute(i, f.c);
    assert.deepEqual(f.events.at(-1)[1].allowedMentions, { parse: [] });
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ticket_panel_posts').get().n, 1);
});

test('setup, revision changes and removal give actionable publication status', async t => {
  const f = fixture(t);
  await f.command('list');
  assert.match(f.events.at(-1)[1].content, /ticketpanel setup.*ticketpanel publish/);
  await f.setup(['Account']);
  const setup = f.events.at(-1)[1].content;
  assert.match(setup, /1 question.*Limit 1[\s\S]*ticketpanel publish id:support/);
  for (const id of [ids.category, ids.support]) assert.ok(setup.includes(id));
  await f.publish();
  const post = f.events.find(([event, id]) => event === 'send' && id === ids.source)[2];
  assert.deepEqual(post.allowedMentions, { parse: [] });
  assert.match(post.embeds[0].toJSON().description, /1 question within 5 minutes.*private ticket/);
  assert.match(post.embeds[0].toJSON().footer.text, /1 open ticket per member/);
  assert.equal(post.components[0].toJSON().components[0].label, 'Open ticket');
  await f.command('list');
  assert.match(f.events.at(-1)[1].embeds[0].toJSON().fields[0].value, /1 post/);
  f.values.title = 'New private panel name';
  await f.command('setup');
  assert.match(f.events.at(-1)[1].content, /Earlier buttons and open forms/);
  await f.command('list');
  assert.match(f.events.at(-1)[1].embeds[0].toJSON().fields[0].value, /Unpublished/);
  await f.command('remove');
  const disabled = f.events.find(([event]) => event === 'post-edit')[2];
  assert.deepEqual(disabled.components, []);
  assert.deepEqual(disabled.allowedMentions, { parse: [] });
  assert.match(disabled.embeds[0].toJSON().description, /panel is closed/);
  assert.doesNotMatch(JSON.stringify(disabled), /New private panel name/);
});

test('maximum panel lists and punctuation-heavy answers fit Discord without dropping the end of an answer', async t => {
  const f = fixture(t);
  f.values.title = '*'.repeat(80);
  f.values.description = '## Heading\n@everyone [mask](https://example.com)';
  for (let n = 1; n <= 25; n++) {
    f.values.id = `x${n}`.padEnd(24, '_');
    await f.setup(Array.from({ length: 5 }, (_, index) => `${index}${'*'.repeat(44)}`));
  }
  await f.command('list');
  const listing = f.events.at(-1)[1].embeds[0].toJSON();
  assert.equal(listing.fields.length, 25);
  assert.ok(embedSize(listing) <= 6000);
  const button = await f.publish();
  const publicPanel = f.events.find(([event, id]) => event === 'send' && id === ids.source)[2].embeds[0].toJSON();
  assert.doesNotMatch(publicPanel.description, /^## |@everyone|\[mask\]\(/);
  await panels.component(button, f.c);
  const modal = f.events.at(-1)[1];
  assert.ok(modal.title.length <= 45);
  assert.match(modal.components[0].components[0].placeholder, /1 of 5.*passwords/);
  assert.match(modal.components[4].components[0].placeholder, /5 of 5.*attach files/);
  const answer = '`'.repeat(990) + 'answer-end';
  await panels.component(f.submitted(modal, answer), f.c);
  const ticket = f.db.prepare('SELECT channel_id FROM ticket_panel_channels').get().channel_id;
  const intro = f.events.find(([event, id]) => event === 'send' && id === ticket)[2];
  const card = intro.embeds[0].toJSON();
  assert.ok(embedSize(card) <= 6000);
  assert.equal(card.fields.length, 5);
  assert.ok(card.fields.every(field => field.value.length <= 1024 && field.value.includes('answer-end') && field.value.match(/```/g).length === 2));
  assert.match(card.description, /Reply here.*\n\n.*Staff.*Close ticket/);
  assert.deepEqual(intro.allowedMentions, { parse: [], users: [ids.actor], roles: [ids.support] });
  assert.doesNotMatch(JSON.stringify(f.events.filter(([event, id]) => event === 'reply' || id === ids.source)), /answer-end/);
  await assert.rejects(panels.component(button, f.c).then(() => panels.component(f.submitted(f.events.at(-1)[1]), f.c)),
    error => error.expose && error.message.includes(ticket) && /ask staff to close/.test(error.message));
});

test('question-free panels explain direct opening, and the intro gives both parties a next step', async t => {
  const f = fixture(t); await f.setup(); const button = await f.publish();
  const post = f.events.find(([event, id]) => event === 'send' && id === ids.source)[2];
  assert.match(post.embeds[0].toJSON().description, /private ticket.*new channel/);
  await panels.component(button, f.c);
  const ticket = f.db.prepare('SELECT channel_id FROM ticket_panel_channels').get().channel_id;
  const card = f.events.find(([event, id]) => event === 'send' && id === ticket)[2].embeds[0].toJSON();
  assert.match(card.description, /Describe the issue.*\n\n.*ticket add.*transcript/);
  assert.ok(f.events.at(-1)[1].content.includes(ticket));
});
