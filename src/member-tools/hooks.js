const { metric, counterName } = require('./counters');
const { PermissionFlagsBits: P, ChannelType, EmbedBuilder } = require('discord.js');
const { init, runtime, locked, cooldown, home, quiet } = require('./store');
const { freshChannel, freshMember, has, publicText, canRead, staffDestination } = require('./access');
const { clean, clip, relative, when } = require('../engagement/display');
const { statement, revision } = require('../sql');

const highlightSnapshots = new WeakMap();
const highlightSql = 'SELECT user_id,keyword FROM mt_highlights WHERE guild_id=?';

const matchOrder = entry => entry.recipients[entry.index].order;
function insertMatch(heap, recipients) {
  const entry = { recipients, index: 0 };
  let at = heap.length;
  heap.push(entry);
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (matchOrder(heap[parent]) <= matchOrder(entry)) break;
    heap[at] = heap[parent];
    at = parent;
  }
  heap[at] = entry;
}

function takeMatch(heap) {
  const first = heap[0], row = first.recipients[first.index++];
  if (first.index === first.recipients.length) {
    const last = heap.pop();
    if (heap.length) heap[0] = last;
  }
  if (!heap.length) return row;
  const entry = heap[0];
  let at = 0;
  while (at * 2 + 1 < heap.length) {
    let child = at * 2 + 1;
    if (child + 1 < heap.length && matchOrder(heap[child + 1]) < matchOrder(heap[child])) child++;
    if (matchOrder(entry) <= matchOrder(heap[child])) break;
    heap[at] = heap[child];
    at = child;
  }
  heap[at] = entry;
  return row;
}

function highlightUsers(db, guildId, authorId, content) {
  const tag = revision(db, 'mt_highlights');
  let state = highlightSnapshots.get(db);
  if (!state || state.guildId !== guildId || state.tag !== tag) {
    const rows = statement(db, `${highlightSql} LIMIT 50001`).all(guildId);
    const units = rows.reduce((total, row) => typeof row.user_id === 'string' && typeof row.keyword === 'string'
      ? total + row.user_id.length + row.keyword.length : Infinity, 0);
    // Bound retained state even for imported databases with unusually large keywords.
    const cacheable = rows.length <= 50000 && units <= 4 * 1024 * 1024;
    state = { guildId, tag, buckets: cacheable ? new Map() : null,
      query: cacheable ? null : db.prepare(highlightSql) };
    if (cacheable) {
      const patterns = new Map();
      for (let order = 0; order < rows.length; order++) {
        const row = rows[order];
        let pattern = patterns.get(row.keyword);
        if (!pattern) {
          pattern = { keyword: row.keyword, recipients: [] };
          patterns.set(row.keyword, pattern);
          // A short suffix also separates subscriptions with shared
          // prefixes such as project names, ticket IDs and release tags.
          const suffix = row.keyword.slice(-3);
          if (!state.buckets.has(suffix)) state.buckets.set(suffix, []);
          state.buckets.get(suffix).push(pattern);
        }
        pattern.recipients.push({ id: row.user_id, order });
      }
    }
    highlightSnapshots.set(db, state);
  }
  // Stream larger sets without dropping keywords or changing the recipient cap.
  if (!state.buckets) {
    const users = new Set();
    for (const row of state.query.iterate(guildId)) {
      if (row.user_id !== authorId && content.includes(row.keyword)) users.add(row.user_id);
      if (users.size === 20) break;
    }
    return users;
  }
  if (!state.buckets.size) return [];
  // Look up literal UTF-16 fragments without normalizing or splitting
  // surrogate pairs differently from String.includes. Visit a bucket once.
  const visited = new Set();
  const matches = [];
  function visit(key) {
    const bucket = state.buckets.get(key);
    if (!bucket || visited.has(bucket)) return;
    visited.add(bucket);
    for (const pattern of bucket) {
      if (content.includes(pattern.keyword)) insertMatch(matches, pattern.recipients);
    }
  }
  visit('');
  for (let n = 0; n < content.length && visited.size < state.buckets.size; n++) {
    visit(content[n]);
    if (n >= 1) visit(content.slice(n - 1, n + 1));
    if (n >= 2) visit(content.slice(n - 2, n + 1));
  }
  const users = new Set();
  while (matches.length && users.size < 20) {
    const { id } = takeMatch(matches);
    if (id !== authorId) users.add(id);
  }
  return users;
}

