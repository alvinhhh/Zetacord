'use strict';

const { ModerationError, configuredGuild } = require('./core');

const LIMIT_PER_GUILD = 20;
const initialized = new WeakSet();
const deliveries = new WeakMap();
const sweeps = new WeakMap();

function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS moderation_case_outbox (
    id TEXT PRIMARY KEY, guild TEXT NOT NULL, subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL, payload TEXT NOT NULL, created INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
    CHECK(subject_kind IN ('member','channel')));
    CREATE INDEX IF NOT EXISTS moderation_case_outbox_due ON moderation_case_outbox(guild,next_attempt,created);
    CREATE INDEX IF NOT EXISTS moderation_case_outbox_subject ON moderation_case_outbox(guild,subject_kind,subject_id)`);
  initialized.add(db);
}

function subjectOf(record) {
  const valid = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
  if (!valid(record.serverID)) throw new ModerationError('The moderation case has no valid server.');
  if (record.userID != null) {
    if (!valid(record.userID)) throw new ModerationError('The moderation case has no valid member.');
    return { kind: 'member', id: record.userID };
  }
  if (!valid(record.channelID)) throw new ModerationError('The moderation case has no valid channel.');
  return { kind: 'channel', id: record.channelID };
}

function prepare(record) {
  subjectOf(record);
  const { Types } = require('mongoose');
  const id = record._id == null ? new Types.ObjectId().toHexString() : String(record._id);
  if (!/^[a-f0-9]{24}$/i.test(id)) throw new ModerationError('The moderation case has no valid record ID.');
  return { ...record, _id: id };
}

function enqueue(db, record) {
  const saved = prepare(record);
  const subject = subjectOf(saved);
  const id = saved._id;
  init(db);
  db.prepare(`INSERT INTO moderation_case_outbox
    (id,guild,subject_kind,subject_id,payload,created) VALUES (?,?,?,?,?,?)`)
    .run(id, record.serverID, subject.kind, subject.id, JSON.stringify(saved), Date.now());
  return { id, record: saved };
}

function activeDeliveries(db) {
  let active = deliveries.get(db);
  if (!active) { active = new Map(); deliveries.set(db, active); }
  return active;
}

function read(db, id) {
  return db.prepare('SELECT * FROM moderation_case_outbox WHERE id=?').get(id);
}

function retryLater(db, row) {
  const delay = Math.min(15 * 60_000, 5000 * (2 ** Math.min(row.attempts, 8)));
  db.prepare('UPDATE moderation_case_outbox SET attempts=attempts+1,next_attempt=? WHERE id=?')
    .run(Date.now() + delay, row.id);
}

function deliver(context, id, store) {
  const db = context.db;
  const active = activeDeliveries(db);
  if (active.has(id)) return active.get(id).promise;
  const row = read(db, id);
  if (!row) return Promise.resolve(null);
  const promise = (async () => {
    const record = JSON.parse(row.payload);
    if (record.createdAt) record.createdAt = new Date(record.createdAt);
    try {
      await store.append(record);
      db.prepare('DELETE FROM moderation_case_outbox WHERE id=?').run(id);
      return record;
    } catch (error) {
      try { retryLater(db, row); } catch {}
      throw error;
    }
  })();
  active.set(id, { row, promise });
  const remove = () => { if (active.get(id)?.promise === promise) active.delete(id); };
  promise.then(remove, remove);
  return promise;
}

async function flushPending(context, now) {
  const { db } = context;
  init(db);
  const guilds = [...(context.client?.guilds?.cache?.keys() || [])]
    .filter(id => configuredGuild(context.config, id));
  const candidates = guilds.flatMap(guild => db.prepare(`SELECT id,guild,subject_kind,subject_id
    FROM moderation_case_outbox WHERE guild=? AND next_attempt<=? ORDER BY created,id LIMIT ?`)
    .all(guild, now, LIMIT_PER_GUILD));
  if (!candidates.length) return { delivered: 0, failed: 0 };
  const { getStore } = require('./store');
  const store = await getStore(context);
  const { exclusive } = require('./service');
  const result = { delivered: 0, failed: 0 };
  for (const candidate of candidates) {
    await exclusive(`${candidate.subject_kind}:${candidate.guild}:${candidate.subject_id}`, async () => {
      const row = read(db, candidate.id);
      if (!row || row.next_attempt > now) return;
      try { if (await deliver(context, row.id, store)) result.delivered++; }
      catch { result.failed++; }
    });
  }
  return result;
}

function flush(context, { now = Date.now() } = {}) {
  if (!context.db) return Promise.resolve({ delivered: 0, failed: 0 });
  const previous = sweeps.get(context.db);
  if (previous) return previous;
  const promise = flushPending(context, now);
  sweeps.set(context.db, promise);
  const remove = () => { if (sweeps.get(context.db) === promise) sweeps.delete(context.db); };
  promise.then(remove, remove);
  return promise;
}

// The caller holds member:guild:user through this drain and the following history deletion.
async function flushMember(context, store, guildID, userID) {
  if (!context.db) return;
  subjectOf({ serverID: guildID, userID });
  const { db } = context;
  init(db);
  const active = [...activeDeliveries(db).values()].filter(({ row }) =>
    row.guild === guildID && row.subject_kind === 'member' && row.subject_id === userID);
  await Promise.all(active.map(({ promise }) => promise.catch(() => {})));
  while (true) {
    const row = db.prepare(`SELECT id FROM moderation_case_outbox
      WHERE guild=? AND subject_kind='member' AND subject_id=? ORDER BY created,id LIMIT 1`).get(guildID, userID);
    if (!row) return;
    await deliver(context, row.id, store);
  }
}

module.exports = { init, prepare, enqueue, deliver, flush, flushMember, LIMIT_PER_GUILD };
