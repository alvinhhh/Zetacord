const { statement } = require('./sql');
const { replyPrivately } = require('./interaction-error');
const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits: P, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { clean, number, relative, when, panel } = require('./engagement/display');
const store = require('./engagement/store');
const voiceXP = require('./engagement/voice');
const giveawayDraws = require('./engagement/giveaways');
const { selfRole } = require('./administration/common');

const privateReply = content => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const text = content => ({ content, allowedMentions: { parse: [] } });
const guildAllowed = (guild, context) => guild && (!context.config?.server?.id || context.config.server.id === guild.id);
const input = store.requireValue;
const units = (value, noun) => `${number(value)} ${noun}${value === 1 ? '' : 's'}`;
function staff(i, roles = false) {
  input(i.memberPermissions?.has(P.ManageGuild), 'You need Manage Server permission.');
  if (roles) input(i.memberPermissions?.has(P.ManageRoles), 'You also need Manage Roles permission.');
}
function mutate(i, context, action, fn) {
  return store.once(context.db, i.guildId, i.id, i.user.id, action, Date.now(), fn);
}
function target(i) { return i.options.getUser('member') || i.user; }
async function person(i, user) {
  input(!user.bot, 'Choose a person in this server.');
  try { return await i.guild.members.fetch(user.id); }
  catch (error) { if (error.code !== 10007) throw error; input(false, 'That member is not in this server.'); }
}
function board(context, rows, unit, empty) {
  const lines = rows.map((row, index) => {
    const level = unit === 'XP' ? ` · Level ${number(store.level(row.value))}` : '';
    const label = row.value === 1 && unit !== 'XP' ? unit.slice(0, -1) : unit;
    return `**#${index + 1}**  <@${row.user_id}> · **${number(row.value)}** ${label}${level}`;
  });
  const title = unit === 'XP' ? 'XP' : unit === 'points' ? 'Points' : 'Coin';
  return panel(context, `${title} leaderboard`, lines.join('\n') || empty);
}
function rates(db, guild) {
  const text = store.settings(db, guild);
  const voice = store.voiceSettings(db, guild);
  return [
    { name: 'Message XP', value: text.xp_enabled ? `${text.xp_amount} per eligible message · ${number(text.xp_cooldown / 1000)}s cooldown` : 'Off' },
    { name: 'Voice XP', value: voice.enabled ? `${voice.amount} per minute with another eligible enrolled member. No XP while deafened, suppressed or in the AFK channel.` : 'Off' },
  ];
}
function rankPanel(i, context, user) {
  const row = store.rank(context.db, i.guildId, user.id);
  const own = i.user.id === user.id;
  const { goal, remaining, percent, toCap } = store.progress(row);
  const next = toCap ? 'the XP cap' : `level ${number(row.level + 1)}`;
  const fields = [
    { name: 'Level', value: number(row.level), inline: true },
    { name: 'Total XP', value: number(row.xp), inline: true },
    { name: 'Server rank', value: row.opted_in ? `#${number(row.position)}` : 'Not enrolled', inline: true },
    remaining ? { name: `${number(remaining)} XP to ${next}`, value: `${percent}% complete · Target ${number(goal)} XP` } :
      { name: 'XP cap reached', value: `${number(goal)} XP` },
  ];
  if (own && !row.opted_in) fields.push({ name: 'Join the leaderboard', value: 'Use `/xp enroll` to earn XP where enabled. Check `/xp rules` for this server’s rates.' });
  if (own && row.opted_in && remaining) {
    const settings = store.settings(context.db, i.guildId);
    if (!settings.xp_enabled && !store.voiceSettings(context.db, i.guildId).enabled)
      fields.push({ name: 'Earning paused', value: 'Message and voice XP are off in this server.' });
    else if (settings.xp_enabled && row.last_xp != null && row.last_xp + settings.xp_cooldown > Date.now())
      fields.push({ name: 'Message cooldown', value: `Ends ${relative(row.last_xp + settings.xp_cooldown)}` });
  }
  return panel(context, 'XP rank', `<@${user.id}>`, fields);
}
function sub(command, name, description, options) {
  return command.addSubcommand(builder => { builder.setName(name).setDescription(description); options?.(builder); return builder; });
}
const userOption = builder => builder.addUserOption(o => o.setName('member').setDescription('Server member (default: you)'));
const idOption = builder => builder.addStringOption(o => o.setName('id').setDescription('Giveaway ID, message ID or message link').setRequired(true).setMaxLength(200));

const xp = new SlashCommandBuilder().setName('xp').setDescription('Server XP, ranks and level rewards').setDMPermission(false);
sub(xp, 'configure', 'Enable or disable message XP (Manage Server)', s => s
  .addBooleanOption(o => o.setName('enabled').setDescription('Enable message XP').setRequired(true))
  .addIntegerOption(o => o.setName('amount').setDescription('XP per eligible message (default 15)').setMinValue(1).setMaxValue(100))
  .addIntegerOption(o => o.setName('cooldown').setDescription('Cooldown in seconds (default 60)').setMinValue(15).setMaxValue(3600)));
sub(xp, 'enroll', 'Opt in to message and voice XP and the XP leaderboard');
sub(xp, 'withdraw', 'Stop earning XP and hide from the XP leaderboard');
sub(xp, 'rank', 'View XP, level and rank', userOption);
sub(xp, 'leaderboard', 'View the top ten XP totals');
sub(xp, 'reward', 'Set a safe reward role for a level (Manage Server and Roles)', s => s
  .addIntegerOption(o => o.setName('level').setDescription('Reward level').setMinValue(1).setMaxValue(3000).setRequired(true))
  .addRoleOption(o => o.setName('role').setDescription('Role to grant').setRequired(true)));
sub(xp, 'reward-remove', 'Remove a level reward (Manage Server)', s => s
  .addIntegerOption(o => o.setName('level').setDescription('Reward level').setMinValue(1).setMaxValue(3000).setRequired(true)));
sub(xp, 'rewards', 'List configured level rewards');
sub(xp, 'adjust', 'Add or remove enrolled member XP (Manage Server)', s => s
  .addUserOption(o => o.setName('member').setDescription('Enrolled server member').setRequired(true))
  .addIntegerOption(o => o.setName('amount').setDescription('Signed XP adjustment').setRequired(true).setMinValue(-store.MAX).setMaxValue(store.MAX)));
