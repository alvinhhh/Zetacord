'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const { processDueMutes, sendLog } = require('../src/moderation/service');
const { createStore } = require('../src/moderation/store');

const GUILD = '100000000000000001';
const USER = '100000000000000002';
const ROLE = '100000000000000003';

function fixture(store) {
  const guild = { id: GUILD, ownerId: 'owner', available: true };
  const calls = [];
  const role = { id: ROLE, guild, managed: false, position: 1, permissions: new PermissionsBitField() };
  const bot = {
    id: 'bot',
    guild,
    permissions: new PermissionsBitField([P.ManageRoles]),
    roles: { highest: { comparePositionTo: (other) => 10 - other.position } },
  };
  const member = {
    guild,
    roles: {
      cache: new Map([[ROLE, role]]),
      async remove(id) {
        calls.push(id);
        this.cache.delete(id);
      },
    },
  };
  const channel = { guild, permissionOverwrites: { cache: new Map() } };
  guild.roles = {
    async fetch() {
      return role;
    },
  };
  guild.members = {
    async fetch() {
      return member;
    },
    async fetchMe() {
      return bot;
    },
  };
  guild.channels = {
    async fetch() {
      return new Map([['channel', channel]]);
    },
  };
  const client = { user: { id: 'bot', username: 'bot' }, guilds: { cache: new Map([[GUILD, guild]]) } };
  const context = { config: { server: {}, role: {}, channel: {} }, moderationStore: store };
  return {
    guild,
    role,
    bot,
    member,
    channel,
    client,
    context,
    calls,
    sweep: () => processDueMutes(client, context, store),
  };
}

function memoryStore() {
  let mute = {
    serverID: GUILD,
    userID: USER,
    userName: 'member',
    kind: 'role',
    roleID: ROLE,
    expiresAt: new Date(0),
    state: 'active',
  };
  const records = [];
  return {
    records,
    async dueMutes() {
      return mute ? [mute] : [];
    },
    async getMute() {
      return mute;
    },
    async append(record) {
      records.push(record);
    },
    async removeMute() {
      mute = null;
    },
  };
}

test('expiry remains compatible with injected append-only stores and historical role configuration', async () => {
  const store = memoryStore(),
    f = fixture(store);
  await f.sweep();
  assert.deepEqual(f.calls, [ROLE]);
  assert.equal(await store.getMute(), null);
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0].type, 'Unmute');
});

test('expiry retains its deadline when the history write fails and retries safely', async (t) => {
  t.mock.method(console, 'error', () => {});
  const store = memoryStore(),
    f = fixture(store);
  const append = store.append;
  store.append = async () => {
    throw new Error('unavailable');
  };
  await f.sweep();
  assert.ok(await store.getMute());
  assert.deepEqual(f.calls, [ROLE]);
  assert.equal(store.records.length, 0);
  store.append = append;
  await f.sweep();
  assert.equal(await store.getMute(), null);
  assert.equal(store.records.length, 1);
  assert.deepEqual(f.calls, [ROLE]);
});

