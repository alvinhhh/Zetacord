const { EmbedBuilder, Events, MessageFlags } = require('discord.js');
const { handleMessage } = require('./general');

async function welcome(member, { config }) {
  const channel = member.guild.channels.cache.get(config.channel.welcome);
  if (config.role.member && !config.channel.verification) {
    await member.roles.add(config.role.member, 'New server member');
  }
  if (!channel?.isSendable()) return;
  const embed = new EmbedBuilder().setColor(config.client.color)
    .setTitle(`Welcome to ${member.guild.name}`).setThumbnail(member.displayAvatarURL())
    .setDescription(`<@${member.id}> joined. ${member.guild.memberCount} members.`);
  if (config.server.ip) embed.addFields({ name: 'Server address', value: config.server.ip });
  if (config.server.store) embed.addFields({ name: 'Store', value: config.server.store });
  if (config.channel.tickets) embed.addFields({ name: 'Support', value: `<#${config.channel.tickets}>` });
  if (config.channel.verification) embed.addFields({ name: 'Verification', value: `<#${config.channel.verification}>` });
  await channel.send({ embeds: [embed] });
}

function messageText(message) {
  return (message.content || (message.attachments.size ? '[Attachment]' : '[Content unavailable]')).slice(0, 1024);
}

async function audit(before, after, { config }) {
  if (!before.author || before.author.bot || before.channelId === config.channel.logs) return;
  if (after && before.content === after.content) return;
  const channel = before.guild.channels.cache.get(config.channel.logs);
  if (!channel?.isSendable()) return;
  const embed = new EmbedBuilder().setColor(config.client.color).setTitle(after ? 'Message edited' : 'Message deleted')
    .addFields({ name: 'Member', value: `${before.author.tag} (${before.author.id})` },
      { name: 'Channel', value: `<#${before.channelId}>` },
      { name: after ? 'Before' : 'Content', value: messageText(before) }).setTimestamp();
  if (after) embed.addFields({ name: 'After', value: messageText(after) });
  await channel.send({ embeds: [embed] });
}

function logError(event, error) {
  // Discord HTTP errors may carry request bodies or interaction tokens.
  console.error(`${event} failed (${error?.code ?? error?.name ?? 'unknown error'}).`);
}

async function handleInteraction(i, context) {
  const { commands, features, config } = context;
  if (!i.isChatInputCommand() && !i.isMessageComponent() && !i.isModalSubmit()) return;
  try {
    if (!i.inCachedGuild() || i.guildId !== config.server.id) {
      return await i.reply({ content: 'Use Zetacord in its configured server.', flags: MessageFlags.Ephemeral });
    }
    if (i.isChatInputCommand()) {
      const command = commands.get(i.commandName);
      if (command) return await command.execute(i, context);
    } else {
      for (const feature of features) {
        if (feature.component && await feature.component(i, context)) return;
      }
    }
    await i.reply({ content: 'This command or control is out of date. Open /help.', flags: MessageFlags.Ephemeral });
  } catch (error) {
    if (!error.expose) logError('Interaction', error);
    let content = 'Zetacord could not finish this action. Check the current state before trying again.';
    if (error.code === 50013 || error.code === 50001) content = 'Zetacord lacks access. Check its channel permissions and role position.';
    if (error.code === 50007) content = 'Discord could not deliver the direct message.';
    if (error.expose === true) content = error.message;
    const payload = { content, flags: MessageFlags.Ephemeral };
    if (i.deferred && !i.replied && i.ephemeral) return i.editReply({ content });
    if (i.replied || i.deferred) return i.followUp(payload);
    await i.reply(payload);
  }
}

function attach(client, context) {
  const { config, features } = context;
  const home = id => id === config.server.id;
  function on(event, fn) {
    client.on(event, (...args) => Promise.resolve().then(() => fn(...args)).catch(e => logError(event, e)));
  }
  on(Events.Error, e => logError('Client', e));
  on(Events.ClientReady, async () => {
    await client.user.setPresence({ activities: [{ name: config.server.ip || '/help' }] });
    console.log(`Zetacord connected as ${client.user.tag}.`);
    for (const feature of features) if (feature.ready) await feature.ready(client, context);
  });
  on(Events.InteractionCreate, i => handleInteraction(i, context));
  on(Events.MessageCreate, m => home(m.guildId) && handleMessage(m, context));
  on(Events.GuildMemberAdd, m => home(m.guild.id) && welcome(m, context));
  on(Events.MessageDelete, m => home(m.guildId) && audit(m, null, context));
  on(Events.MessageUpdate, (m, n) => home(m.guildId) && audit(m, n, context));
  on(Events.MessageReactionAdd, async (r, u) => {
    if (!home(r.message.guildId) || u.bot) return;
    if (r.partial) r = await r.fetch();
    if (r.message.partial) await r.message.fetch();
    if (u.partial) u = await u.fetch();
    if (u.bot) return;
    for (const feature of features) if (feature.reaction) await feature.reaction(r, u, context);
  });
}

module.exports = { attach, handleInteraction, welcome, audit };