sub(xp, 'exclude', 'Exclude a role or channel from text and voice XP (Manage Server)', s => s
  .addBooleanOption(o => o.setName('enabled').setDescription('Exclude this role or channel').setRequired(true))
  .addRoleOption(o => o.setName('role').setDescription('Role to exclude; choose role or channel'))
  .addChannelOption(o => o.setName('channel').setDescription('Channel or category to exclude')));
sub(xp, 'multiplier', 'Set a role or channel XP multiplier (Manage Server)', s => s
  .addNumberOption(o => o.setName('factor').setDescription('0.1–10, up to two decimals; 1 removes multiplier').setRequired(true).setMinValue(0.1).setMaxValue(10))
  .addRoleOption(o => o.setName('role').setDescription('Role to multiply; choose role or channel'))
  .addChannelOption(o => o.setName('channel').setDescription('Channel or category to multiply')));
sub(xp, 'rules', 'List XP exclusions and multipliers', s => s
  .addIntegerOption(o => o.setName('page').setDescription('Page (10 rules per page)').setMinValue(1).setMaxValue(10)));
sub(xp, 'voice', 'Configure voice XP (Manage Server)', s => s
  .addBooleanOption(o => o.setName('enabled').setDescription('Enable voice XP for enrolled members').setRequired(true))
  .addIntegerOption(o => o.setName('amount').setDescription('XP per eligible minute (default 15)').setMinValue(1).setMaxValue(100)));

const points = new SlashCommandBuilder().setName('points').setDescription('Manual server points').setDMPermission(false);
sub(points, 'balance', 'View a member’s points', userOption);
sub(points, 'leaderboard', 'View the top ten point totals');
sub(points, 'adjust', 'Add or remove points (Manage Server)', s => s
  .addUserOption(o => o.setName('member').setDescription('Server member').setRequired(true))
  .addIntegerOption(o => o.setName('amount').setDescription('Signed amount to add or remove').setMinValue(-store.MAX).setMaxValue(store.MAX).setRequired(true)));

const economy = new SlashCommandBuilder().setName('economy').setDescription('Server coins and virtual items').setDMPermission(false);
sub(economy, 'balance', 'View a coin balance', userOption);
sub(economy, 'daily', 'Claim 100 coins every 24 hours');
sub(economy, 'work', 'Earn 20–50 coins every hour');
sub(economy, 'pay', 'Transfer coins to another server member', s => s
  .addUserOption(o => o.setName('member').setDescription('Recipient').setRequired(true))
  .addIntegerOption(o => o.setName('amount').setDescription('Coins to transfer').setRequired(true).setMinValue(1).setMaxValue(store.MAX)));
sub(economy, 'leaderboard', 'View the top ten coin balances');
sub(economy, 'shop', 'List available virtual items', s => s
  .addIntegerOption(o => o.setName('page').setDescription('Page (10 items per page)').setMinValue(1).setMaxValue(3)));
sub(economy, 'stock', 'Create or update a virtual item (Manage Server)', s => s
  .addStringOption(o => o.setName('id').setDescription('Item ID: a-z, 0-9, _ or -').setRequired(true).setMaxLength(24))
  .addStringOption(o => o.setName('name').setDescription('Item name').setRequired(true).setMaxLength(60))
  .addIntegerOption(o => o.setName('price').setDescription('Price per item').setRequired(true).setMinValue(1).setMaxValue(store.MAX)));
sub(economy, 'remove', 'Remove an item from the shop (Manage Server)', s => s
  .addStringOption(o => o.setName('id').setDescription('Item ID').setRequired(true).setMaxLength(24)));
sub(economy, 'buy', 'Buy virtual items with coins', s => s
  .addStringOption(o => o.setName('id').setDescription('Item ID').setRequired(true).setMaxLength(24))
  .addIntegerOption(o => o.setName('quantity').setDescription('Quantity (default 1)').setMinValue(1).setMaxValue(100)));
sub(economy, 'inventory', 'View your virtual items', s => s
  .addIntegerOption(o => o.setName('page').setDescription('Page (10 items per page)').setMinValue(1).setMaxValue(10000)));

const giveaway = new SlashCommandBuilder().setName('giveaway').setDescription('Timed server giveaways').setDMPermission(false);
sub(giveaway, 'start', 'Post a timed giveaway (Manage Server)', s => s
  .addStringOption(o => o.setName('prize').setDescription('Prize description').setRequired(true).setMaxLength(200))
  .addIntegerOption(o => o.setName('minutes').setDescription('Duration in minutes (up to 30 days)').setRequired(true).setMinValue(1).setMaxValue(43200))
  .addIntegerOption(o => o.setName('winners').setDescription('Winner count (default 1)').setMinValue(1).setMaxValue(20))
  .addRoleOption(o => o.setName('required-role').setDescription('Role required when entering and at draw time'))
  .addRoleOption(o => o.setName('bonus-role').setDescription('Role with increased entry weight at draw time'))
  .addIntegerOption(o => o.setName('bonus-weight').setDescription('Total entry weight for bonus role (default 2)').setMinValue(2).setMaxValue(100)));
sub(giveaway, 'wizard', 'Create a giveaway with a form (Manage Server)', s => s
  .addRoleOption(o => o.setName('required-role').setDescription('Role required when entering and at draw time'))
  .addRoleOption(o => o.setName('bonus-role').setDescription('Role with increased entry weight at draw time'))
  .addIntegerOption(o => o.setName('bonus-weight').setDescription('Total entry weight for bonus role (default 2)').setMinValue(2).setMaxValue(100)));
sub(giveaway, 'settings', 'View or change giveaway defaults (Manage Server)', s => s
  .addStringOption(o => o.setName('color').setDescription('Embed color: six-digit hex, or none').setMaxLength(7))
  .addStringOption(o => o.setName('label').setDescription('Entry button label').setMaxLength(80))
  .addStringOption(o => o.setName('emoji').setDescription('One Unicode entry button emoji, or none').setMaxLength(32))
  .addBooleanOption(o => o.setName('reset').setDescription('Reset all giveaway defaults')));
