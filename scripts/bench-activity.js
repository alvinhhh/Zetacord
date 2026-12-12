'use strict';

// Local SQLite fixture only. ZETA_BENCH_ROOT can target a separate baseline checkout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const root = process.env.ZETA_BENCH_ROOT || path.resolve(__dirname, '..');
const { openState } = require(path.join(root, 'src/state'));
const common = require(path.join(root, 'src/server-management/common'));
const activity = require(path.join(root, 'src/server-management/activity'));
const { ChannelType, PermissionsBitField, PermissionFlagsBits: P } = require(require.resolve('discord.js', { paths: [root] }));
const count = Number(process.env.ZETA_BENCH_EVENTS || 10000);
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zeta-activity-bench-'));
const filename = path.join(folder, 'activity.sqlite');
const guildId = '100000000000000001';
const now = Date.UTC(2026, 11, 10);
function disk() {
  const bytes = suffix => { try { return fs.statSync(filename + suffix).size; } catch { return 0; } };
  return { database: bytes(''), wal: bytes('-wal'), shm: bytes('-shm'), total: bytes('') + bytes('-wal') + bytes('-shm') };
}
async function measure(work) {
  const cpu = process.cpuUsage(), wall = performance.now();
  await work();
  const used = process.cpuUsage(cpu);
  return { wallMs: performance.now() - wall, cpuMs: (used.user + used.system) / 1000 };
}
(async () => {
  let db;
  try {
    db = openState([common], filename);
    // Keep WAL output for measurement instead of allowing checkpoint reuse to hide writes.
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const initial = disk();
    const ctx = { db, config: { server: { id: guildId } } };
    const messages = await measure(() => {
      for (let index = 0; index < count; index++) {
        assert.equal(activity.record(ctx, guildId, 'messages', 1, now + index, `message:${1400000000000000000n + BigInt(index)}`), true);
      }
    });
    const afterMessages = disk();
    const replay = await measure(() => {
      for (let index = 0; index < count; index++) {
        assert.equal(activity.record(ctx, guildId, 'messages', 1, now + index, `message:${1400000000000000000n + BigInt(index)}`), false);
      }
    });
    const afterReplay = disk();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const persistedMessages = disk();
    const expiry = await measure(() => {
      for (let index = 0; index < 200; index++) db.prepare('DELETE FROM sm_activity_seen WHERE guild=? AND created<?').run(guildId, now - 3 * 86400000);
    });
    const channel = { id: '100000000000000002', guildId, type: ChannelType.GuildVoice, nsfw: false,
      permissionsFor: () => new PermissionsBitField([P.ViewChannel, P.Connect]), permissionOverwrites: { cache: new Map() } };
    const guild = { id: guildId, roles: { everyone: { id: guildId } }, channels: { fetch: async () => channel }, voiceStates: { cache: new Map() } };
    for (let index = 0; index < 20; index++) {
      const id = String(100000000000000100n + BigInt(index));
      guild.voiceStates.cache.set(id, { id, guild, member: { user: { bot: false } }, channelId: channel.id });
    }
    const client = { guilds: { fetch: async () => guild } };
    await activity.ready(guild, ctx, now);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const beforeVoice = disk();
    const voice = await measure(async () => {
      for (let index = 1; index <= 30; index++) await activity.tick(client, ctx, now + index * 60000);
    });
    const afterVoice = disk();
    assert.equal(db.prepare("SELECT value FROM sm_totals WHERE guild=? AND metric='messages'").get(guildId).value, count);
    assert.equal(db.prepare("SELECT value FROM sm_totals WHERE guild=? AND metric='voice_minutes'").get(guildId).value, 600);
    console.log(JSON.stringify({ root, count, synchronous: db.prepare('PRAGMA synchronous').get(), messages, replay, expiry, voice, initial, afterMessages, afterReplay, persistedMessages, beforeVoice, afterVoice,
      messageWalBytes: afterMessages.wal, voiceWalBytes: afterVoice.wal,
      expiryPlan: db.prepare('EXPLAIN QUERY PLAN DELETE FROM sm_activity_seen WHERE guild=? AND created<?').all(guildId, now - 3 * 86400000) }, null, 2));
  } finally { db?.close(); fs.rmSync(folder, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
