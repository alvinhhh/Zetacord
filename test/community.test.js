const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { Collection, MessageFlags, PermissionFlagsBits: P, PermissionsBitField, ChannelType } = require('discord.js');
const general = require('../src/general');
const reports = require('../src/reports');
const { handleInteraction, audit, welcome } = require('../src/events');
const { loadConfig, requireSettings } = require('../src/config');

const config = loadConfig({}, '/nonexistent-zetacord/config.json');
config.server.id = '123456789123456789';
const guild = { id: config.server.id, name: 'Test server', memberCount: 12 };
const context = { commands: new Map(), features: [], config };

function featureContext(t, feature) {
  const db = new DatabaseSync(':memory:');
  feature.init(db);
  t.after(() => db.close());
  return { ...context, db };
}

test('RSS and Atom alerts show plain excerpts, publication dates and domains with bounded, retryable delivery', async t => {
  const feeds = require('../src/feeds');
  const { xmlEntries, validate } = require('../src/feeds/providers');
  const c = featureContext(t, feeds);
  const sent = [];
  let fail = true;
  const channel = { isSendable: () => true, send: async payload => {
    if (sent.length && fail) throw new Error('temporary');
    sent.push(payload);
  } };
  c.client = { guilds: { cache: new Map([[guild.id, { channels: { cache: new Map([['dest', channel]]) } }]]) } };
  c.db.prepare("INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES(?,'dest','rss','local','[]',0)").run(guild.id);
  const subscription = () => c.db.prepare('SELECT * FROM feed_subscriptions').get();
  const article = xmlEntries('<rss><channel><item><guid>one</guid><title>Today &amp; tomorrow</title><description><![CDATA[<b>Story</b> @everyone [fake](link)]]></description><pubDate>Fri, 11 Dec 2026 00:00:00 GMT</pubDate><link>https://example.org/story</link></item></channel></rss>')[0];
  const video = xmlEntries('<feed><entry><id>two</id><title>' + '🧪'.repeat(160) + '</title><summary>Details</summary><link href="https://video.example.org"/><published>2026-12-11T12:00:00Z</published></entry></feed>')[0];
  const read = async () => [{ id: 'bad', title: 'Bad', url: 'https://name:pass@example.org/' }, video, article];
  await assert.rejects(feeds.deliver(subscription(), c, 0, read), /temporary/);
  assert.deepEqual(JSON.parse(subscription().seen), ['one']);
  fail = false;
  await feeds.deliver(subscription(), c, 1, read);
  await feeds.deliver(subscription(), c, 2, read);
  assert.equal(sent.length, 2);
  const first = sent[0].embeds[0].toJSON();
  assert.equal(first.title, 'Today & tomorrow');
  assert.equal(first.footer.text, 'example.org');
  assert.match(first.description, /Story.*\n\nPublished <t:\d+:F> \(<t:\d+:R>\)/);
  assert.doesNotMatch(first.description, /<b>|@everyone|\[fake\]\(link\)/);
  assert.equal(sent[0].enforceNonce, true);
  assert.deepEqual(sent[0].allowedMentions, { parse: [] });
  const second = sent[1].embeds[0].toJSON();
  assert.ok(second.title.length <= 256 && second.title.endsWith('…') && second.title.isWellFormed());
  assert.match(second.description, /Details/);
  assert.throws(() => validate('youtube', '@example', config), /24-character/);
  assert.throws(() => validate('rss', 'https://example.org', config), /alias/);
});

test('feed list reports retry status privately and guides empty pages', async t => {
  const feeds = require('../src/feeds'), c = featureContext(t, feeds);
  const list = async page => {
    const i = interaction({ member: { permissions: new PermissionsBitField(P.ManageGuild) },
      options: { getSubcommand: () => 'list', getInteger: () => page } });
    await feeds.commands[0].execute(i, c);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(i.replies.at(-1).allowedMentions, { parse: [] });
    return i.replies.at(-1);
  };
  assert.match((await list(1)).content, /feed add/);
  c.db.prepare("INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check,error) VALUES(?,'dest','rss','updates','[]',?,'private error')").run(guild.id, Date.now() + 300000);
  const payload = await list(1);
  assert.match(payload.embeds[0].fields[0].value, /Retry <t:\d+:R>/);
  assert.doesNotMatch(JSON.stringify(payload), /private error/);
  assert.match((await list(3)).content, /1 to 1/);
});

