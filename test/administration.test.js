'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionsBitField, PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const administration = require('../src/administration');
const reports = require('../src/reports');
const { body, clip, label } = require('../src/administration/display');
const { selfRole } = require('../src/administration/common');

const ids = { guild: '100000000000000001', actor: '100000000000000002', user: '100000000000000003', bot: '100000000000000004',
  channel: '100000000000000005', log: '100000000000000006', role: '100000000000000007', old: '100000000000000008' };
function fixture() {
  const events = [];
  const all = new PermissionsBitField(P.Administrator);
  const guild = { id: ids.guild, ownerId: '100000000000000099', name: 'Test server' };
  const role = (id, position, permissions = 0n) => ({ id, position, guild, managed: false, permissions: new PermissionsBitField(permissions),
    comparePositionTo(other) { return this.position - other.position; } });
  const selected = role(ids.role, 5);
  const previous = role(ids.old, 20);
  const unrelated = role('100000000000000009', 1);
  const memberRole = role('100000000000000010', 2);
  const roles = new Collection([selected, previous, unrelated, memberRole].map(value => [value.id, value]));
  function makeMember(id, position, permissions) {
    const cache = new Collection();
    return { id, user: { id, tag: `User${id}`, username: 'Member' }, permissions, roles: { highest: role(`highest-${id}`, position), cache,
      async add(value) { for (const id of Array.isArray(value) ? value : [value]) { events.push(['add', id]); cache.set(id, roles.get(id)); } },
      async remove(value) { for (const id of Array.isArray(value) ? value : [value]) { events.push(['remove', id]); cache.delete(id); } } },
    async send(payload) { events.push(['dm', payload]); } };
  }
  const actor = makeMember(ids.actor, 50, new PermissionsBitField([P.ManageRoles, P.ManageMessages]));
  const target = makeMember(ids.user, 25, new PermissionsBitField());
  target.roles.cache.set(previous.id, previous); target.roles.cache.set(unrelated.id, unrelated);
  const bot = makeMember(ids.bot, 100, all);
  const members = new Collection([[actor.id, actor], [target.id, target], [bot.id, bot]]);
  guild.roles = { fetch: async id => roles.get(id) };
  guild.members = { me: bot, fetch: async request => members.get(request.user || request) };
  const posted = { react: async emoji => events.push(['reaction', emoji]) };
  const makeChannel = id => ({ id, guildId: guild.id, guild, type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Collection() },
    permissionsFor: () => all, messages: { fetch: async () => posted },
    send: async payload => { events.push(['send', payload]); return posted; } });
  const current = makeChannel(ids.channel);
  const log = makeChannel(ids.log);
  const channels = new Collection([[current.id, current], [log.id, log]]);
  guild.channels = { fetch: async id => id ? channels.get(id) : channels };
  guild.fetchOwner = async () => target;
  const options = {};
  const interaction = { guild, guildId: guild.id, user: actor.user, member: actor, channel: current, channelId: current.id,
    options: { getString: key => options[key] ?? null, getUser: key => options[key] ?? null, getRole: key => options[key] ?? null,
      getChannel: key => options[key] ?? null },
    async deferReply(payload) { this.deferred = true; events.push(['defer', payload]); },
    async reply(payload) { this.replied = true; events.push(['reply', payload]); },
    async editReply(payload) { events.push(['reply', payload]); } };
  const context = { client: { user: bot.user }, commands: new Map(), config: { client: { color: '#xxxxxx', owner: '100000000000000098' }, server: { id: guild.id },
    channel: { logs: log.id, movement: log.id, changelog: log.id, notification: current.id, timezone: current.id, verification: current.id },
    role: { notify1: selected.id, member: memberRole.id, support: '100000000000000090', eu: selected.id, na: previous.id, au: unrelated.id } } };
  return { events, guild, roles, role, selected, previous, unrelated, actor, target, bot, current, log, channels, interaction, context, options };
}
async function run(name, f) { return administration.commands.find(command => command.data.name === name).execute(f.interaction, f.context); }