sub(giveaway, 'enter', 'Enter a giveaway by ID', idOption);
sub(giveaway, 'leave', 'Withdraw your entry from an active giveaway', idOption);
sub(giveaway, 'info', 'View a giveaway and your entry status', idOption);
sub(giveaway, 'end', 'End a giveaway and select winners (Manage Server)', idOption);
sub(giveaway, 'reroll', 'Draw new winners from remaining entrants (Manage Server)', idOption);
sub(giveaway, 'pause', 'Pause the timer and entries (Manage Server)', idOption);
sub(giveaway, 'resume', 'Resume a paused giveaway (Manage Server)', idOption);
sub(giveaway, 'cancel', 'Cancel without selecting winners (Manage Server)', idOption);
sub(giveaway, 'edit', 'Edit an active giveaway (Manage Server)', s => idOption(s)
  .addStringOption(o => o.setName('prize').setDescription('New prize description').setMaxLength(200))
  .addIntegerOption(o => o.setName('minutes').setDescription('Remaining minutes from now, or from resume if paused').setMinValue(1).setMaxValue(43200))
  .addIntegerOption(o => o.setName('winners').setDescription('New winner count').setMinValue(1).setMaxValue(20)));
sub(giveaway, 'list', 'List active giveaways or browse past results', s => s
  .addStringOption(o => o.setName('status').setDescription('Giveaways to list (default active)').addChoices(
    { name: 'Active', value: 'active' }, { name: 'All', value: 'all' }, { name: 'Ended', value: 'ended' }, { name: 'Cancelled', value: 'cancelled' }))
  .addIntegerOption(o => o.setName('page').setDescription('Page (10 giveaways per page)').setMinValue(1).setMaxValue(10000)));