function interaction(overrides = {}) {
  const replies = [];
  return {
    guild, guildId: guild.id, member: {}, user: { id: '10', tag: 'Tester' }, replies,
    inCachedGuild: () => true, isChatInputCommand: () => true,
    options: { getUser: () => null, getString: () => 'An example report' },
    reply: async payload => replies.push(payload),
    deferReply: async payload => replies.push(payload),
    editReply: async payload => replies.push(payload),
    ...overrides,
  };
}

test('the slash member count is private and its prefix shortcut is public', async () => {
  const command = general.commands.find(c => c.data.name === 'membercount');
  const i = interaction({ commandName: 'membercount' });
  await handleInteraction(i, { ...context, commands: new Map([['membercount', command]]) });
  assert.deepEqual(i.replies, [{ flags: MessageFlags.Ephemeral, content: '12 members', allowedMentions: { parse: [] } }]);
  let post;
  await general.handleMessage({
    member: {}, author: {}, guild, content: '!mc', channel: { send: async payload => { post = payload; } },
  }, { ...context, client: { user: { id: '123' } } });
  assert.deepEqual(post, { content: '12 members', allowedMentions: { parse: [] } });
});

test('an interaction from another server never reaches a command', async () => {
  const i = interaction({ commandName: 'membercount', guildId: 'other' });
  await handleInteraction(i, { ...context, commands: new Map([['membercount', { execute: assert.fail }]]) });
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(i.replies[0].content, /configured server/);
});

test('suggestions go to the review channel with votes and a private receipt', async () => {
  const posts = [];
  const votes = [];
  const channel = { isSendable: () => true, send: async p => { posts.push(p); return { react: e => votes.push(e) }; } };
  const i = interaction({ guild: { ...guild, channels: { cache: new Map([['pending', channel]]) } } });
  const command = reports.commands.find(c => c.data.name === 'suggest');
  await command.execute(i, { config: { ...config, channel: { pending_suggestions: 'pending' } } });
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(i.replies[1], /submitted/);
  assert.equal(posts[0].embeds[0].toJSON().description, 'An example report');
  assert.equal(posts[0].components[0].toJSON().components.length, 2);
  assert.deepEqual(votes, ['👍', '👎']);
});

test('review controls check the reviewer and ignore repeated decisions', async () => {
  const result = [];
  const origin = { title: 'Suggestion from Tester', description: 'Test', fields: [{ name: 'Status', value: 'Pending' }] };
  let removed = false;
  const fresh = { channelId: 'pending', embeds: [origin], delete() { removed = true; }, edit(payload) { this.embeds = [payload.embeds[0].toJSON()]; } };
  const channel = { id: 'accepted', isSendable: () => true, send: p => { result.push(p); return { url: 'https://discord.com/' }; } };
  const actor = { id: 'reviewer', user: { tag: 'Staff' }, permissions: { has: () => false } };
  const i = interaction({
    customId: 'report:suggest:accept', member: actor,
    message: { id: '10', author: { id: 'bot' }, client: { user: { id: 'bot' } }, channelId: 'pending',
      fetch: async () => fresh, guild: { channels: { cache: new Collection([['accepted', channel]]) } } },
  });
  const ctx = { config: { ...config, channel: { pending_suggestions: 'pending', accepted_suggestions: 'accepted' } } };
  assert.equal(await reports.component(i, ctx), true);
  assert.match(i.replies.at(-1), /administrator/);
  assert.equal(result.length, 0);
  actor.permissions.has = () => true;
  await reports.component(i, ctx);
  await reports.component(i, ctx);
  assert.equal(result.length, 1);
  assert.equal(removed, true);
  assert.equal(fresh.embeds[0].fields[0].value, 'Accepted');
  assert.match(i.replies.at(-1), /already/);
});