test('administration slash schemas serialize and retain the original command features', () => {
  const names = administration.commands.map(command => command.data.toJSON().name);
  assert.equal(new Set(names).size, 16);
  for (const name of ['admin', 'message', 'description', 'embed', 'image', 'directmessage', 'grant', 'revoke', 'movement',
    'changelog', 'reaction', 'polls', 'update', 'notificationembed', 'regionembed', 'verificationembed']) assert.ok(names.includes(name));
});

test('commands require the configured guild and original permission', async () => {
  const f = fixture(); f.options.text = 'Test'; f.actor.permissions = new PermissionsBitField();
  await assert.rejects(run('message', f), /permission/);
  f.actor.permissions = new PermissionsBitField(P.Administrator); f.context.config.server.id = 'elsewhere';
  await assert.rejects(run('message', f), /configured server/);
  assert.deepEqual(f.events, []);
});

test('publishing checks the selected channel and responds privately without mentions', async () => {
  const f = fixture(); f.options.text = '@everyone hello'; f.options.channel = f.log;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField();
  await assert.rejects(run('message', f), /cannot post/);
  f.log.permissionsFor = () => new PermissionsBitField(P.Administrator);
  await run('message', f);
  assert.deepEqual(f.events.find(event => event[0] === 'send')[1].allowedMentions, { parse: [] });
  assert.equal(f.events.find(event => event[0] === 'defer')[1].flags, MessageFlags.Ephemeral);
  assert.match(f.events.at(-1)[1].content, /Posted/);
});

test('channel-level Manage Messages is required, and foreign channels are refused', async () => {
  const f = fixture(); f.options.text = 'Test'; f.options.channel = f.log;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField([P.ViewChannel, P.SendMessages]);
  await assert.rejects(run('message', f), /required permission/);
  f.log.guildId = 'another';
  await assert.rejects(run('message', f), /this server/);
});

test('grant and revoke modify only the selected role and record the actor', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  await run('grant', f);
  assert.ok(f.target.roles.cache.has(f.selected.id));
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
  assert.equal(f.events.filter(event => event[0] === 'send').length, 1);
  await run('revoke', f);
  assert.equal(f.target.roles.cache.has(f.selected.id), false);
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
});

