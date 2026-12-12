const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  SKUType,
  SKUFlags,
} = require('discord.js');
const { selfRole, fail } = require('./administration/common');
const { clean, number, panel } = require('./engagement/display');

const data = new SlashCommandBuilder()
  .setName('membership')
  .setDescription('Server memberships and subscription roles')
  .addSubcommand((s) =>
    s.setName('plans').setDescription('View this server’s available Discord subscriptions'),
  )
  .addSubcommand((s) => s.setName('sync').setDescription('Apply the role for an active subscription'));

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS membership_grants (
    guild TEXT, user TEXT, role TEXT, next_check INTEGER NOT NULL, PRIMARY KEY(guild,user,role))`);
}
function plans(config) {
  const mapping = config.integrations?.memberships ?? {};
  return Object.entries(mapping).filter(([sku, role]) => /^\d{17,20}$/.test(sku) && /^\d{17,20}$/.test(role));
}
function active(e, user, now) {
  return (
    e.userId === user &&
    !e.guildId &&
    !e.deleted &&
    !e.consumed &&
    (e.startsTimestamp == null || e.startsTimestamp <= now) &&
    (e.endsTimestamp == null || e.endsTimestamp > now)
  );
}
const pending = new Set();
function roleList(label, roles) {
  if (!roles.length) return '';
  const shown = roles.slice(0, 20).map(id => `<@&${id}>`).join(', ');
  return `\n**${label}** · ${shown}${roles.length > 20 ? ` and ${number(roles.length - 20)} more` : ''}`;
}
async function reconcile(client, c, guild, user, now = Date.now()) {
  const id = guild.id + ':' + user;
  if (pending.has(id)) fail('Membership sync is in progress.');
  pending.add(id);
  try {
    const mapping = plans(c.config);
    const grants = c.db
      .prepare('SELECT role FROM membership_grants WHERE guild=? AND user=?')
      .all(guild.id, user);
    if (!mapping.length && !grants.length) return 'No subscription roles are configured.';
    let member;
    try {
      member = await guild.members.fetch({ user, force: true });
    } catch (error) {
      if (error.code !== 10007) throw error;
      c.db.prepare('DELETE FROM membership_grants WHERE guild=? AND user=?').run(guild.id, user);
      return 'Member left this server.';
    }
    const current = new Set();
    // Fetch per SKU so unrelated subscriptions cannot fill the returned page.
    for (const [sku, role] of mapping) {
      const entitlements = await client.application.entitlements.fetch({
        user,
        skus: [sku],
        excludeEnded: true,
        excludeDeleted: true,
        cache: false,
        limit: 100,
      });
      if (
        [...entitlements.values()].some(
          (e) => e.applicationId === client.application.id && e.skuId === sku && active(e, user, now),
        )
      )
        current.add(role);
    }
    const tracked = new Set(grants.map((r) => r.role));
    const added = [], removed = [], retained = [];
    for (const role of new Set([...current, ...tracked])) {
      if (current.has(role) && member.roles.cache.has(role)) retained.push(role);
      if (!current.has(role) && !member.roles.cache.has(role)) {
        c.db
          .prepare('DELETE FROM membership_grants WHERE guild=? AND user=? AND role=?')
          .run(guild.id, user, role);
        continue;
      }
      // A pre-existing role belongs to its original assigner.
      if (current.has(role) && member.roles.cache.has(role) && !tracked.has(role)) continue;
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles))
        fail('Zetacord needs Manage Roles.');
      const opts = { ...c, config: { ...c.config, role: { ...c.config.role, subscription: role } } };
      const safe = await selfRole(guild, opts, 'subscription');
      if (current.has(role)) {
        // Record intent first so a process restart can reconcile an interrupted grant.
        c.db
          .prepare(
            'INSERT INTO membership_grants VALUES(?,?,?,?) ON CONFLICT(guild,user,role) DO UPDATE SET next_check=excluded.next_check',
          )
          .run(guild.id, user, role, now + 300000);
        if (!member.roles.cache.has(role)) {
          await member.roles.add(safe, 'Active Discord subscription');
          added.push(role);
        }
      } else {
        await member.roles.remove(safe, 'Discord subscription ended');
        removed.push(role);
        c.db
          .prepare('DELETE FROM membership_grants WHERE guild=? AND user=? AND role=?')
          .run(guild.id, user, role);
      }
    }
    const status = current.size ? 'Subscription roles synchronized.' :
      mapping.length ? 'No active subscription found. Check `/membership plans` for available subscriptions.' :
        'No subscription roles are configured.';
    return status + roleList('Added', added) + roleList('Already assigned', retained) + roleList('Removed', removed);
  } finally {
    pending.delete(id);
  }
}
async function execute(i, c) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  if (i.options.getSubcommand() === 'sync')
    return i.editReply(panel(c, 'Membership status', await reconcile(c.client, c, i.guild, i.user.id)));
  const mapping = plans(c.config);
  if (!mapping.length) return i.editReply(panel(c, 'Membership plans', 'No subscriptions are configured for this server.'));
  const skus = await c.client.application.fetchSKUs();
  const visible = mapping
    .map(([sku]) => skus.get(sku))
    .filter(
      (s) =>
        s?.type === SKUType.Subscription &&
        s.flags.has(SKUFlags.UserSubscription) &&
        s.flags.has(SKUFlags.Available),
    );
  if (!visible.length) return i.editReply(panel(c, 'Membership plans', 'No plans are available to purchase. Existing subscribers can use `/membership sync`.'));
  const rows = [];
  for (let start = 0; start < Math.min(25, visible.length); start += 5) {
    rows.push(
      new ActionRowBuilder().addComponents(
        visible
          .slice(start, start + 5)
          .map((s) => new ButtonBuilder().setStyle(ButtonStyle.Premium).setSKUId(s.id)),
      ),
    );
  }
  const roles = new Map(mapping);
  const shown = visible.slice(0, 25).map(s => `**${clean(s.name || 'Subscription', 100)}** · <@&${roles.get(s.id)}>`);
  if (visible.length > 25) shown.push(`Showing 25 of ${number(visible.length)} available plans.`);
  return i.editReply({
    ...panel(c, 'Membership plans', shown.join('\n') + '\n\nAfter subscribing, use `/membership sync` to apply your role.'),
    components: rows,
  });
}
async function tick(client, c, now) {
  const guild = client.guilds.cache.get(c.config.server.id);
  if (!guild) return;
  const due = c.db
    .prepare(
      'SELECT user FROM membership_grants WHERE guild=? AND next_check<=? GROUP BY user ORDER BY MIN(next_check) LIMIT 8',
    )
    .all(guild.id, now);
  for (const { user } of due) {
    c.db
      .prepare('UPDATE membership_grants SET next_check=? WHERE guild=? AND user=?')
      .run(now + 300000, guild.id, user);
    try {
      await reconcile(client, c, guild, user, now);
    } catch {
      console.error('Subscription roles could not be synchronized.');
    }
  }
}
module.exports = { init, tick, active, reconcile, commands: [{ data, execute }] };