async function checkedReward(guild, context, id) {
  // Reuse the panel checks, including guild/channel permissions and protected configured roles.
  return selfRole(guild, { ...context, config: { ...context.config,
    role: { ...context.config?.role, engagementReward: id } } }, 'engagementReward');
}
async function xpCommand(i, context) {
  const db = context.db; const guild = i.guildId; const action = i.options.getSubcommand();
  if (action === 'configure') {
    staff(i);
    const result = mutate(i, context, 'xp:configure', () => store.configureXP(db, guild,
      i.options.getBoolean('enabled', true), i.options.getInteger('amount') ?? 15, (i.options.getInteger('cooldown') ?? 60) * 1000));
    return result.enabled ? `Message XP enabled. ${result.amount} XP per eligible message · ${number(result.cooldown / 1000)}s cooldown. Members join with \`/xp enroll\`.` :
      'Message XP disabled. Existing XP and voice settings are unchanged.';
  }
  if (action === 'enroll' || action === 'withdraw') {
    mutate(i, context, `xp:${action}`, () => store.optIn(db, guild, i.user.id, action === 'enroll'));
    return action === 'enroll' ? panel(context, 'XP enrollment', 'You’re enrolled. Check `/xp rank` for progress or use `/xp withdraw` to leave.', rates(db, guild)) :
      'XP earning stopped. You are hidden from the leaderboard. Your XP and roles are saved. Rejoin with `/xp enroll`.';
  }
  if (action === 'rank') return rankPanel(i, context, target(i));
  if (action === 'leaderboard') return board(context, store.leaders(db, guild, 'xp'), 'XP',
    'No enrolled members have earned XP yet. Join with `/xp enroll` and check `/xp rules`.');
  if (action === 'rewards') {
    const rows = store.rewards(db, guild);
    return panel(context, 'Level rewards', rows.map(row => `**Level ${number(row.level)}** · <@&${row.role_id}> · ${number(100 * row.level ** 2)} XP`).join('\n') ||
      'No level rewards yet. Staff can add a role with `/xp reward`.');
  }
  if (action === 'rules') {
    const page = i.options.getInteger('page') ?? 1; const rows = store.xpRules(db, guild);
    const pages = Math.max(1, Math.ceil(rows.length / 10));
    const rules = rows.slice((page - 1) * 10, page * 10).map(row => {
      const target = row.kind === 'role' ? `<@&${row.target_id}>` : `<#${row.target_id}>`;
      const rate = `×${row.multiplier / 100} XP`;
      if (!row.excluded) return `${target} · ${rate}`;
      return `${target} · excluded${row.multiplier === 100 ? '' : ` · ${rate} saved`}`;
    });
    const empty = page > pages ? `Page ${page} is empty. Choose page 1–${pages}.` :
      'No exclusions or multipliers. Staff can set them with `/xp exclude` and `/xp multiplier`.';
    return panel(context, 'XP rules', 'Join with `/xp enroll`. Exclusions override the highest matching role and channel multipliers, which multiply together.', [
      ...rates(db, guild), { name: `Roles and channels${rules.length ? ` · Page ${page}/${pages}` : ''}`, value: rules.join('\n') || empty },
    ]);
  }
  if (action === 'adjust') {
    staff(i); const user = i.options.getUser('member', true); await person(i, user);
    const result = mutate(i, context, 'xp:adjust', () => store.adjustXP(db, guild, user.id, i.options.getInteger('amount', true)));
    if (result.amount > 0) await grantXPRewards(i.guild, user.id, result, context);
    return `<@${user.id}> now has ${number(result.xp)} XP (${result.amount > 0 ? '+' : ''}${number(result.amount)}). Level ${number(result.level)}.`;
  }
  if (action === 'exclude' || action === 'multiplier') {
    staff(i);
    const role = i.options.getRole('role'); const channel = i.options.getChannel('channel');
    input(Boolean(role) !== Boolean(channel), 'Choose exactly one role or channel.');
    const kind = role ? 'role' : 'channel'; const id = (role || channel).id;
    const changes = action === 'exclude' ? { excluded: i.options.getBoolean('enabled', true) } : { factor: i.options.getNumber('factor', true) };
    const result = mutate(i, context, `xp:${action}`, () => store.configureXPRule(db, guild, kind, id, changes));
    return `${kind === 'role' ? `<@&${id}>` : `<#${id}>`} · ${result.excluded ? 'excluded from XP' : 'eligible for XP'} · multiplier ×${result.factor}.`;
  }
  if (action === 'voice') {
    staff(i);
    const result = mutate(i, context, 'xp:voice', () => store.configureVoiceXP(db, guild,
      i.options.getBoolean('enabled', true), i.options.getInteger('amount') ?? 15));
    return result.enabled ? `Voice XP enabled. ${result.amount} XP per eligible minute. Join with \`/xp enroll\` and stay in voice with another eligible enrolled member.` :
      'Voice XP disabled. Existing XP and message settings are unchanged.';
  }
  staff(i, action === 'reward');
  const atLevel = i.options.getInteger('level', true);
  if (action === 'reward-remove') {
    mutate(i, context, 'xp:reward-remove', () => store.reward(db, guild, atLevel, null));
    return `Reward removed for level ${number(atLevel)}. Existing roles are retained.`;
  }
  const role = await checkedReward(i.guild, context, i.options.getRole('role', true).id);
  const actor = await i.guild.members.fetch(i.user.id);
  input(actor.permissions.has([P.ManageGuild, P.ManageRoles]), 'You need Manage Server and Manage Roles permissions.');
  input(actor.id === i.guild.ownerId || actor.roles.highest.comparePositionTo(role) > 0, 'Choose a role below your highest role.');
  mutate(i, context, 'xp:reward', () => store.reward(db, guild, atLevel, role.id));
  return `Level ${number(atLevel)} reward · <@&${role.id}>. Eligible members receive it the next time they earn XP.`;
}
async function pointsCommand(i, context) {
  const action = i.options.getSubcommand(); const user = target(i);
  if (action === 'balance') return panel(context, 'Server points', `<@${user.id}> · **${units(store.member(context.db, i.guildId, user.id).points, 'point')}**`);
  if (action === 'leaderboard') return board(context, store.leaders(context.db, i.guildId, 'points'), 'points', 'No points awarded yet. Staff can award points with `/points adjust`.');
  staff(i); await person(i, user);
  const result = mutate(i, context, 'points:adjust', () => store.adjustPoints(context.db, i.guildId, user.id, i.options.getInteger('amount', true)));
  return `<@${result.user}> now has ${units(result.points, 'point')} (${result.amount > 0 ? '+' : ''}${number(result.amount)}).`;
}
async function economyCommand(i, context) {
  const action = i.options.getSubcommand(); const db = context.db; const guild = i.guildId;
  if (action === 'balance') {
    const user = target(i); const account = store.member(db, guild, user.id);
    const fields = user.id !== i.user.id ? [] : Object.entries(store.CLAIMS).map(([kind, { cooldown, min, max }]) => {
      const last = account[`${kind}_at`];
      const room = store.MAX - account.coins;
      let value = 'Ready now';
      if (last !== null && last + cooldown > Date.now()) value = `Available ${relative(last + cooldown)}`;
      else if (room < min) value = `Leave room for ${max} coins before claiming.`;
      else if (room < max) value = `Work pays ${min}–${max} coins. Only ${room} fit before the cap.`;
      return { name: `/economy ${kind}`, value, inline: true };
    });
    return panel(context, 'Coin balance', `<@${user.id}> · **${units(account.coins, 'coin')}**`, fields);
  }
  if (action === 'leaderboard') return board(context, store.leaders(db, guild, 'coins'), 'coins', 'No balances yet. Earn coins with `/economy daily` or `/economy work`.');
  if (action === 'daily' || action === 'work') {
    const result = mutate(i, context, `economy:${action}`, () => store.claim(db, guild, i.user.id, action, Date.now()));
    return { content: `Earned **${number(result.amount)} coins**.`,
      ...panel(context, action === 'daily' ? 'Daily reward' : 'Work reward', null, [
        { name: 'Balance', value: units(result.coins, 'coin'), inline: true },
        { name: 'Next claim', value: relative(result.availableAt), inline: true },
      ]) };
  }
  if (action === 'pay') {
    const user = target(i); await person(i, user);
    const result = mutate(i, context, 'economy:pay', () => store.pay(db, guild, i.user.id, user.id, i.options.getInteger('amount', true)));
    return panel(context, 'Transfer complete', `Sent **${units(result.amount, 'coin')}** to <@${result.recipient}>.`,
      [{ name: 'Remaining balance', value: units(result.coins, 'coin') }]);
  }
  if (action === 'shop') {
    const page = i.options.getInteger('page') ?? 1;
    const shop = store.shop(db, guild); const rows = shop.slice((page - 1) * 10, page * 10);
    return rows.length ? `**Shop · Page ${page}/${Math.ceil(shop.length / 10)}**\n${rows.map(row => `\`${row.item_id}\` · ${clean(row.name)} · ${units(row.price, 'coin')}`).join('\n')}\nUse \`/economy buy\` with an item ID. Items are virtual.` :
      shop.length ? 'No items on this page. Check `/economy shop` for the first page.' : 'The shop is empty. Staff can add items with `/economy stock`.';
  }
  if (action === 'stock') {
    staff(i);
    const result = mutate(i, context, 'economy:stock', () => store.stock(db, guild, i.options.getString('id', true), i.options.getString('name', true), i.options.getInteger('price', true)));
    return `Stocked **${clean(result.name)}** · \`${result.id}\` · ${units(result.price, 'coin')} each.`;
  }
  if (action === 'remove') {
    staff(i);
    const result = mutate(i, context, 'economy:remove', () => store.removeItem(db, guild, i.options.getString('id', true)));
    return `Removed ${clean(result.id)} from the shop. Existing inventory is retained.`;
  }
  if (action === 'buy') {
    const result = mutate(i, context, 'economy:buy', () => store.buy(db, guild, i.user.id, i.options.getString('id', true), i.options.getInteger('quantity') ?? 1));
    return panel(context, 'Purchase complete', `${number(result.quantity)} × **${clean(result.name)}** · ${units(result.cost, 'coin')}`,
      [{ name: 'Remaining balance', value: units(result.coins, 'coin') }]);
  }
  const page = i.options.getInteger('page') ?? 1; const rows = store.inventory(db, guild, i.user.id, page);
  return rows.length ? `**Inventory · Page ${page}**\n${rows.map(row => `\`${row.item_id}\` · ${clean(row.name)} × ${number(row.quantity)}`).join('\n')}` :
    page === 1 ? 'Your inventory is empty. Browse `/economy shop` and use `/economy buy` with an item ID.' : 'No items on this page. Open `/economy inventory` for the first page.';
}

function winnersText(winners, slots) {
  if (!winners.length) return 'No eligible entries. No winners selected.';
  const label = winners.length === 1 ? 'Winner' : 'Winners';
  const fewer = winners.length < slots ? `\nOnly ${winners.length} of ${slots} spots could be filled by eligible entrants.` : '';
  return `**${label}** · ${winners.map(id => `<@${id}>`).join(', ')}${fewer}`;
}
function giveawayOpen(row, now) { return row.status === 'open' && now < row.ends_at; }
function giveawayContent(row, options = {}, now = Date.now()) {
  const lines = [`**${clean(row.prize)}**`];
  if (row.status === 'ended') {
    lines.push(`Ended ${when(row.ends_at)} · Draw ${row.round}${row.round > 1 ? ' (reroll)' : ''}`,
      winnersText(JSON.parse(row.winners), row.winner_count));
  } else if (row.status === 'cancelled') lines.push('**Cancelled** · No winners selected.');
  else {
    const minutes = Math.ceil((options.remaining_ms || 0) / 60000);
    if (row.status === 'drawing') lines.push('**Entries closed** · Checking member eligibility.');
    else if (row.status === 'paused') lines.push(`**Paused** · ${number(minutes)} ${minutes === 1 ? 'minute' : 'minutes'} remaining after resume`);
    else if (giveawayOpen(row, now)) lines.push(`**Ends** ${when(row.ends_at)}`);
    else lines.push(`**Entries closed** ${when(row.ends_at)} · Awaiting draw.`);
    lines.push(`${units(row.winner_count, 'winner')} · One entry per member.`);
    if (options.required_role_id) lines.push(`Required role when entering: <@&${options.required_role_id}> (also required at the draw)`);
    if (options.bonus) lines.push(`<@&${options.bonus.role_id}> at draw · weight ${options.bonus.weight} · all other eligible entries have weight 1.`);
  }
  if (options.total != null) lines.push(`Entries: ${number(options.total)}`);
  lines.push(`Giveaway ID · \`${row.giveaway_id}\``);
  return lines.join('\n');
}
function giveawayLink(row) {
  return `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}`;
}
function entryStatus(db, guild, id, user) {
  return db.prepare('SELECT 1 FROM engagement_entries WHERE guild_id=? AND giveaway_id=? AND user_id=?').get(guild, id, user);
}
async function enterGiveaway(i, context, id) {
  const db = context.db, guild = i.guildId;
  const roles = await giveawayEntryRoles(i, context, id);
  const result = mutate(i, context, 'giveaway:enter', () => store.enter(db, guild, id, i.user.id, Date.now(), roles));
  const row = store.giveaway(db, guild, id);
  const required = store.giveawayOptions(db, guild, id).required_role_id;
  const status = result.alreadyEntered ? 'Already entered. You still have one entry.' : 'Entry saved.';
  const total = store.giveawayEntries(db, guild, id);
  const details = `**${clean(row.prize)}** · ${number(total)} ${total === 1 ? 'entry' : 'entries'}`;
  if (!entryStatus(db, guild, id, i.user.id) || row.status !== 'open' || row.ends_at <= Date.now())
    return `${details}\nCheck your current entry with \`/giveaway info id:${id}\`.`;
  return `${status} ${details}\nEnds ${when(row.ends_at)}.${required ? ` Keep <@&${required}> through the draw.` : ''}\nWithdraw with \`/giveaway leave id:${id}\`.`;
}
function giveawayDisplay(row, options, now) {
  const content = giveawayContent(row, options, now);
  const button = new ButtonBuilder().setCustomId(`eng:giveaway:${row.giveaway_id}`)
    .setLabel(options.button_label || 'Enter giveaway').setStyle(ButtonStyle.Primary);
  if (options.button_emoji) button.setEmoji(options.button_emoji);
  return { ...text(options.color == null ? content : ''),
    ...(options.color == null ? {} : { embeds: [{ title: 'Giveaway', color: options.color, description: content }] }),
    components: giveawayOpen(row, now) ? [new ActionRowBuilder().addComponents(button)] : [] };
}
const delivering = new WeakMap();
async function deliver(client, context, guild, id, now, edit) {
  const db = context.db;
  let locks = delivering.get(db); if (!locks) { locks = new Set(); delivering.set(db, locks); }
  const key = `${guild}:${id}`; if (locks.has(key)) return false;
  locks.add(key);
  try {
    const row = store.giveaway(db, guild, id);
    if (!row) return false;
    if (row.displayed_version >= row.version) return true;
    if (row.delivery_at > now) return false;
    const display = giveawayDisplay(row, { ...store.giveawayOptions(db, guild, id), ...store.giveawayStyle(db, guild, id),
      bonus: store.giveawayWeight(db, guild, id), total: row.status === 'ended' ? store.giveawayEntries(db, guild, id) : null }, now);
    if (edit) await edit(display);
    else {
      const channel = await client.channels.fetch(row.channel_id);
      input(channel?.guildId === guild && channel.messages, 'Giveaway channel is unavailable.');
      const message = await channel.messages.fetch(row.message_id);
      input(message.author.id === client.user.id, 'Giveaway message is unavailable.');
      await message.edit(display);
    }
    db.prepare(`UPDATE engagement_giveaways SET displayed_version=MAX(displayed_version,?),delivery_attempts=0,delivery_at=0
      WHERE guild_id=? AND giveaway_id=?`).run(row.version, guild, id);
    return true;
  } catch (error) {
    const row = store.giveaway(db, guild, id);
    const code = Number(error?.code ?? error?.rawError?.code);
    const permanent = code === 10003 || code === 10008 || code === 10013 ||
      ((code === 50001 || code === 50013) && (row?.delivery_attempts ?? 0) >= 20);
    if (row && permanent) {
      db.prepare('UPDATE engagement_giveaways SET displayed_version=MAX(displayed_version,?),delivery_at=0 WHERE guild_id=? AND giveaway_id=?')
        .run(row.version, guild, id);
    } else if (row) {
      db.prepare('UPDATE engagement_giveaways SET delivery_attempts=delivery_attempts+1,delivery_at=? WHERE guild_id=? AND giveaway_id=?')
        .run(now + Math.min(3600000, 60000 * 2 ** Math.min(row.delivery_attempts, 6)), guild, id);
    }
    context.logger?.warn?.('Giveaway message update failed', error);
    return false;
  } finally { locks.delete(key); }
}
function canPost(i, context) {
  const send = i.channel?.isThread() ? P.SendMessagesInThreads : P.SendMessages;
  input(i.memberPermissions?.has([P.ViewChannel, send]), 'You need permission to post in this channel.');
  input(i.appPermissions?.has([P.ViewChannel, send]), 'The bot cannot post in this channel.');
  if (context && store.giveawaySettings(context.db, i.guildId).color !== null)
    input(i.appPermissions?.has(P.EmbedLinks), 'The bot needs Embed Links permission for the configured giveaway color.');
}
async function createGiveaway(i, context, settings, id = i.id) {
  const reply = await i.fetchReply();
  const result = mutate(i, context, 'giveaway:start', () => store.startGiveaway(context.db, i.guildId, id, i.channelId, reply.id,
    settings.prize, settings.duration, settings.count, Date.now(), { requiredRole: settings.requiredRole, bonusRole: settings.bonusRole, bonusWeight: settings.bonusWeight }));
  const row = store.giveaway(context.db, i.guildId, result.id);
  if (row.message_id !== reply.id) return `Giveaway already created: https://discord.com/channels/${i.guildId}/${row.channel_id}/${row.message_id}`;
  const sent = await deliver(i.client, context, i.guildId, result.id, Date.now(), data => i.editReply(data));
  return sent ? null : `Giveaway ${result.id} saved. The announcement update is pending.`;
}
async function openGiveawayForm(i, context) {
  staff(i); canPost(i, context);
  const requiredRole = i.options.getRole('required-role')?.id;
  const bonusRole = i.options.getRole('bonus-role')?.id; const bonusWeight = i.options.getInteger('bonus-weight') ?? undefined;
  input(bonusRole || bonusWeight === undefined, 'Choose a bonus role when setting a bonus weight.');
  mutate(i, context, 'giveaway:wizard', () => ({ channel: i.channelId, requiredRole, bonusRole, bonusWeight, expiresAt: Date.now() + 900000 }));
  const modal = new ModalBuilder().setCustomId(`eng:giveaway:form:${i.id}`).setTitle('Create giveaway');
  for (const field of [
    ['prize', 'Prize', 200, null], ['minutes', 'Duration in minutes (1–43200)', 5, null], ['winners', 'Winners (1–20)', 2, '1']
  ]) {
    const inputField = new TextInputBuilder().setCustomId(field[0]).setLabel(field[1])
      .setStyle(TextInputStyle.Short).setMaxLength(field[2]).setRequired(true);
    if (field[3]) inputField.setValue(field[3]);
    modal.addComponents(new ActionRowBuilder().addComponents(inputField));
  }
  await i.showModal(modal);
}
async function submitGiveawayForm(i, context) {
  try {
    input(i.isModalSubmit?.(), 'Use the giveaway creation form.');
    input(guildAllowed(i.guild, context), 'Use this form in the configured server.');
    input(!i.user.bot, 'Bots cannot create giveaways.');
    const id = i.customId.slice('eng:giveaway:form:'.length);
    const receipt = context.db.prepare("SELECT user_id,result FROM engagement_receipts WHERE guild_id=? AND interaction_id=? AND action='giveaway:wizard'").get(i.guildId, id);
    input(receipt && receipt.user_id === i.user.id, 'This giveaway form is unavailable.');
    const form = JSON.parse(receipt.result);
    input(form.channel === i.channelId && Date.now() < form.expiresAt, 'This giveaway form has expired or belongs to another channel. Run /giveaway wizard again.');
    staff(i); canPost(i, context);
    const existing = store.giveaway(context.db, i.guildId, id);
    if (existing) {
      await i.reply(privateReply(`Giveaway already created: https://discord.com/channels/${i.guildId}/${existing.channel_id}/${existing.message_id}`));
      return true;
    }
    const prize = i.fields.getTextInputValue('prize').trim();
    const minutes = i.fields.getTextInputValue('minutes').trim(); const winners = i.fields.getTextInputValue('winners').trim();
    input(prize.length > 0 && prize.length <= 200, 'Use a prize description of 1–200 characters.');
    input(/^[1-9]\d{0,4}$/.test(minutes) && Number(minutes) <= 43200, 'Enter a whole duration from 1 to 43200 minutes.');
    input(/^[1-9]\d?$/.test(winners) && Number(winners) <= 20, 'Enter a whole winner count from 1 to 20.');
    for (const roleId of [form.requiredRole, form.bonusRole].filter(Boolean)) {
      let role;
      try { role = await i.guild.roles.fetch(roleId); }
      catch (error) { if (error.code !== 10011) throw error; }
      input(role, 'The selected role no longer exists. Run /giveaway wizard again.');
    }
    await i.deferReply({ allowedMentions: { parse: [] } });
    const content = await createGiveaway(i, context, { prize, duration: Number(minutes) * 60, count: Number(winners),
      requiredRole: form.requiredRole, bonusRole: form.bonusRole, bonusWeight: form.bonusWeight }, id);
    if (content !== null) await i.editReply(text(content));
  } catch (error) {
    if (!(error instanceof store.InputError)) throw error;
    await replyPrivately(i, error.message);
  }
  return true;
}
async function giveawayCommand(i, context) {
  const action = i.options.getSubcommand(); const db = context.db; const guild = i.guildId;
  if (action === 'start') return createGiveaway(i, context, { prize: i.options.getString('prize', true),
    duration: i.options.getInteger('minutes', true) * 60, count: i.options.getInteger('winners') ?? 1, requiredRole: i.options.getRole('required-role')?.id,
    bonusRole: i.options.getRole('bonus-role')?.id, bonusWeight: i.options.getInteger('bonus-weight') ?? undefined });
  if (action === 'settings') {
    staff(i);
    const changes = {};
    for (const key of ['color', 'label', 'emoji']) { const value = i.options.getString(key); if (value !== null) changes[key] = value; }
    if (i.options.getBoolean('reset')) changes.reset = true;
    const result = Object.keys(changes).length ? mutate(i, context, 'giveaway:settings', () => store.configureGiveaways(db, guild, changes)) : store.giveawaySettings(db, guild);
    return `Giveaway defaults\nColor: ${result.color === null ? 'none' : `#${result.color.toString(16).padStart(6, '0')}`}\nButton label: ${clean(result.button_label)}\nButton emoji: ${result.button_emoji || 'none'}\nApplies to new giveaways.`;
  }
  if (action === 'list') {
    const status = i.options.getString('status') ?? 'active'; const page = i.options.getInteger('page') ?? 1;
    const { rows, total } = store.listGiveaways(db, guild, status, page);
    const pages = Math.ceil(total / 10);
    if (!rows.length) return total ? `No giveaways on page ${page}. Choose a page from 1 to ${pages}.` :
      `No ${status === 'all' ? '' : status + ' '}giveaways yet. ${status === 'active' || status === 'all' ? 'Staff can create one with \`/giveaway wizard\`.' : 'Use \`/giveaway list\` to see active giveaways.'}`;
    return `**Giveaways · ${status} · Page ${page}/${pages}**\n` + rows.map(row => {
      const state = giveawayOpen(row, Date.now()) ? `Ends ${relative(row.ends_at)}` : row.status === 'open' ? 'awaiting draw' : row.status;
      const prefix = `[${row.giveaway_id}](${giveawayLink(row)}) · ${state} · `;
      return prefix + clean(row.prize, Math.min(70, 192 - prefix.length));
    }).join('\n');
  }
  const row = store.findGiveaway(db, guild, i.options.getString('id', true));
  input(row, 'Giveaway not found in this server. Copy the announcement link or choose an ID from `/giveaway list`.');
  const id = row.giveaway_id;
  if (action === 'info') {
    const entered = entryStatus(db, guild, id, i.user.id);
    const job = giveawayDraws.job(db, guild, id);
    const open = giveawayOpen(row, Date.now());
    const next = entered && (open || row.status === 'paused') ? ` · \`/giveaway leave id:${id}\`` :
      !entered && open ? ` · \`/giveaway enter id:${id}\`` : '';
    return `${giveawayContent(row, { ...store.giveawayOptions(db, guild, id), bonus: store.giveawayWeight(db, guild, id) })}\nEntries: ${number(store.giveawayEntries(db, guild, id))} · Your entry: ${entered ? 'saved' : 'none'}${next}${job ? `\nEligibility check pending${job.next_at ? ` · Retry ${relative(job.next_at)}` : ''}.` : ''}\n[View announcement](${giveawayLink(row)})`;
  }
  if (action === 'enter') {
    input(!i.user.bot, 'Bots cannot enter giveaways.');
    return enterGiveaway(i, context, id);
  }
  if (action === 'leave') {
    mutate(i, context, 'giveaway:leave', () => store.leaveGiveaway(db, guild, id, i.user.id, Date.now()));
    return `Entry withdrawn from **${clean(row.prize)}**. ${row.status === 'paused' ? 'Entries reopen when the giveaway resumes.' : `You can re-enter before ${when(row.ends_at)}.`}`;
  }
  staff(i);
  if (['pause', 'resume', 'cancel', 'edit'].includes(action)) {
    const changes = {};
    if (action === 'edit') {
      const prize = i.options.getString('prize'); const minutes = i.options.getInteger('minutes'); const winners = i.options.getInteger('winners');
      if (prize !== null) changes.prize = prize;
      if (minutes !== null) changes.duration = minutes * 60;
      if (winners !== null) changes.count = winners;
    }
    mutate(i, context, `giveaway:${action}`, () => store.updateGiveaway(db, guild, id, action, Date.now(), changes));
    const sent = await deliver(i.client, context, guild, id, Date.now());
    const current = store.giveaway(db, guild, id);
    const verb = { edit: 'updated', cancel: 'cancelled', pause: 'paused', resume: 'resumed' }[action];
    return `Giveaway ${verb}. [View announcement](${giveawayLink(current)})\n${giveawayContent(current, { ...store.giveawayOptions(db, guild, id), bonus: store.giveawayWeight(db, guild, id) })}${sent ? '' : '\nAnnouncement update pending.'}`;
  }
  input(action === 'end' || action === 'reroll', 'Unknown giveaway action.');
  return runGiveawayDraw(i, context, id, action);
}
async function runGiveawayDraw(i, context, id, action) {
  const db = context.db; const guild = i.guildId;
  let result = mutate(i, context, `giveaway:${action}`, () => giveawayDraws.request(db, guild, id, action === 'reroll', i.id, Date.now()));
  if (result.pending) {
    await giveawayDraws.perform(i.client, context, guild, id, Date.now(), i.guild);
    result = giveawayDraws.receipt(db, guild, i.id);
  }
  const row = store.giveaway(db, guild, id);
  const summary = `**${clean(row.prize)}** · [View announcement](${giveawayLink(row)})`;
  if (result.error) return `${summary}\n${result.error}`;
  const sent = await deliver(i.client, context, guild, id, Date.now());
  const pending = sent ? '' : '\nAnnouncement update pending.';
  if (result.pending) {
    const job = giveawayDraws.job(db, guild, id);
    return `${summary}\nEligibility check pending. Entries are closed.${job?.next_at ? ` Automatic retry ${relative(job.next_at)}.` : ''}${action === 'reroll' ? ' Previous winners are unchanged.' : ''}${pending}`;
  }
  return `${summary}\nDraw ${result.round}${result.round > 1 ? ' · Reroll excludes all previous winners' : ''}\n${winnersText(result.winners, row.winner_count)}${pending}`;
}
async function rerollMessage(i, context) {
  input(i.deferred && i.guild?.id === i.guildId && guildAllowed(i.guild, context), 'Use this action in the configured server.');
  input(!i.user.bot && typeof i.targetId === 'string', 'Choose a giveaway announcement.');
  const row = context.db.prepare('SELECT giveaway_id FROM engagement_giveaways WHERE guild_id=? AND channel_id=? AND message_id=?')
    .get(i.guildId, i.channelId, i.targetId);
  input(row, 'This message is not a stored giveaway announcement in this channel.');
  let actor;
  try { actor = await i.guild.members.fetch({ user: i.user.id, force: true, cache: false }); }
  catch (error) {
    context.logger?.warn?.('Giveaway operator permission check failed', error);
    input(false, 'Manage Server permission could not be verified. Try again.');
  }
  input(actor?.user?.id === i.user.id && actor.user.bot === false && typeof actor.permissions?.has === 'function' && actor.permissions.has(P.ManageGuild), 'You need Manage Server permission.');
  return text(await runGiveawayDraw(i, context, row.giveaway_id, 'reroll'));
}
async function giveawayEntryRoles(i, context, id) {
  if (!store.giveawayOptions(context.db, i.guildId, id).required_role_id) return [];
  // The interaction's cached roles may predate a role change; fetch the member before writing.
  let member;
  try { member = await i.guild.members.fetch({ user: i.user.id, force: true }); }
  catch (error) {
    if (error.code === 10007) input(false, 'You are no longer in this server.');
    context.logger?.warn?.('Giveaway entry role check failed', error);
    input(false, 'Your server roles could not be verified. No entry was added. Try again.');
  }
  input(member && !member.user?.bot && member.roles?.cache, 'Your server roles could not be verified. Try again.');
  return [...member.roles.cache.keys()];
}