const messageUrl = (guildId, channelId, id) => `https://discord.com/channels/${guildId}/${channelId}/${id}`;

async function message(m, context) {
  if (!home(context, m.guildId) || !m.guild || !m.author || m.author.bot || m.webhookId) return;
  const { db } = context;
  init(db);
  const now = Date.now();
  const wasAway = statement(db, 'SELECT 1 FROM mt_afk WHERE guild_id=? AND user_id=?').get(m.guildId, m.author.id)
    && statement(db, 'DELETE FROM mt_afk WHERE guild_id=? AND user_id=?').run(m.guildId, m.author.id).changes;
  const notes = [];
  if (wasAway) notes.push('Your away status was cleared.');
  for (const id of [...(m.mentions?.users?.keys() || [])].slice(0, 5)) {
    if (id === m.author.id) continue;
    const away = statement(db, 'SELECT reason,since_ms FROM mt_afk WHERE guild_id=? AND user_id=?').get(m.guildId, id);
    if (away && cooldown(db, `afk:${m.guildId}:${m.channelId}:${id}`, now, 60000)) {
      const reason = away.reason === 'Away' ? '' : ` · ${clean(away.reason, 300)}`;
      notes.push(`<@${id}> · **Away** since ${relative(away.since_ms)}${reason}`);
    }
  }
  if (notes.length) {
    try { await m.reply({ content: notes.join('\n'), allowedMentions: quiet }); } catch { /* Alerts can still be delivered if a channel reply fails. */ }
  }
  if (!m.content) return;
  const content = m.content.toLocaleLowerCase('en-US');
  const users = highlightUsers(db, m.guildId, m.author.id, content);
  for (const id of users) {
    if (!cooldown(db, `highlight:${m.guildId}:${id}`, now, 60000)) continue;
    // Fetch again for each recipient, immediately before sending. Never copy the source text.
    const channel = await freshChannel(m.guild, m.channelId);
    const member = await freshMember(m.guild, id);
    if (!channel || !member || member.user.bot || !await canRead(channel, member)) continue;
    // A concurrent /highlight clear must withdraw consent even while permission requests are in flight.
    const active = statement(db, 'SELECT keyword FROM mt_highlights WHERE guild_id=? AND user_id=?').all(m.guildId, id);
    if (!active.some(r => content.includes(r.keyword))) continue;
    try {
      await member.user.send({ content: `**Keyword alert** · <${messageUrl(m.guildId, m.channelId, m.id)}>`, allowedMentions: quiet });
    } catch { /* Closed DMs are not retried. */ }
  }
}

async function removeStar(row, guild, db) {
  const board = await freshChannel(guild, row.board_channel_id);
  if (!board) return; // Unknown access is not proof the channel was deleted; keep a cleanup record.
  try {
    await board.messages.delete(row.board_message_id);
    db.prepare('DELETE FROM mt_stars WHERE guild_id=? AND source_id=?').run(row.guild_id, row.source_id);
  } catch (error) {
    if (error.code === 10008) db.prepare('DELETE FROM mt_stars WHERE guild_id=? AND source_id=?').run(row.guild_id, row.source_id);
  }
}

async function humanStars(sourceMessage) {
  const reaction = sourceMessage.reactions.cache.get('⭐');
  if (!reaction) return 0;
  const current = await reaction.fetch();
  const voters = await current.users.fetch({ limit: 100 });
  return [...voters.values()].filter(u => !u.bot && u.id !== sourceMessage.author.id).length;
}