test('without a verification channel new members receive the configured role', async () => {
  const added = [];
  const member = { guild: { channels: { cache: new Map() } }, roles: { add: role => added.push(role) } };
  const cfg = { ...config, role: { member: 'member' }, channel: {} };
  await welcome(member, { config: cfg });
  cfg.channel.verification = 'verify';
  await welcome(member, { config: cfg });
  assert.deepEqual(added, ['member']);
});

test('message audit bounds content and skips events without an author', async () => {
  const posts = [];
  const everyone = { id: guild.id, permissions: new PermissionsBitField() };
  const publicSource = { guildId: guild.id, type: ChannelType.GuildText, permissionsFor: () => new PermissionsBitField([P.ViewChannel,P.ReadMessageHistory]) };
  const log = { guildId: guild.id, permissionOverwrites: {cache: new Map()}, permissionsFor: () => new PermissionsBitField(),
    isSendable: () => true, send: p => posts.push(p.embeds[0].toJSON()) };
  const testGuild = { ...guild, members: { me: {id:'bot'} }, roles: { everyone, fetch: async () => new Map([[everyone.id,everyone]]) },
    channels: { fetch: async id => id === 'source' ? publicSource : log } };
  const msg = { guild: testGuild, channelId: 'source',
    author: { tag: 'Tester', id: '10' }, content: 'x'.repeat(1900), attachments: new Map() };
  const ctx = { config: { ...config, channel: { logs: 'logs' } } };
  await audit(msg, { ...msg, content: 'edited' }, ctx);
  await audit({ ...msg, author: null }, null, ctx);
  publicSource.permissionsFor = () => new PermissionsBitField();
  await audit(msg, null, ctx);
  publicSource.permissionsFor = () => new PermissionsBitField([P.ViewChannel, P.ReadMessageHistory]);
  publicSource.parentId = 'ticket-category';
  await audit(msg, null, { config: { ...ctx.config, category: { tickets: 'ticket-category' } } });
  publicSource.parentId = null;
  log.permissionsFor = () => new PermissionsBitField(P.ViewChannel);
  await assert.rejects(audit(msg, null, ctx), /restricted to staff/);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].fields.at(-2).value.length, 1024);
  assert.equal(posts[0].fields.at(-1).value, 'edited');
});

test('setup checks credentials and rejects rounded numeric Discord IDs', () => {
  assert.throws(() => requireSettings(config), /DISCORD_TOKEN/);
  assert.throws(() => loadConfig({ DISCORD_GUILD_ID: '123' }), /server.id/);
});

test('birthday opt-in keeps the chosen UTC date, shows a leap-day countdown and supports withdrawal', async t => {
  const social = require('../src/social'), c = featureContext(t, social);
  t.mock.method(Date, 'now', () => Date.UTC(2025, 11, 15, 20));
  const run = async (sub, month, day) => {
    const i = interaction({ options: { getSubcommand: () => sub, getInteger: key => key === 'month' ? month : day } });
    await social.commands[0].execute(i, c);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(i.replies[0].allowedMentions, { parse: [] });
    return i.replies[0];
  };
  assert.match((await run('upcoming')).embeds[0].description, /birthday set/);
  await assert.rejects(run('set', 2, 30), /last day is 29/);
  const saved = await run('set', 2, 29);
  assert.match(saved.embeds[0].description, /February 29.*<t:\d+:R>[\s\S]+announcements are off/);
  const upcoming = (await run('upcoming')).embeds[0].description;
  assert.ok(upcoming.includes(`<t:${Date.UTC(2028, 1, 29) / 1000}:R>`));
  assert.doesNotMatch(upcoming, /:D>/);
  await run('remove');
  assert.equal(c.db.prepare('SELECT COUNT(*) AS n FROM birthdays').get().n, 0);
});