test('role commands enforce bot and actor hierarchy, managed roles, and target hierarchy', async () => {
  for (const modify of [f => { f.selected.managed = true; }, f => { f.selected.position = 101; },
    f => { f.selected.position = 51; }, f => { f.target.roles.highest.position = 51; },
    f => { f.target.id = f.guild.ownerId; }]) {
    const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected; modify(f);
    await assert.rejects(run('grant', f), /manage|below/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

test('Manage Roles cannot grant permissions the actor does not possess', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  f.selected.permissions = new PermissionsBitField(P.BanMembers);
  await assert.rejects(run('grant', f), /permissions that you do not have/);
});

test('configured role logs can be read-only for role operators', async () => {
  const f = fixture(); f.options.user = f.target.user; f.options.role = f.selected;
  f.log.permissionsFor = who => who.id === f.bot.id ? new PermissionsBitField(P.Administrator) : new PermissionsBitField(P.ViewChannel);
  await run('grant', f);
  assert.ok(f.target.roles.cache.has(f.selected.id));
});

test('role changes recheck the required staff permission and do not name inaccessible log channels', async () => {
  for (const action of ['grant', 'movement']) {
    const f = fixture();
    f.actor.permissions = new PermissionsBitField(P.Administrator);
    Object.assign(f.options, { user: f.target.user, role: f.selected, action: 'promote' });
    const fetch = f.guild.members.fetch;
    f.guild.members.fetch = async request => {
      assert.equal(request.force, true);
      const current = await fetch(request);
      return current === f.actor ? { ...current, permissions: new PermissionsBitField(action === 'grant' ? 0n : P.ManageRoles) } : current;
    };
    await assert.rejects(run(action, f), action === 'grant' ? /Manage Roles/ : /Administrator/);
    assert.equal(f.events.some(([event]) => event === 'add'), false);
  }
  const f = fixture(); Object.assign(f.options, { user: f.target.user, role: f.selected });
  f.log.permissionsFor = subject => new PermissionsBitField(subject.id === ids.bot ? P.Administrator : 0n);
  await run('grant', f);
  assert.match(f.events.at(-1)[1].content, /staff log/);
  assert.ok(!f.events.at(-1)[1].content.includes(ids.log));
});

test('demotion replaces the chosen staff role while preserving other roles', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { action: 'demote', user: f.target.user, role: f.selected });
  await assert.rejects(run('movement', f), /previous staff role/);
  f.options.previous = f.previous;
  await run('movement', f);
  assert.ok(f.target.roles.cache.has(f.unrelated.id));
  assert.ok(f.target.roles.cache.has(f.selected.id));
  assert.equal(f.target.roles.cache.has(f.previous.id), false);
});

test('image embeds use HTTPS references without server-side downloads', async () => {
  const f = fixture(); Object.assign(f.options, { text: 'Image', url: 'file:///etc/passwd' });
  await assert.rejects(run('image', f), /HTTPS/);
  f.options.url = 'https://example.com/test.png';
  await run('image', f);
  assert.equal(f.events.find(event => event[0] === 'send')[1].embeds[0].toJSON().image.url, f.options.url);
});

test('admin messaging and update announcements remain bot-owner only', async () => {
  for (const name of ['admin', 'update']) {
    const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
    await assert.rejects(run(name, f), /configured bot owner/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

test('missing changelog configuration does not fall back to the invocation channel', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator); delete f.context.config.channel.changelog;
  Object.assign(f.options, { type: 'fix', text: 'Fixed' });
  await assert.rejects(run('changelog', f), /not configured/);
  assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
});

test('polls post two to four correctly numbered native reaction choices', async () => {
  const f = fixture(); Object.assign(f.options, { question: 'Question', option1: 'A', option2: 'B', option3: 'C', option4: 'D' });
  await run('polls', f);
  assert.deepEqual(f.events.filter(event => event[0] === 'reaction').map(event => event[1]), ['1️⃣', '2️⃣', '3️⃣', '4️⃣']);
});

test('self-service roles refuse privileged, support, and privileged channel-overwrite roles', async () => {
  for (const modify of [f => { f.selected.permissions = new PermissionsBitField(P.Administrator); },
    f => { f.context.config.role.support = f.selected.id; }, f => {
      f.current.permissionOverwrites.cache.set(f.selected.id, { allow: new PermissionsBitField(P.ManageMessages) });
    }]) {
    const f = fixture(); modify(f);
    await assert.rejects(selfRole(f.guild, f.context, 'notify1'), /self-service|Privileged|privileged/);
    assert.deepEqual(f.events.filter(([event]) => event !== 'defer'), []);
  }
});

function button(f, kind, key) {
  f.interaction.customId = `zeta:roles:${kind}:${key}`;
  f.interaction.message = { author: f.bot.user };
}

test('persistent notification buttons toggle only configured roles on the clicking member', async () => {
  const f = fixture(); button(f, 'notification', 'notify1');
  assert.equal(await administration.component(f.interaction, f.context), true);
  assert.ok(f.actor.roles.cache.has(f.selected.id));
  await administration.component(f.interaction, f.context);
  assert.equal(f.actor.roles.cache.has(f.selected.id), false);
  assert.equal(f.target.roles.cache.has(f.selected.id), false);
});

test('region selection removes other region roles and verification is idempotent', async () => {
  const f = fixture(); f.actor.roles.cache.set(f.previous.id, f.previous); button(f, 'region', 'eu');
  await administration.component(f.interaction, f.context);
  assert.ok(f.actor.roles.cache.has(f.selected.id));
  assert.equal(f.actor.roles.cache.has(f.previous.id), false);
  button(f, 'verification', 'member');
  await administration.component(f.interaction, f.context);
  await administration.component(f.interaction, f.context);
  assert.ok(f.actor.roles.cache.has(f.context.config.role.member));
});

test('role controls reject wrong channels, forged roles and non-bot messages', async () => {
  const f = fixture(); button(f, 'notification', 'arbitrary-role');
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  button(f, 'notification', 'notify1'); f.interaction.channelId = f.log.id;
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  f.interaction.channelId = f.current.id; f.interaction.message.author = f.target.user;
  await assert.rejects(administration.component(f.interaction, f.context), /not valid/);
  f.interaction.customId = 'other:button';
  assert.equal(await administration.component(f.interaction, f.context), false);
});

test('legacy notification reactions work only on bot panels and remove the reaction before toggling', async () => {
  const f = fixture();
  const reaction = { message: { guild: f.guild, channel: f.current, author: f.bot.user, embeds: [{ title: 'Reaction Roles' }] },
    emoji: { name: '1️⃣' }, users: { remove: async id => f.events.push(['reaction-remove', id]) } };
  assert.equal(await administration.reaction(reaction, f.actor.user, f.context), true);
  assert.deepEqual(f.events.slice(0, 2), [['reaction-remove', f.actor.id], ['add', f.selected.id]]);
  reaction.message.author = f.target.user;
  assert.equal(await administration.reaction(reaction, f.actor.user, f.context), false);
});

test('display limits keep emoji and Markdown escapes intact, including full-length literal blocks', () => {
  assert.equal(label('\u2066\u200b\u200f', 20, 'Unknown'), 'Unknown');
  assert.equal(clip('abc👩‍💻next', 6), 'abc…');
  assert.equal(label('ab***', 4), 'ab…');
  const escaped = body('1. numbered\n-# small\n# heading\n> quote\n@everyone <@123> \u202e', 200);
  assert.doesNotMatch(escaped, /^1\. |\n-# |\n# |\n> |@everyone|<@123>|\u202e/);
  const block = body('`'.repeat(997) + 'end', 1024);
  assert.ok(block.length <= 1024);
  assert.equal(block.match(/```/g).length, 2);
  assert.ok(block.endsWith('end\n```'));
});

test('announcements reject empty content and link staff to the actual post without pinging', async () => {
  for (const name of ['message', 'description', 'image', 'embed', 'changelog', 'directmessage', 'admin']) {
    const f = fixture(); f.context.config.client.owner = ids.actor;
    Object.assign(f.options, { title: 'Title', text: ' \n\t ', user: f.target.user, url: 'https://example.com/image', type: 'fix' });
    await assert.rejects(run(name, f), /Enter a message/);
    assert.equal(f.events.some(([event]) => ['send', 'dm'].includes(event)), false);
  }
  const f = fixture(); f.context.config.client.owner = ids.actor;
  const url = `https://discord.com/channels/${ids.guild}/${ids.channel}/${ids.log}`;
  f.current.send = async payload => { f.events.push(['send', payload]); return { url }; };
  Object.assign(f.options, { version: '**3.0**', text: ' **Changes** @everyone ' });
  await run('update', f);
  const payload = f.events.find(([event]) => event === 'send')[1];
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.doesNotMatch(payload.embeds[0].toJSON().title, /\*\*3/);
  assert.equal(payload.embeds[0].toJSON().description, '**Changes** @everyone');
  assert.ok(f.events.at(-1)[1].content.includes(url));
  assert.deepEqual(f.events.at(-1)[1].allowedMentions, { parse: [] });
});

test('DMs identify the server and sender, and blocked DMs give an actionable private error', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { user: f.target.user, text: 'Test @everyone' }); await run('directmessage', f);
  const dm = f.events.find(([event]) => event === 'dm')[1];
  assert.deepEqual(dm.allowedMentions, { parse: [] });
  assert.match(dm.embeds[0].toJSON().footer.text, /Test server · User/);
  assert.ok(f.events.at(-1)[1].content.includes(f.target.id));
  f.target.send = async () => { throw Object.assign(new Error('private'), { code: 50007 }); };
  await assert.rejects(run('directmessage', f), /allow direct messages/);
});

test('role receipts distinguish no change, incomplete demotions and unconfirmed logs', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
  Object.assign(f.options, { user: f.target.user, role: f.selected, previous: f.previous, action: 'demote' });
  await run('revoke', f);
  assert.match(f.events.at(-1)[1].content, /No roles changed/);
  assert.equal(f.events.some(([event]) => event === 'remove'), false);
  f.target.roles.remove = async () => { throw new Error('private API error'); };
  await run('movement', f);
  const receipt = f.events.at(-1)[1];
  for (const id of [ids.role, ids.old, ids.user, ids.log]) assert.ok(receipt.content.includes(id));
  assert.match(receipt.content, /Removal .*unconfirmed/);
  assert.doesNotMatch(receipt.content, /private API error|Demoted/);
  const post = f.events.find(([event]) => event === 'send')[1];
  assert.deepEqual(post.allowedMentions, { parse: [] });
  assert.match(post.embeds[0].toJSON().title, /incomplete/);
  f.log.send = async () => { throw new Error('private log error'); };
  f.target.roles.cache.delete(f.selected.id);
  await run('grant', f);
  assert.match(f.events.at(-1)[1].content, /Granted .*\nCould not confirm the log post/);
  assert.equal(f.target.roles.cache.has(f.selected.id), true);
});

test('poll options stay readable and missing reactions never suggest reposting the poll', async () => {
  const f = fixture();
  Object.assign(f.options, { question: 'Question', option1: ' ', option2: 'A' });
  await assert.rejects(run('polls', f), /first and second/);
  f.options.option1 = 'a';
  await assert.rejects(run('polls', f), /different answer/);
  Object.assign(f.options, { option1: '**a**', option2: '@everyone', option3: ' ', option4: 'C' });
  const send = f.current.send;
  f.current.send = async payload => {
    const post = await send(payload);
    post.react = async emoji => { if (emoji === '2️⃣') throw new Error('private'); };
    return post;
  };
  await run('polls', f);
  const card = f.events.find(([event]) => event === 'send')[1].embeds[0].toJSON();
  assert.match(card.description, /1️⃣[\s\S]*2️⃣[\s\S]*3️⃣  C/);
  assert.doesNotMatch(card.description, /@everyone|\*\*a\*\*|4️⃣/);
  assert.match(card.footer.text, /visible/);
  assert.match(f.events.at(-1)[1].content, /3 choices.*\nCould not add 2️⃣/);
  assert.equal(f.events.filter(([event]) => event === 'send').length, 1);
});

test('role panels give meaningful labels and confirm verification or replaced regions accurately', async () => {
  const f = fixture(); f.actor.permissions = new PermissionsBitField(P.Administrator);
  const fourth = f.role('100000000000000011', 4); f.roles.set(fourth.id, fourth);
  Object.assign(f.context.config.role, { notify2: ids.old, notify3: f.unrelated.id, notify4: fourth.id });
  f.selected.name = 'Announcements'; f.previous.name = '🌎'.repeat(50);
  for (const name of ['notificationembed', 'regionembed', 'verificationembed']) await run(name, f);
  const [notifications, regions, verification] = f.events.filter(([event]) => event === 'send').map(([, post]) => post);
  assert.equal(notifications.components[0].toJSON().components[0].label, '1 · Announcements');
  assert.ok(notifications.components[0].toJSON().components[1].label.length <= 80);
  assert.match(regions.embeds[0].toJSON().description, /North America/);
  assert.ok(verification.embeds[0].toJSON().description.includes(f.context.config.role.member));
  button(f, 'region', 'eu'); f.actor.roles.cache.set(ids.old, f.previous);
  await administration.component(f.interaction, f.context);
  assert.match(f.events.at(-1)[1].content, /Changed region from .* to /);
  button(f, 'verification', 'member');
  await administration.component(f.interaction, f.context);
  await administration.component(f.interaction, f.context);
  assert.match(f.events.at(-1)[1].content, /Already verified/);
  assert.equal(f.events.filter(([event, id]) => event === 'add' && id === f.context.config.role.member).length, 1);
  f.context.config.role.support = [ids.role];
  await assert.rejects(selfRole(f.guild, f.context, 'notify1'), /separate role/);
});

test('bug and suggestion receipts respect channel visibility, literal text and reviewer identity', async () => {
  for (const kind of ['bug', 'suggest']) {
    const f = fixture(), bug = kind === 'bug';
    f.actor.user.tag = '**name** @everyone';
    f.options.text = 'Issue\n> quote\n[link](https://example.com) <@123>';
    Object.assign(f.context.config.channel, { bugs: ids.log, pending_suggestions: ids.log, accepted_suggestions: ids.channel });
    f.guild.channels.cache = f.channels;
    f.log.isSendable = f.current.isSendable = () => true;
    f.log.permissionsFor = () => new PermissionsBitField(bug ? 0n : P.ViewChannel);
    const url = `https://discord.com/channels/${ids.guild}/${ids.log}/${ids.role}`;
    const post = { guild: f.guild, channel: f.log, channelId: ids.log, author: f.bot.user, client: f.context.client, id: ids.role, url,
      async react() { throw new Error('private'); }, async fetch(force) { assert.equal(force, true); return this; },
      async edit(payload) { f.events.push(['edit', payload]); this.embeds = payload.embeds.map(card => card.toJSON()); },
      async delete() { f.events.push(['delete']); } };
    f.log.send = async payload => {
      f.events.push(['report', payload]); post.embeds = payload.embeds.map(card => card.toJSON()); return post;
    };
    f.current.send = async payload => {
      f.events.push(['result', payload]); return { id: ids.old, url: `https://discord.com/channels/${ids.guild}/${ids.channel}/${ids.old}` };
    };
    await reports.commands.find(command => command.data.name === kind).execute(f.interaction, f.context);
    const ack = f.events.at(-1)[1];
    assert.equal(ack.content.includes(url), !bug);
    assert.deepEqual(ack.allowedMentions, { parse: [] });
    if (bug) assert.match(ack.content, /Reference/);
    else assert.match(ack.content, /voting reactions/);
    const original = post.embeds[0];
    assert.doesNotMatch(original.title + original.description, /\*\*name|@everyone|\n> |\[link\]\(|<@123>/);
    assert.match(original.fields[1].value, /<t:\d+:f> \(<t:\d+:R>\)/);
    f.actor.permissions = new PermissionsBitField(P.Administrator);
    f.interaction.message = post; f.interaction.customId = bug ? 'report:bug:review' : 'report:suggest:accept';
    await reports.component(f.interaction, f.context);
    const result = post.embeds[0];
    assert.equal(result.description, original.description);
    assert.equal(result.fields[0].value, bug ? 'Reviewed' : 'Accepted');
    assert.deepEqual(result.fields[1], original.fields[1]);
    assert.ok(result.fields[2].value.includes(ids.actor));
    for (const [event, payload] of f.events) {
      if (['report', 'edit', 'result', 'reply'].includes(event)) assert.deepEqual(payload.allowedMentions, { parse: [] });
    }
    if (!bug) {
      const sent = f.events.find(([event]) => event === 'result')[1];
      assert.equal(sent.nonce, post.id);
      assert.equal(sent.enforceNonce, true);
      assert.equal(f.events.filter(([event]) => event === 'delete').length, 1);
    }
  }
});

test('empty and oversized escaped report bodies do not produce invalid cards', async () => {
  const f = fixture();
  const command = reports.commands.find(cmd => cmd.data.name === 'bug');
  f.guild.channels.cache = f.channels;
  await command.execute(f.interaction, f.context);
  assert.match(f.events.at(-1)[1].content, /channel\.bugs/);
  f.context.config.channel.bugs = ids.log;
  f.log.isSendable = () => true;
  f.options.text = '   ';
  await command.execute(f.interaction, f.context);
  assert.match(f.events.at(-1)[1].content, /reproduce/);
  f.options.text = '*'.repeat(3497) + 'end';
  await command.execute(f.interaction, f.context);
  const posts = f.events.filter(([event]) => event === 'send');
  assert.equal(posts.length, 1);
  const card = posts[0][1].embeds[0].toJSON();
  assert.ok(card.description.length <= 4096 && card.description.includes('end'));
});