async function updateStar(r, user, context) {
  if (user?.bot || r.emoji?.name !== '⭐' || r.emoji.id || !home(context, r.message?.guildId)) return;
  const { db } = context;
  init(db);
  const guild = r.message.guild;
  if (!guild) return;
  return locked(db, `star:${guild.id}:${r.message.id}`, async () => {
    const existing = db.prepare('SELECT * FROM mt_stars WHERE guild_id=? AND source_id=?').get(guild.id, r.message.id);
    const config = db.prepare('SELECT * FROM mt_starboards WHERE guild_id=?').get(guild.id);
    const source = await freshChannel(guild, r.message.channelId);
    const board = config && await freshChannel(guild, config.channel_id);
    const bot = await freshMember(guild, r.client?.user?.id || r.message.client.user.id);
    if (!config || !publicText(source) || !publicText(board) || source.id === board.id
      || !has(source, bot, P.ViewChannel, P.ReadMessageHistory)
      || !has(board, bot, P.ViewChannel, P.SendMessages, P.ReadMessageHistory)
      || (existing && existing.board_channel_id !== board.id)) {
      if (existing) await removeStar(existing, guild, db);
      return;
    }
    let sourceMessage;
    try { sourceMessage = await source.messages.fetch(r.message.id); }
    catch (error) { if (existing && error.code === 10008) await removeStar(existing, guild, db); return; }
    if (!sourceMessage.author || sourceMessage.author.bot || sourceMessage.webhookId) {
      if (existing) await removeStar(existing, guild, db);
      return;
    }
    let stars;
    try { stars = await humanStars(sourceMessage); } catch { return; }
    if (stars < config.threshold) { if (existing) await removeStar(existing, guild, db); return; }
    const payload = { content: `⭐ **${stars}${stars === 100 ? '+' : ''}** stars · <${messageUrl(guild.id, source.id, sourceMessage.id)}>`, allowedMentions: quiet };
    if (existing) {
      try { await board.messages.edit(existing.board_message_id, payload); }
      catch (error) {
        if (error.code === 10008) db.prepare('DELETE FROM mt_stars WHERE guild_id=? AND source_id=?').run(guild.id, sourceMessage.id);
        else throw error;
      }
    } else {
      // Re-read policy after asynchronous fetches; an admin may have disabled the feature.
      const active = db.prepare('SELECT * FROM mt_starboards WHERE guild_id=?').get(guild.id);
      if (!active || active.channel_id !== config.channel_id || active.threshold !== config.threshold) return;
      const sent = await board.send(payload);
      db.prepare('INSERT INTO mt_stars VALUES(?,?,?,?,?)').run(guild.id, sourceMessage.id, source.id, board.id, sent.id);
    }
  });
}

const reaction = updateStar;
const reactionRemove = updateStar;

async function ownedRoom(guild, row, db) {
  try {
    const channel = await guild.channels.fetch(row.channel_id, { force: true });
    if (channel) return { channel, missing: false };
  } catch (error) {
    if (error.code !== 10003) return { channel: null, missing: false };
  }
  db.prepare('DELETE FROM mt_voice_rooms WHERE guild_id=? AND channel_id=?').run(guild.id, row.channel_id);
  return { channel: null, missing: true };
}

async function cleanRoom(guild, row, context, now) {
  const { db } = context;
  if (now - row.created_ms < 30000) return;
  const { channel } = await ownedRoom(guild, row, db);
  if (!channel) return;
  if (channel.type !== ChannelType.GuildVoice) return;
  if (channel.members.size || guild.voiceStates.cache.some(s => s.channelId === channel.id)) return;
  const lobby = db.prepare('SELECT lobby_id FROM mt_voice_config WHERE guild_id=?').get(guild.id);
  if (channel.id === row.lobby_id || channel.id === lobby?.lobby_id) return;
  const bot = await freshMember(guild, guild.client.user.id);
  if (!has(channel, bot, P.ViewChannel, P.ManageChannels)) return;
  try {
    await channel.delete('Empty temporary voice room');
    db.prepare('DELETE FROM mt_voice_rooms WHERE guild_id=? AND channel_id=?').run(guild.id, channel.id);
  } catch (error) {
    if (error.code === 10003) db.prepare('DELETE FROM mt_voice_rooms WHERE guild_id=? AND channel_id=?').run(guild.id, channel.id);
  }
}