function command(data, execute) {
  return { data, async execute(i, context) {
    let publicReply = false;
    try {
      input(guildAllowed(i.guild, context), 'Use this command in the configured server.');
      input(!i.user.bot, 'Bots cannot use engagement commands.');
      if (data.name === 'giveaway' && i.options.getSubcommand() === 'wizard') return await openGiveawayForm(i, context);
      publicReply = data.name === 'giveaway' && i.options.getSubcommand() === 'start';
      if (publicReply) { staff(i); canPost(i, context); }
      await i.deferReply(publicReply ? { allowedMentions: { parse: [] } } : { flags: MessageFlags.Ephemeral });
      const content = await execute(i, context);
      if (content !== null) await i.editReply(typeof content === 'string' ? text(content) : content);
    } catch (error) {
      if (!(error instanceof store.InputError) && error?.code !== 'USER_INPUT') throw error;
      if (!publicReply && (i.deferred || i.replied)) await i.editReply(text(error.message));
      else await replyPrivately(i, error.message);
    }
  } };
}
const commands = [command(xp, xpCommand), command(points, pointsCommand), command(economy, economyCommand), command(giveaway, giveawayCommand)];

async function message(message, context) {
  if (!guildAllowed(message.guild, context) || message.author?.bot || message.webhookId || message.system || !message.content?.trim()) return;
  const now = Date.now();
  // Never award delayed/replayed messages or advance a user's clock from a future timestamp.
  if (!Number.isSafeInteger(message.createdTimestamp) || now - message.createdTimestamp > 300000 || message.createdTimestamp > now + 5000) return;
  const config = store.settings(context.db, message.guild.id);
  if (!config.xp_enabled) return;
  const current = store.member(context.db, message.guild.id, message.author.id);
  if (!current.opted_in || current.xp >= store.MAX ||
    (current.last_xp !== null && message.createdTimestamp - current.last_xp < config.xp_cooldown)) return;
  let roles = message.member?.roles?.cache ? [...message.member.roles.cache.keys()] : undefined;
  if (store.xpRules(context.db, message.guild.id).some(row => row.kind === 'role')) {
    try {
      const member = await message.guild.members.fetch({ user: message.author.id, force: true });
      if (!member.roles?.cache) return;
      roles = [...member.roles.cache.keys()];
    } catch (error) { context.logger?.warn?.('XP member roles could not be verified', error); return; }
  }
  const earned = store.earnXP(context.db, message.guild.id, message.author.id, message.createdTimestamp,
    { channelId: message.channelId, parentId: message.channel?.parentId, roles });
  if (!earned) return;
  await grantXPRewards(message.guild, message.author.id, earned, context);
}
async function grantXPRewards(guild, user, earned, context) {
  const current = store.member(context.db, guild.id, user);
  if (!current.opted_in) return;
  const rows = store.rewards(context.db, guild.id).filter(row => row.level <= store.level(current.xp));
  if (!rows.length) return;
  try {
    const member = await guild.members.fetch(user);
    for (const row of rows) {
      const latest = store.member(context.db, guild.id, user);
      if (!latest.opted_in || row.level > store.level(latest.xp)) continue;
      if (member.roles.cache.has(row.role_id)) continue;
      try {
        const role = await checkedReward(guild, context, row.role_id);
        await member.roles.add(role, 'XP level reward');
      } catch (error) { context.logger?.warn?.('XP reward role was not granted', error); }
    }
  } catch (error) { context.logger?.warn?.('XP reward member was unavailable', error); }
}
async function voiceStateUpdate(oldState, newState, context, now = Date.now()) {
  for (const result of voiceXP.voiceStateUpdate(oldState, newState, context, now))
    await grantXPRewards(result.guild, result.user, result.earned, context);
}
function ready(client, context, now = Date.now()) {
  voiceXP.ready(client, context, now);
  return { stop: () => voiceXP.suspend(context) };
}

