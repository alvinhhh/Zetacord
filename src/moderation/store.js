'use strict';

const { ModerationError } = require('./core');

function schemas(mongoose) {
  const recovery = new mongoose.Schema({ roleID: String, roleBlocked: Boolean, timeoutUntil: Date }, { _id: false, minimize: false });
  // Keep the original field names and collection so existing records remain readable.
  const log = new mongoose.Schema({
    serverID: String, userID: String, userName: String, mod: String,
    type: String, reason: String, date: String, moderatorID: String,
    createdAt: Date, channelID: String, channelName: String, duration: Number,
  }, { collection: 'logs', bufferCommands: false });
  const punishment = new mongoose.Schema({
    _id: String, serverID: { type: String, required: true },
    userID: { type: String, required: true }, userName: String,
    kind: { type: String, enum: ['role', 'timeout'], required: true },
    roleID: String, expiresAt: { type: Date, required: true },
    state: { type: String, enum: ['pending', 'active'], required: true },
    moderatorID: String, createdAt: Date, expiryLogID: mongoose.Schema.Types.ObjectId,
    recovery: { type: recovery, default: undefined },
  }, { collection: 'moderation_punishments', bufferCommands: false, minimize: false });
  // Expiry is processed explicitly; a TTL index would remove records before unmuting.
  punishment.index({ serverID: 1, expiresAt: 1 });
  const lock = new mongoose.Schema({
    _id: String, serverID: String, channelID: String,
    previous: { type: mongoose.Schema.Types.Mixed, required: true }, createdAt: Date,
  }, { collection: 'moderation_locks', bufferCommands: false });
  return { log, punishment, lock };
}

function createStore(connection, mongoose) {
  const definitions = schemas(mongoose);
  const Log = connection.models.ZetacordLog || connection.model('ZetacordLog', definitions.log);
  const Punishment = connection.models.ZetacordPunishment || connection.model('ZetacordPunishment', definitions.punishment);
  const Lock = connection.models.ZetacordLock || connection.model('ZetacordLock', definitions.lock);
  const key = (guildID, userID) => `${guildID}:${userID}`;
  const muteFilter = record => ({
    _id: key(record.serverID, record.userID), serverID: record.serverID, userID: record.userID,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt ?? { $exists: false },
  });
  return {
    available: () => connection.readyState === 1,
    append: record => record._id
      ? Log.findOneAndUpdate({ _id: record._id, serverID: record.serverID,
        ...(record.userID ? { userID: record.userID } : { channelID: record.channelID }) },
      { $setOnInsert: record }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: false }).lean().exec()
      : Log.create(record),
    getMuteExpiry: record => record.expiryLogID
      ? Log.findOne({ _id: record.expiryLogID, serverID: record.serverID, userID: record.userID }).lean().exec()
      : Promise.resolve(null),
    async appendMuteExpiry(mute, record) {
      const filter = muteFilter(mute);
      // Allocate at expiry time to preserve the existing ObjectId history order.
      // Persist the ID first so a lost acknowledgement or failed cleanup can retry.
      const saved = await Punishment.findOneAndUpdate({ ...filter, expiryLogID: null },
        { $set: { expiryLogID: new mongoose.Types.ObjectId() } }, { returnDocument: 'after' }).lean().exec()
        || await Punishment.findOne(filter).lean().exec();
      if (!saved?.expiryLogID) throw new Error('The saved mute changed before its expiry could be recorded.');
      return Log.findOneAndUpdate({ _id: saved.expiryLogID, serverID: mute.serverID, userID: mute.userID }, { $setOnInsert: record },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: false }).lean().exec();
    },
    async history(serverID, userID, page, size) {
      const filter = { serverID, userID };
      const [records, count] = await Promise.all([
        Log.find(filter).sort({ _id: -1 }).skip((page - 1) * size).limit(size).lean().exec(),
        Log.countDocuments(filter).exec(),
      ]);
      return { records, count };
    },
    async clearHistory(serverID, userID) {
      const result = await Log.deleteMany({ serverID, userID }).exec();
      return result.deletedCount;
    },
    getMute: (guildID, userID) => Punishment.findOne({ _id: key(guildID, userID), serverID: guildID, userID }).lean().exec(),
    createMute: record => Punishment.create({ ...record, _id: key(record.serverID, record.userID), state: 'pending' }),
    activateMute: (guildID, userID) => Punishment.updateOne({ _id: key(guildID, userID), serverID: guildID }, { $set: { state: 'active' } }).exec(),
    async setMuteRecovery(current, recovery) {
      const result = await Punishment.updateOne(muteFilter(current), { $set: { recovery } }).exec();
      if (result.matchedCount !== 1) throw new ModerationError('The saved mute changed. Check its current state before retrying.');
    },
    removeMute: (guildID, userID, current) => Punishment.deleteOne(current
      ? muteFilter(current) : { _id: key(guildID, userID), serverID: guildID }).exec(),
    dueMutes: (guildIDs, now) => Punishment.find({ serverID: { $in: guildIDs }, expiresAt: { $lte: now } }).sort({ expiresAt: 1 }).lean().exec(),
    getLock: (guildID, channelID) => Lock.findOne({ _id: key(guildID, channelID), serverID: guildID }).lean().exec(),
    createLock: record => Lock.create({ ...record, _id: key(record.serverID, record.channelID) }),
    removeLock: (guildID, channelID) => Lock.deleteOne({ _id: key(guildID, channelID), serverID: guildID }).exec(),
    close: () => connection.close(),
  };
}

const stores = new WeakMap();

async function getStore(context) {
  if (context.moderationStore) return context.moderationStore;
  if (!context.config?.client?.database) {
    throw new ModerationError('Configure client.database to store moderation history and mute deadlines.');
  }
  const owner = context.client || context;
  let promise = stores.get(owner);
  if (!promise) {
    promise = (async () => {
      const mongoose = require('mongoose');
      const connection = mongoose.createConnection(context.config.client.database, {
        serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
        bufferCommands: false, autoIndex: false,
      });
      // Do not print driver errors: they can contain connection credentials.
      connection.on('error', () => {});
      try {
        await connection.asPromise();
        return createStore(connection, mongoose);
      } catch {
        await connection.close().catch(() => {});
        throw new ModerationError('The moderation database is unavailable. Try again after the connection is restored.');
      }
    })();
    stores.set(owner, promise);
    promise.catch(() => stores.delete(owner));
  }
  const store = await promise;
  if (!store.available()) throw new ModerationError('The moderation database is unavailable. Try again after the connection is restored.');
  return store;
}

async function closeStore(context) {
  const owner = context.client || context;
  const promise = stores.get(owner);
  if (!promise) return;
  stores.delete(owner);
  const store = await promise.catch(() => null);
  await store?.close();
}

module.exports = { getStore, closeStore, createStore, schemas };