async function voiceStateUpdate(oldState, newState, context) {
  const guild = newState.guild;
  if (!home(context, guild?.id) || oldState.channelId === newState.channelId) return;
  const { db } = context;
  init(db);
  return locked(db, `voice:${guild.id}`, async () => {
    const config = db.prepare('SELECT * FROM mt_voice_config WHERE guild_id=?').get(guild.id);
    if (config && newState.channelId === config.lobby_id && !newState.member?.user.bot) {
      const bot = await freshMember(guild, guild.client.user.id);
      const member = await freshMember(guild, newState.id);
      const lobby = await freshChannel(guild, config.lobby_id);
      if (!member || member.user.bot || member.voice.channelId !== config.lobby_id || lobby?.type !== ChannelType.GuildVoice
        || !has(lobby, bot, P.ViewChannel, P.ManageChannels, P.MoveMembers, P.Connect)
        || !has(lobby, member, P.ViewChannel, P.Connect)) return;
      const row = db.prepare('SELECT * FROM mt_voice_rooms WHERE guild_id=? AND owner_id=?').get(guild.id, member.id);
      const owned = row && await ownedRoom(guild, row, db);
      let room = owned?.channel;
      // Missing access is not permission to create a replacement or discard ownership records.
      if (row && !room && !owned.missing) return;
      if (room && room.type !== ChannelType.GuildVoice) return;
      if (!room) {
        if (db.prepare('SELECT count(*) AS n FROM mt_voice_rooms WHERE guild_id=?').get(guild.id).n >= 25) return;
        if (!cooldown(db, `voice-create:${guild.id}:${member.id}`, Date.now(), 60000)) return;
        room = await guild.channels.create({
          name: `${clip(member.displayName.replace(/[\r\n]/g, ' '), 70)} room`, type: ChannelType.GuildVoice,
          parent: lobby.parentId, userLimit: config.user_limit,
          permissionOverwrites: [...lobby.permissionOverwrites.cache.values()].map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield })),
          reason: 'Temporary voice room',
        });
        db.prepare('INSERT INTO mt_voice_rooms VALUES(?,?,?,?,?)').run(guild.id, member.id, room.id, lobby.id, Date.now());
      }
      // Reused rooms retain their original permissions. Never overwrite them to grant access.
      if (has(room, member, P.ViewChannel, P.Connect) && has(room, bot, P.ViewChannel, P.MoveMembers, P.Connect)
        && member.voice.channelId === config.lobby_id) {
        await member.voice.setChannel(room, 'Move from temporary-room lobby');
      }
    }
    const rows = db.prepare('SELECT * FROM mt_voice_rooms WHERE guild_id=?').all(guild.id);
    for (const row of rows) await cleanRoom(guild, row, context, Date.now());
  });
}

