const { EmbedBuilder, Events, MessageFlags, PermissionFlagsBits: P } = require('discord.js');
const { publicChannel } = require('./server-management/common');
const { assertStaffAudience } = require('./administration/common');
const { interactionErrorMessage, replyPrivately } = require('./interaction-error');
const { handleMessage } = require('./general');

async function welcome(member, { config, db }) {
  const channel = member.guild.channels.cache.get(config.channel.welcome);
  if (config.role.member && !config.channel.verification) {
    try { await member.roles.add(config.role.member, 'New server member'); }
    catch (error) { logError('Welcome role', error); }
  }
  if (!channel?.isSendable()) return;
  const embed = new EmbedBuilder()
    .setColor(config.client.color)
    .setTitle(`Welcome to ${member.guild.name}`)
    .setThumbnail(member.displayAvatarURL())
    .setDescription(`<@${member.id}> joined. ${member.guild.memberCount} members.`);
  if (config.server.ip) embed.addFields({ name: 'Server address', value: config.server.ip });
  if (config.server.store) embed.addFields({ name: 'Store', value: config.server.store });
  if (config.channel.tickets) embed.addFields({ name: 'Support', value: `<#${config.channel.tickets}>` });
  if (config.channel.verification)
    embed.addFields({ name: 'Verification', value: `<#${config.channel.verification}>` });
  const card = require('./personalization').welcomeCard(db, member);
  if (card) embed.setImage('attachment://welcome.png');
  await channel.send({ embeds: [embed], ...(card ? { files: [card] } : {}) });
}

function messageText(message) {
  return (message.content || (message.attachments.size ? '[Attachment]' : '[Content unavailable]')).slice(
    0,
    1024,
  );
}

async function auditDestination(guild, channelId, { config, db }) {
  if (!config.channel.logs || !channelId || channelId === config.channel.logs) return;
  if (db?.prepare('SELECT 1 FROM ticket_panel_channels WHERE guild_id=? AND channel_id=?').get(guild.id, channelId)) return;
  const source = await guild.channels.fetch(channelId, { force: true });
  if (!source || (config.category?.tickets && source.parentId === config.category.tickets) || !publicChannel(source, guild)) return;
  const log = await guild.channels.fetch(config.channel.logs, { force: true });
  if (!log?.isSendable() || log.guildId !== guild.id) return;
  await assertStaffAudience(guild, log, guild.members.me.id, [config.role?.support], [
    P.Administrator, P.MoveMembers, P.ManageGuild, P.ModerateMembers, P.BanMembers, P.KickMembers,
  ]);
  return log;
}

async function audit(before, after, context) {
  const { config } = context;
  if (!before.author || before.author.bot || before.channelId === config.channel.logs) return;
  if (after && before.content === after.content) return;
  const channel = await auditDestination(before.guild, before.channelId, context);
  if (!channel) return;
  const embed = new EmbedBuilder()
    .setColor(config.client.color)
    .setTitle(after ? 'Message edited' : 'Message deleted')
    .addFields(
      { name: 'Member', value: `${before.author.tag} (${before.author.id})` },
      { name: 'Channel', value: `<#${before.channelId}>` },
      { name: after ? 'Before' : 'Content', value: messageText(before) },
    )
    .setTimestamp();
  if (after) embed.addFields({ name: 'After', value: messageText(after) });
  await channel.send({ embeds: [embed] });
}

function logError(event, error) {
  // Discord HTTP errors may carry request bodies or interaction tokens.
  console.error(`${event} failed (${error?.code ?? error?.name ?? 'unknown error'}).`);
}