test('reputation cards match leaderboard order and show the UTC reset without a second award', async t => {
  const social = require('../src/social'), c = featureContext(t, social);
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 2, 23, 59));
  const target = { id: '22', user: { bot: false }, displayAvatarURL: () => 'https://example.org/avatar.png' };
  const run = async sub => {
    const i = interaction({ options: { getSubcommand: () => sub, getUser: () => target.user, getMember: () => target } });
    await social.commands[1].execute(i, c);
    return i.replies[0];
  };
  c.db.prepare('INSERT INTO reputation VALUES(?,?,?,?)').run(guild.id, 'giver', '21', 1);
  const first = await run('give');
  assert.deepEqual(first.allowedMentions.parse, []);
  assert.equal(first.embeds[0].fields[1].value, '#2');
  assert.equal(first.embeds[0].fields[2].value, `<t:${Date.UTC(2026, 0, 3) / 1000}:R>`);
  assert.equal(first.embeds[0].thumbnail.url, target.displayAvatarURL());
  await assert.rejects(run('give'), /already given.*<t:\d+:F>.*<t:\d+:R>/);
  assert.equal((await run('show')).embeds[0].fields[0].value, '1');
  assert.match((await run('leaderboard')).embeds[0].description, /#1.*<@21>[\s\S]*#2.*<@22>/);
});

test('membership summaries distinguish pre-existing roles, synchronized grants and removal without mentions', async t => {
  const memberships = require('../src/membership'), c = featureContext(t, memberships);
  const { SKUType } = require('discord.js');
  const sku = '111111111111111111', role = '222222222222222222';
  const roles = new Map([[role, true]]), calls = [];
  const me = { permissions: new PermissionsBitField(P.Administrator), roles: { highest: { comparePositionTo: () => 1 } } };
  const server = { ...guild, members: { me, fetch: async () => ({ roles: { cache: roles,
    add: async () => { roles.set(role, true); calls.push('add'); },
    remove: async () => { roles.delete(role); calls.push('remove'); },
  } }) }, channels: { fetch: async () => new Map() } };
  server.roles = { fetch: async () => ({ id: role, guild: server, permissions: new PermissionsBitField() }) };
  c.config = { ...config, role: {}, integrations: { memberships: { [sku]: role } } };
  const active = new Map([[sku, { skuId: sku, userId: '10', applicationId: 'app' }]]);
  c.client = { application: { id: 'app', entitlements: { fetch: async () => active },
    fetchSKUs: async () => new Map([[sku, { id: sku, type: SKUType.Subscription, flags: { has: () => true }, name: '**club** @everyone' }]]) } };
  const run = async sub => {
    const i = interaction({ guild: server, options: { getSubcommand: () => sub } });
    await memberships.commands[0].execute(i, c);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(i.replies[1].allowedMentions, { parse: [] });
    return i.replies[1];
  };
  const plans = await run('plans');
  assert.doesNotMatch(plans.embeds[0].description, /@everyone|\*\*club\*\*/);
  assert.match(plans.embeds[0].description, /membership sync/);
  assert.equal(plans.components[0].toJSON().components[0].sku_id, sku);
  assert.match((await run('sync')).embeds[0].description, /Already assigned/);
  assert.equal(c.db.prepare('SELECT COUNT(*) AS n FROM membership_grants').get().n, 0);
  roles.clear();
  assert.match((await run('sync')).embeds[0].description, /Added/);
  active.clear();
  assert.match((await run('sync')).embeds[0].description, /No active.*[\s\S]*Removed/);
  assert.deepEqual(calls, ['add', 'remove']);
});