async function deliverReminders(client, context, now) {
  const { db } = context;
  const guildId = context.config.server.id;
  db.prepare("UPDATE mt_reminders SET state='pending' WHERE guild_id=? AND state='sending' AND lease_ms<?").run(guildId, now - 300000);
  const rows = db.prepare("SELECT * FROM mt_reminders WHERE guild_id=? AND state='pending' AND due_ms<=? ORDER BY due_ms LIMIT 25").all(guildId, now);
  for (const row of rows) {
    if (row.attempts >= 5) {
      db.prepare("UPDATE mt_reminders SET state='failed' WHERE id=? AND state='pending'").run(row.id);
      continue;
    }
    if (!db.prepare("UPDATE mt_reminders SET state='sending',lease_ms=?,attempts=attempts+1 WHERE id=? AND state='pending'").run(now, row.id).changes) continue;
    try {
      const user = await client.users.fetch(row.user_id);
      const headline = `**Reminder #${row.id}** · ${when(row.due_ms)}`;
      const body = clean(row.body, Infinity, true) || '…';
      const content = `${headline}\n${body}`;
      await user.send({ ...(content.length <= 2000 ? { content } :
        { content: headline, embeds: [{ description: body }] }), allowedMentions: quiet });
      db.prepare("UPDATE mt_reminders SET state='sent',body='' WHERE id=?").run(row.id);
    } catch (error) {
      const permanent = [50007, 10013].includes(error.code) || row.attempts >= 4;
      db.prepare('UPDATE mt_reminders SET state=?,due_ms=? WHERE id=?').run(permanent ? 'failed' : 'pending', now + 60000 * 2 ** row.attempts, row.id);
    }
  }
}

async function deliverForms(client, guild, context, now) {
  const { db } = context;
  db.prepare("UPDATE mt_submissions SET state='pending' WHERE guild_id=? AND state='sending' AND lease_ms<?").run(guild.id, now - 300000);
  const rows = db.prepare("SELECT * FROM mt_submissions WHERE guild_id=? AND state='pending' AND due_ms<=? ORDER BY id LIMIT 25").all(guild.id, now);
  for (const row of rows) {
    if (row.attempts >= 5) {
      db.prepare("UPDATE mt_submissions SET state='failed' WHERE id=? AND state='pending'").run(row.id);
      continue;
    }
    if (!db.prepare("UPDATE mt_submissions SET state='sending',lease_ms=?,attempts=attempts+1 WHERE id=? AND state='pending'").run(now, row.id).changes) continue;
    try {
      const active = db.prepare('SELECT channel_id FROM mt_forms WHERE id=? AND guild_id=?').get(row.form_id, guild.id);
      if (!active || active.channel_id !== row.channel_id) {
        db.prepare("UPDATE mt_submissions SET state='canceled',body='' WHERE id=?").run(row.id);
        continue;
      }
      const channel = await staffDestination(guild, row.channel_id, client.user.id);
      if (!channel) throw new Error('Staff destination unavailable');
      // A second check prevents form removal during the permission fetch from forwarding a response.
      const stillActive = db.prepare('SELECT channel_id FROM mt_forms WHERE id=? AND guild_id=?').get(row.form_id, guild.id);
      if (!stillActive || stillActive.channel_id !== row.channel_id) {
        db.prepare("UPDATE mt_submissions SET state='canceled',body='' WHERE id=?").run(row.id);
        continue;
      }
      await channel.send({ embeds: [new EmbedBuilder().setTitle(`Staff form · ${row.form_name}`).setColor(0x5865f2)
        .setDescription(clean(row.body, 4096, true) || '…')
        .addFields({ name: 'Member ID', value: row.user_id, inline: true }, { name: 'Submission', value: String(row.id), inline: true })
        .setTimestamp(new Date(row.created_ms))], allowedMentions: quiet });
      db.prepare("UPDATE mt_submissions SET state='sent',body='' WHERE id=?").run(row.id);
    } catch {
      db.prepare('UPDATE mt_submissions SET state=?,due_ms=? WHERE id=?').run(row.attempts >= 4 ? 'failed' : 'pending', now + 60000 * 2 ** row.attempts, row.id);
    }
  }
}