async function handleInteraction(i, context) {
  const { commands, features, config } = context;
  const messageAction = i.isMessageContextMenuCommand?.();
  if (!messageAction && !i.isChatInputCommand() && !i.isMessageComponent() && !i.isModalSubmit()) return;
  try {
    if (!i.inCachedGuild() || i.guildId !== config.server.id) {
      return await i.reply({
        content: 'Use Zetacord in its configured server.',
        flags: MessageFlags.Ephemeral,
      });
    }
    if (i.isChatInputCommand() || messageAction) {
      const registry = messageAction ? context.messageActions : commands;
      const command = registry?.get(i.commandName);
      if (command) return await command.execute(i, context);
    } else {
      for (const feature of features) {
        if (feature.component && (await feature.component(i, context))) return;
      }
    }
    await i.reply({
      content: 'This command or control is out of date. Open /help.',
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    const message = interactionErrorMessage(error);
    if (!error?.expose || message !== error.message) logError('Interaction', error);
    return replyPrivately(i, message);
  }
}

function attach(client, context) {
  const { config, features } = context;
  const home = (id) => id === config.server.id;
  const cleanups = [];
  const active = new Set();
  let closed = false;
  let initialized = false;
  function track(label, fn) {
    if (closed) return;
    const job = Promise.resolve()
      .then(fn)
      .catch((e) => logError(label, e));
    active.add(job);
    job.finally(() => active.delete(job));
  }
  function on(event, fn) {
    client.on(event, (...args) => track(event, () => fn(...args)));
  }
  // The feature catalog is fixed at attach time. Preserve hook order and
  // never dispatch a text command a second time as a message observer.
  const subscribers = new Map();
  function handlers(hook) {
    if (!subscribers.has(hook)) subscribers.set(hook, features.filter(feature =>
      feature[hook] && !(hook === 'message' && feature.textCommand)));
    return subscribers.get(hook);
  }
  async function run(hook, args, stopOnHandled = false) {
    for (const feature of handlers(hook)) {
      try {
        const result = await feature[hook](...args, context);
        if (stopOnHandled && result === true) return true;
      } catch (error) {
        logError(hook, error);
        if (stopOnHandled && feature.failClosed?.includes(hook)) return true;
      }
    }
    return false;
  }
  const ticking = new Set();
  async function tick() {
    if (closed) return;
    await Promise.all(
      handlers('tick').map(async (feature) => {
        if (ticking.has(feature)) return;
        ticking.add(feature);
        try {
          await feature.tick(client, context, Date.now());
        } catch (error) {
          logError('Scheduled action', error);
        } finally {
          ticking.delete(feature);
        }
      }),
    );
  }
  on(Events.Error, (e) => logError('Client', e));
  on(Events.ClientReady, async () => {
    if (initialized || closed) return;
    initialized = true;
    client.user.setPresence({ activities: [{ name: config.server.ip || '/help' }] });
    console.log(`Zetacord connected as ${client.user.tag}.`);
    for (const feature of features) {
      try {
        if (closed) break;
        const resource = await feature.ready?.(client, context);
        if (resource?.stop) cleanups.push(() => resource.stop());
      } catch (error) {
        if (error?.startupMessage) console.error(error.startupMessage);
        else logError('Startup', error);
      }
    }
    if (!closed) {
      const timer = setInterval(() => track('Scheduled actions', tick), 30_000);
      timer.unref();
      cleanups.push(() => clearInterval(timer));
      await tick();
    }
  });
  let suspended = false;
  const shardMatches = (id) => client.guilds.cache.get(config.server.id)?.shardId === id;
  async function suspend() {
    if (!initialized || suspended) return;
    suspended = true;
    await run('suspend', []);
  }
  async function resume() {
    if (!suspended) return;
    suspended = false;
    await run('resume', [client]);
  }
  on(Events.ShardDisconnect, (_, id) => shardMatches(id) && suspend());
  on(Events.ShardReconnecting, (id) => shardMatches(id) && suspend());
  on(Events.ShardResume, (id) => shardMatches(id) && resume());
  on(Events.ShardReady, (id) => shardMatches(id) && resume());
  on(Events.GuildUnavailable, (guild) => home(guild.id) && suspend());
  on(Events.GuildAvailable, (guild) => home(guild.id) && resume());
  on(
    Events.AutoModerationActionExecution,
    (event) => home(event.guild?.id) && run('autoModerationActionExecution', [event]),
  );
  on(Events.InteractionCreate, (i) => handleInteraction(i, context));
  on(Events.MessageCreate, async (m) => {
    if (!home(m.guildId) || m.author.bot || m.webhookId) return;
    if (await run('filterMessage', [m], true)) return;
    await Promise.all([
      run('message', [m]),
      (async () => {
        if (!(await run('textCommand', [m], true))) await handleMessage(m, context);
      })(),
    ]);
  });
  on(Events.GuildMemberAdd, async (m) => {
    if (home(m.guild.id) && !(await run('memberAdd', [m], true))) await welcome(m, context);
  });
  on(Events.GuildMemberRemove, (m) => home(m.guild.id) && run('memberRemove', [m]));
  on(Events.GuildMemberUpdate, (a, b) => home(b.guild.id) && run('memberUpdate', [a, b]));
  on(
    Events.GuildAuditLogEntryCreate,
    (entry, guild) => home(guild.id) && run('auditLogEntryCreate', [entry, guild]),
  );
  on(Events.InviteCreate, (invite) => home(invite.guild?.id) && run('inviteCreate', [invite]));
  for (const event of [
    Events.ChannelCreate,
    Events.ChannelUpdate,
    Events.ChannelDelete,
    Events.GuildRoleCreate,
    Events.GuildRoleUpdate,
    Events.GuildRoleDelete,
  ]) {
    on(event, (...args) => {
      const subject = args.at(-1);
      if (home(subject.guild?.id)) return run('serverEvent', [event, subject]);
    });
  }
  on(Events.VoiceStateUpdate, (a, b) => home(b.guild.id) && run('voiceStateUpdate', [a, b]));
  on(Events.MessageDelete, async (m) => {
    if (home(m.guildId)) {
      await run('messageDelete', [m]);
      await audit(m, null, context);
    }
  });
  on(Events.MessageBulkDelete, async (messages, source) => {
    if (!home(source?.guildId) || !messages.size) return;
    const channel = await auditDestination(source.guild, source.id, context);
    if (channel) await channel.send({ content: `${messages.size} messages deleted in <#${source.id}>.`, allowedMentions: { parse: [] } });
  });
  on(Events.MessageUpdate, async (m, n) => {
    if (home(m.guildId)) {
      await run('messageUpdate', [m, n]);
      await audit(m, n, context);
    }
  });
  async function reaction(hook, r, u) {
    if (!home(r.message.guildId) || u.bot) return;
    // Fetch the message first. A removed reaction can have no remaining users.
    if (r.message.partial) await r.message.fetch();
    if (hook === 'reaction' && r.partial) r = await r.fetch();
    if (u.partial) u = await u.fetch();
    if (!u.bot) await run(hook, [r, u]);
  }
  on(Events.MessageReactionAdd, (r, u) => reaction('reaction', r, u));
  on(Events.MessageReactionRemove, (r, u) => reaction('reactionRemove', r, u));
  return async () => {
    closed = true;
    await Promise.allSettled([...active]);
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => Promise.resolve().then(cleanup)));
  };
}

module.exports = { attach, handleInteraction, welcome, audit };