test('creative replies show effective remaining requests and preserve deduplication, text and image budgets on failure', async t => {
  const creative = require('../src/creative'), c = featureContext(t, creative);
  const now = Date.UTC(2026, 0, 2, 10);
  t.mock.method(Date, 'now', () => now);
  const settings = { OPENAI_API_KEY: 'fixture', ZETACORD_AI_TEXT_MODEL: 'text-fixture', ZETACORD_AI_TEXT_DAILY_LIMIT: '3',
    ZETACORD_AI_IMAGE_MODEL: 'image-fixture', ZETACORD_AI_IMAGE_DAILY_LIMIT: '25' };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    if (url.endsWith('/images/generations')) return Response.json({ data: [{ b64_json: 'AQID' }] });
    if (body.input === 'fail') throw new Error('private provider failure');
    return Response.json({ output: [{ content: [{ type: 'output_text', text: '**text** @everyone [mask](url) <t:1:R>' }] }] });
  });
  const run = async (id, action, request = 'test') => {
    const i = interaction({ id, options: { getSubcommand: () => action, getString: key => key === 'request' ? request : null } });
    await creative.commands[0].execute(i, c);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
    assert.deepEqual(i.replies.at(-1).allowedMentions, { parse: [] });
    return i.replies.at(-1);
  };
  await assert.rejects(run('invalid', 'ask', '   '), /Enter a request/);
  assert.equal(calls, 0);
  creative.reserve(c.db, guild.id, 'another-member', 'first', 'text', now, 3);
  const text = await run('a', 'ask');
  assert.doesNotMatch(text.embeds[0].description, /@everyone|\*\*text\*\*|\[mask\]\(url\)|<t:1:R>/);
  assert.match(text.embeds[0].fields[0].value, /1 text request remaining.*<t:\d+:R>/);
  await assert.rejects(run('a', 'ask'), /already been submitted/);
  await assert.rejects(run('b', 'ask', 'fail'), error =>
    /counted.*0 text requests remaining/.test(error.message) && !error.message.includes('private provider failure'));
  await assert.rejects(run('c', 'ask'), /Server daily text request limit.*<t:\d+:F>/);
  assert.equal(calls, 2);
  const image = await run('d', 'image');
  assert.equal(image.files[0].name, 'image.png');
  assert.equal(image.embeds[0].image.url, 'attachment://image.png');
  assert.match(image.embeds[0].fields[0].value, /1 image request remaining/);
  await run('e', 'image');
  await assert.rejects(run('f', 'image'), /Personal daily image request limit/);
  assert.equal(calls, 4);
  assert.equal(c.db.prepare('SELECT COUNT(*) AS n FROM creative_usage').get().n, 5);
});

test('character lists escape all 25 names and keep setup hints private', async t => {
  const creative = require('../src/creative'), c = featureContext(t, creative);
  const run = async () => {
    const i = interaction({ options: { getSubcommand: () => 'characters' } });
    await creative.commands[0].execute(i, c);
    return i.replies[0];
  };
  assert.match((await run()).embeds[0].description, /creative character/);
  const insert = c.db.prepare('INSERT INTO creative_characters VALUES(?,?,?)');
  for (let r = 0; r < 25; r++) insert.run(guild.id, ('@everyone' + r).padEnd(40, '*'), 'Private character description');
  const response = await run();
  assert.equal(response.flags, MessageFlags.Ephemeral);
  assert.deepEqual(response.allowedMentions.parse, []);
  assert.match(response.embeds[0].title, /25\/25/);
  assert.ok(response.embeds[0].description.length <= 4096);
  assert.doesNotMatch(response.embeds[0].description, /@everyone|\*\*|Private character description/);
});

test('the welcome message still arrives when Discord refuses the initial member role', async t => {
  t.mock.method(console, 'error', () => {});
  const posts = [];
  const channel = { isSendable: () => true, send: async payload => posts.push(payload) };
  const member = { id: 'joining', displayAvatarURL: () => 'https://example.com/avatar.png',
    guild: { ...guild, channels: {cache: new Map([['welcome', channel]])} },
    roles: { add: async () => { throw Object.assign(Error(), {code:50013}); } } };
  await welcome(member, { config: {...config, role: {member:'member'}, channel: {welcome:'welcome'}} });
  assert.equal(posts.length, 1);
  assert.match(posts[0].embeds[0].toJSON().description, /joined/);
});