async function refreshCounters(guild, context, now) {
  const { db } = context;
  const counters = db.prepare('SELECT * FROM mt_counters WHERE guild_id=? AND updated_ms<=? ORDER BY updated_ms,kind LIMIT 4').all(guild.id, now - 600000);
  const snapshot={};
  for (const row of counters) {
    // Advance before the API call so failures do not trigger rapid rename retries.
    db.prepare('UPDATE mt_counters SET updated_ms=? WHERE guild_id=? AND kind=?').run(now, guild.id, row.kind);
    try {
      const channel = await freshChannel(guild, row.channel_id);
      const bot = await freshMember(guild, guild.client.user.id);
      if (channel?.type !== ChannelType.GuildVoice || !has(channel, bot, P.ViewChannel, P.ManageChannels)) continue;
      const style = db.prepare('SELECT * FROM mt_counter_styles WHERE guild_id=? AND kind=?').get(guild.id, row.kind);
      const source = db.prepare('SELECT source FROM mt_counter_sources WHERE guild_id=? AND kind=?').get(guild.id, row.kind);
      const kind = row.kind.split(':', 1)[0];
      const value = await metric(kind, guild, style?.role_id, snapshot, source?.source);
      const name = counterName(kind, value, style);
      const current = db.prepare('SELECT 1 FROM mt_counters WHERE guild_id=? AND kind=? AND channel_id=? AND updated_ms=?')
        .get(guild.id, row.kind, channel.id, now);
      if (current && name && channel.name !== name) await channel.setName(name, 'Server statistics counter');
    } catch { /* Retry at the next scheduled update, respecting Discord rename limits. */ }
  }
}

async function cleanStars(guild, context) {
  const { db } = context;
  const config = db.prepare('SELECT * FROM mt_starboards WHERE guild_id=?').get(guild.id);
  // Rotation prevents one inaccessible post from starving cleanup of all later posts.
  const state = runtime(db);
  const cursor = state.starCursor || 0;
  let rows = db.prepare('SELECT rowid AS cursor,* FROM mt_stars WHERE guild_id=? AND rowid>? ORDER BY rowid LIMIT 25').all(guild.id, cursor);
  if (!rows.length) rows = db.prepare('SELECT rowid AS cursor,* FROM mt_stars WHERE guild_id=? ORDER BY rowid LIMIT 25').all(guild.id);
  for (const row of rows) {
    await locked(db, `star:${guild.id}:${row.source_id}`, async () => {
      const source = await freshChannel(guild, row.source_channel_id);
      const board = config && await freshChannel(guild, config.channel_id);
      let remove = !config || row.board_channel_id !== config.channel_id || !publicText(source) || !publicText(board);
      if (!remove) {
        try {
          const original = await source.messages.fetch(row.source_id);
          remove = !original.author || original.author.bot || Boolean(original.webhookId);
          if (!remove) remove = await humanStars(original) < config.threshold;
        }
        catch (error) { remove = error.code === 10008; }
      }
      if (remove) await removeStar(row, guild, db);
    });
    state.starCursor = row.cursor;
  }
}

async function tick(client, context, now = Date.now()) {
  const { db } = context;
  if (!context.config?.server?.id) return;
  const state = runtime(db);
  if (state.ticking) return;
  state.ticking = true;
  try {
    await deliverReminders(client, context, now);
    const guild = client.guilds.cache.get(context.config.server.id);
    if (guild && guild.available !== false) {
      await deliverForms(client, guild, context, now);
      await refreshCounters(guild, context, now);
      if (!state.maintenanceMs || now - state.maintenanceMs >= 60000) {
        state.maintenanceMs = now;
        await cleanStars(guild, context);
        await locked(db, `voice:${guild.id}`, async () => {
          for (const row of db.prepare('SELECT * FROM mt_voice_rooms WHERE guild_id=?').all(guild.id)) await cleanRoom(guild, row, context, now);
        });
      }
    }
    const guildId = context.config.server.id;
    db.prepare('DELETE FROM mt_form_sessions WHERE guild_id=? AND expires_ms<?').run(guildId, now);
    db.prepare("DELETE FROM mt_reminders WHERE guild_id=? AND due_ms<? AND state IN ('sent','failed')").run(guildId, now - 30 * 86400000);
    db.prepare("DELETE FROM mt_submissions WHERE guild_id=? AND created_ms<? AND state IN ('sent','failed','canceled')").run(guildId, now - 30 * 86400000);
  } finally { state.ticking = false; }
}

module.exports = { message, reaction, reactionRemove, voiceStateUpdate, tick };