async function component(i, context) {
  if (i.customId?.startsWith('eng:giveaway:form:')) return submitGiveawayForm(i, context);
  if (!i.customId?.startsWith('eng:giveaway:')) return false;
  try {
    input(guildAllowed(i.guild, context), 'Use this control in the configured server.');
    input(!i.user.bot, 'Bots cannot enter giveaways.');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const id = i.customId.slice('eng:giveaway:'.length);
    const row = store.giveaway(context.db, i.guildId, id);
    input(row && row.message_id === i.message.id && row.channel_id === i.channelId && i.message.author.id === i.client.user.id,
      'This giveaway control is unavailable.');
    await i.editReply(text(await enterGiveaway(i, context, id)));
  } catch (error) {
    if (!(error instanceof store.InputError)) throw error;
    if (i.deferred || i.replied) await i.editReply(text(error.message));
    else await i.reply(privateReply(error.message));
  }
  return true;
}

const ticking = new WeakSet();
async function tick(client, context, nowMs = Date.now()) {
  const db = context.db;
  if (ticking.has(db)) return;
  ticking.add(db);
  try {
    for (const result of voiceXP.tick(client, context, nowMs)) await grantXPRewards(result.guild, result.user, result.earned, context);
    const configuredGuild = context.config?.server?.id;
    const scope = configuredGuild ? ' AND guild_id=?' : '';
    const params = configuredGuild ? [nowMs, configuredGuild] : [nowMs];
    const due = statement(db, `SELECT guild_id,giveaway_id FROM engagement_giveaways WHERE status='open' AND ends_at<=?${scope} ORDER BY ends_at LIMIT 25`).all(...params);
    for (const row of due) store.transaction(db, () => giveawayDraws.request(db, row.guild_id, row.giveaway_id, false, `scheduled:${row.giveaway_id}:${nowMs}`, nowMs));
    for (const row of giveawayDraws.pending(db, configuredGuild, nowMs)) await giveawayDraws.perform(client, context, row.guild_id, row.giveaway_id, nowMs);
    const pending = statement(db, `SELECT guild_id,giveaway_id FROM engagement_giveaways WHERE displayed_version<version AND delivery_at<=?${scope} ORDER BY delivery_at,ends_at LIMIT 25`).all(...params);
    for (const row of pending) await deliver(client, context, row.guild_id, row.giveaway_id, nowMs);
  } finally { ticking.delete(db); }
}

module.exports = { commands, init: store.init, message, component, tick, ready, voiceStateUpdate, rerollMessage,
  suspend: voiceXP.suspend, resume: voiceXP.resume };