test('automatic expiry retains reconfigured or privileged role deadlines for review', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const configure of [
    (f) => {
      f.context.config.role.muted = 'replacement-role';
    },
    (f) => {
      f.role.permissions.add(P.Administrator);
    },
    (f) => {
      f.role.permissions.add(P.ManageRoles);
    },
    (f) => {
      f.channel.permissionOverwrites.cache.set(ROLE, {
        allow: new PermissionsBitField([P.ManageMessages]),
      });
    },
    (f) => {
      f.role.managed = true;
    },
    (f) => {
      f.role.position = 20;
    },
    (f) => {
      f.bot.permissions.remove(P.ManageRoles);
    },
  ]) {
    const store = memoryStore(),
      f = fixture(store);
    configure(f);
    await f.sweep();
    assert.ok(await store.getMute());
    assert.equal(store.records.length, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('case logging requires a freshly fetched staff-only destination', async () => {
  const f = fixture(memoryStore());
  const everyone = { id: GUILD, permissions: new PermissionsBitField() };
  const regular = { id: 'regular', permissions: new PermissionsBitField() };
  const moderator = { id: 'moderator', permissions: new PermissionsBitField([P.BanMembers]) };
  const roles = new Map([
    [GUILD, everyone],
    [regular.id, regular],
    [moderator.id, moderator],
  ]);
  f.guild.roles.fetch = async () => roles;
  let publicAudience = true,
    sent = 0,
    fetched;
  const channel = {
    guild: f.guild,
    isTextBased: () => true,
    permissionOverwrites: { cache: new Map() },
    permissionsFor: (role) =>
      new PermissionsBitField(publicAudience || role.id === moderator.id ? [P.ViewChannel] : []),
    async send() {
      sent++;
    },
  };
  f.guild.channels.fetch = async (...args) => {
    fetched = args;
    return channel;
  };
  f.context.config.channel.logs = 'case-logs';
  const record = { type: 'Warn', userName: 'member', userID: USER, mod: 'moderator', reason: 'Reason' };
  assert.equal(await sendLog(f.guild, f.context, record), false);
  assert.equal(sent, 0);
  assert.deepEqual(fetched, ['case-logs', { force: true }]);
  publicAudience = false;
  assert.equal(await sendLog(f.guild, f.context, record), true);
  assert.equal(sent, 1);
});

const mongoURI = process.env.MODERATION_TEST_MONGO_URI;
test(
  'Mongo expiry cases survive failed cleanup, lost acknowledgements and connection restart',
  { skip: !mongoURI && 'Set MODERATION_TEST_MONGO_URI to a disposable MongoDB database.' },
  async (t) => {
    const mongoose = require('mongoose');
    const dbName = `zetacord_mute_recovery_${process.pid}_${Date.now()}`;
    const connections = [];
    async function connect() {
      const connection = mongoose.createConnection(mongoURI, {
        dbName,
        serverSelectionTimeoutMS: 5000,
        bufferCommands: false,
        autoIndex: false,
      });
      connection.on('error', () => {});
      connections.push(connection);
      await connection.asPromise();
      return { connection, store: createStore(connection, mongoose) };
    }
    const initial = await connect();
    t.after(async () => {
      const open = connections.find((connection) => connection.readyState === 1);
      if (open) await open.dropDatabase();
      await Promise.all(connections.map((connection) => connection.close()));
    });
    t.mock.method(console, 'error', () => {});

    await t.test(
      'legacy deadline is backfilled and one case survives cleanup failure and restart',
      async () => {
        const { connection, store } = initial;
        // This raw document represents deadlines predating the recovery field.
        await connection
          .collection('moderation_punishments')
          .insertOne({
            _id: `${GUILD}:${USER}`,
            serverID: GUILD,
            userID: USER,
            kind: 'role',
            roleID: ROLE,
            expiresAt: new Date(0),
            state: 'active',
          });
        const oldID = new mongoose.Types.ObjectId('000000000000000000000001');
        await connection
          .collection('logs')
          .insertOne({
            _id: oldID,
            serverID: GUILD,
            userID: USER,
            type: 'Warn',
            reason: 'Existing history',
            date: '01/01/2000',
          });
        const interrupted = {
          ...store,
          async removeMute() {
            throw new Error('cleanup unavailable');
          },
        };
        const f = fixture(interrupted);
        await f.sweep();
        const pending = await store.getMute(GUILD, USER);
        assert.ok(pending.expiryLogID instanceof mongoose.Types.ObjectId);
        assert.deepEqual(f.calls, [ROLE]);
        assert.equal((await store.history(GUILD, USER, 1, 10)).count, 2);
        const original = await store.getMuteExpiry(pending);
        await connection.close();
        const restarted = await connect();
        const next = fixture(restarted.store);
        // A role regranted after the completed unmute must survive cleanup retry.
        next.role.permissions.add(P.Administrator);
        await next.sweep();
        assert.deepEqual(next.calls, []);
        assert.equal(await restarted.store.getMute(GUILD, USER), null);
        const history = await restarted.store.history(GUILD, USER, 1, 10);
        assert.equal(history.count, 2);
        assert.equal(history.records[0]._id.toString(), original._id.toString());
        assert.equal(history.records[0].reason, original.reason);
        assert.equal(history.records[0].createdAt.getTime(), original.createdAt.getTime());
        assert.equal(history.records[1]._id.toString(), oldID.toString());
      },
    );

    await t.test('lost successful append acknowledgement does not duplicate an expiry case', async () => {
      const { store } = await connect();
      await store.createMute({
        serverID: GUILD,
        userID: USER,
        kind: 'timeout',
        expiresAt: new Date(0),
        createdAt: new Date(),
      });
      const interrupted = {
        ...store,
        async appendMuteExpiry(...args) {
          await store.appendMuteExpiry(...args);
          throw new Error('acknowledgement lost');
        },
      };
      const first = fixture(interrupted);
      await first.sweep();
      assert.ok(await store.getMute(GUILD, USER));
      const before = (await store.history(GUILD, USER, 1, 10)).count;
      await fixture(store).sweep();
      assert.equal(await store.getMute(GUILD, USER), null);
      assert.equal((await store.history(GUILD, USER, 1, 10)).count, before);
    });

    await t.test(
      'concurrent expiry persistence shares one ObjectId and preserves its original case',
      async () => {
        const { store } = await connect();
        await store.createMute({
          serverID: GUILD,
          userID: USER,
          kind: 'timeout',
          expiresAt: new Date(0),
          createdAt: new Date(),
        });
        const mute = await store.getMute(GUILD, USER);
        const record = {
          serverID: GUILD,
          userID: USER,
          type: 'Unmute',
          reason: 'First expiry',
          createdAt: new Date(),
        };
        const before = (await store.history(GUILD, USER, 1, 20)).count;
        const results = await Promise.all(
          Array.from({ length: 5 }, () => store.appendMuteExpiry(mute, record)),
        );
        assert.equal(new Set(results.map((result) => result._id.toString())).size, 1);
        const retried = await store.appendMuteExpiry(mute, { ...record, reason: 'Changed retry' });
        assert.equal(retried.reason, 'First expiry');
        assert.equal((await store.history(GUILD, USER, 1, 20)).count, before + 1);
        await store.removeMute(GUILD, USER, mute);
      },
    );

    await t.test('an old cleanup cannot delete a replacement mute', async () => {
      const { store } = await connect();
      await store.createMute({
        serverID: GUILD,
        userID: USER,
        kind: 'timeout',
        expiresAt: new Date(0),
        createdAt: new Date(1),
      });
      const old = await store.getMute(GUILD, USER);
      await store.removeMute(GUILD, USER);
      await store.createMute({
        serverID: GUILD,
        userID: USER,
        kind: 'timeout',
        expiresAt: new Date(0),
        createdAt: new Date(2),
      });
      await store.removeMute(GUILD, USER, old);
      assert.equal((await store.getMute(GUILD, USER)).createdAt.getTime(), 2);
      await assert.rejects(store.appendMuteExpiry(old, { type: 'Unmute' }), /saved mute changed/);
    });
  },
);
