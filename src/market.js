const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { items } = require('./arcade/catalog');
const economy = require('./engagement/store');
const { fail } = require('./administration/common');
const stackLimit = 1000000;
function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS market_listings(
    id TEXT PRIMARY KEY,guild TEXT,seller TEXT,item TEXT,quantity INTEGER,kind TEXT,price INTEGER,buyer TEXT,ends INTEGER);
    CREATE INDEX IF NOT EXISTS market_expiry ON market_listings(guild,ends);
    CREATE TABLE IF NOT EXISTS market_claims(guild TEXT,user TEXT,asset TEXT,quantity INTEGER CHECK(quantity>0),
    PRIMARY KEY(guild,user,asset))`);
}
function credit(db, g, u, asset, n) {
  db.prepare(
    'INSERT INTO market_claims VALUES(?,?,?,?) ON CONFLICT(guild,user,asset) DO UPDATE SET quantity=quantity+excluded.quantity',
  ).run(g, u, asset, n);
}
function finish(db, row, sold) {
  credit(db, row.guild, sold ? row.buyer : row.seller, row.item, row.quantity);
  if (sold) credit(db, row.guild, row.seller, 'coins', row.price);
  db.prepare('DELETE FROM market_listings WHERE guild=? AND id=?').run(row.guild, row.id);
}
function spend(db, g, u, n) {
  if (
    !db
      .prepare('UPDATE engagement_members SET coins=coins-? WHERE guild_id=? AND user_id=? AND coins>=?')
      .run(n, g, u, n).changes
  )
    fail('Insufficient server coins.');
}
function listing(db, g, id, now) {
  const row = db.prepare('SELECT * FROM market_listings WHERE guild=? AND id=?').get(g, id);
  if (!row || row.ends <= now) fail('This listing ended or could not be found.');
  return row;
}
function takeItem(db, g, u, item, n) {
  const row = db
    .prepare('SELECT quantity FROM arcade_inventory WHERE guild_id=? AND user_id=? AND item_id=?')
    .get(g, u, item);
  if (!row || row.quantity < n) fail('Insufficient arcade items.');
  if (row.quantity === n)
    db.prepare('DELETE FROM arcade_inventory WHERE guild_id=? AND user_id=? AND item_id=?').run(g, u, item);
  else
    db.prepare(
      'UPDATE arcade_inventory SET quantity=quantity-? WHERE guild_id=? AND user_id=? AND item_id=?',
    ).run(n, g, u, item);
}
function trade(db, g, u, id, sub, args, now) {
  return economy.once(db, g, id, u, JSON.stringify(['market', sub, args]), now, () => {
    if (sub === 'sell') {
      const { item, quantity, price, kind, hours } = args;
      if (
        !Object.hasOwn(items, item) ||
        !['sale', 'auction'].includes(kind) ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        quantity > stackLimit ||
        !Number.isSafeInteger(price) ||
        price < 1 ||
        price > economy.MAX ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > 168
      )
        fail('Check the item, price, quantity and duration.');
      if (
        db.prepare('SELECT COUNT(*) AS n FROM market_listings WHERE guild=? AND seller=?').get(g, u).n >= 10
      )
        fail('You may have ten open listings.');
      takeItem(db, g, u, item, quantity);
      db.prepare('INSERT INTO market_listings VALUES(?,?,?,?,?,?,?,NULL,?)').run(
        id,
        g,
        u,
        item,
        quantity,
        kind,
        price,
        now + hours * 3600000,
      );
      return 'Listing ' + id + ' opened.';
    }
    if (sub === 'collect') {
      const asset = args.asset;
      const claim = db
        .prepare('SELECT quantity FROM market_claims WHERE guild=? AND user=? AND asset=?')
        .get(g, u, asset);
      if (!claim) fail('No claim for this asset.');
      let n;
      if (asset === 'coins') {
        db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES(?,?)').run(g, u);
        const balance = db
          .prepare('SELECT coins FROM engagement_members WHERE guild_id=? AND user_id=?')
          .get(g, u).coins;
        n = Math.min(economy.MAX - balance, claim.quantity);
        if (n)
          db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(
            n,
            g,
            u,
          );
      } else {
        const inv = db
          .prepare('SELECT quantity FROM arcade_inventory WHERE guild_id=? AND user_id=? AND item_id=?')
          .get(g, u, asset);
        n = Math.min(stackLimit - (inv?.quantity || 0), claim.quantity);
        if (n)
          db.prepare(
            'INSERT INTO arcade_inventory VALUES(?,?,?,?) ON CONFLICT(guild_id,user_id,item_id) DO UPDATE SET quantity=quantity+excluded.quantity',
          ).run(g, u, asset, n);
      }
      if (!n) fail('Your wallet or inventory stack is full. The claim remains available.');
      if (n === claim.quantity)
        db.prepare('DELETE FROM market_claims WHERE guild=? AND user=? AND asset=?').run(g, u, asset);
      else
        db.prepare('UPDATE market_claims SET quantity=quantity-? WHERE guild=? AND user=? AND asset=?').run(
          n,
          g,
          u,
          asset,
        );
      return 'Collected ' + n + ' ' + asset + '.';
    }
    const row = listing(db, g, args.listing, now);
    if (sub === 'cancel') {
      if (row.seller !== u || row.buyer) fail('Only the seller can cancel a listing before its first bid.');
      finish(db, row, false);
      return 'Cancelled. Use /market claims to collect the items.';
    }
    if (row.seller === u) fail('Choose another member’s listing.');
    if (sub === 'buy') {
      if (row.kind !== 'sale') fail('Use /market bid for an auction.');
      spend(db, g, u, row.price);
      finish(db, { ...row, buyer: u }, true);
      return 'Purchased. Use /market claims to collect the items.';
    }
    const amount = args.amount;
    if (
      sub !== 'bid' ||
      row.kind !== 'auction' ||
      !Number.isSafeInteger(amount) ||
      amount > economy.MAX ||
      amount < row.price + (row.buyer ? 1 : 0)
    )
      fail('Enter a valid bid at or above the next auction price.');
    spend(db, g, u, row.buyer === u ? amount - row.price : amount);
    if (row.buyer && row.buyer !== u) credit(db, g, row.buyer, 'coins', row.price);
    db.prepare('UPDATE market_listings SET buyer=?,price=? WHERE guild=? AND id=?').run(u, amount, g, row.id);
    return 'Bid held. Outbid funds go to /market claims.';
  });
}
function tick(client, c, now) {
  const db = c.db,
    g = c.config.server.id;
  economy.transaction(db, () => {
    const rows = db
      .prepare('SELECT * FROM market_listings WHERE guild=? AND ends<=? ORDER BY ends LIMIT 100')
      .all(g, now);
    for (const row of rows) finish(db, row, Boolean(row.buyer));
  });
}
const data = new SlashCommandBuilder()
  .setName('market')
  .setDescription('Trade arcade inventory for server coins');
const string = (s, key, label) =>
  s.addStringOption((o) => o.setName(key).setDescription(label).setRequired(true).setMaxLength(64));
const integer = (s, key, limit, label) =>
  s.addIntegerOption((o) =>
    o.setName(key).setDescription(label).setRequired(true).setMinValue(1).setMaxValue(limit),
  );
data.addSubcommand((s) => {
  s.setName('sell').setDescription('List arcade items at a fixed price or auction the stack');
  string(s, 'item', 'Arcade inventory item ID');
  integer(s, 'quantity', stackLimit, 'Number of items');
  integer(s, 'price', economy.MAX, 'Total price or opening bid in coins');
  return s
    .addStringOption((o) =>
      o
        .setName('kind')
        .setDescription('Listing type')
        .addChoices({ name: 'Fixed price', value: 'sale' }, { name: 'Auction', value: 'auction' }),
    )
    .addIntegerOption((o) =>
      o.setName('hours').setDescription('Duration (default 24 hours)').setMinValue(1).setMaxValue(168),
    );
});
for (const sub of ['buy', 'bid', 'cancel'])
  data.addSubcommand((s) => {
    s.setName(sub).setDescription(
      {
        buy: 'Purchase a fixed-price listing',
        bid: 'Bid server coins on an auction',
        cancel: 'Cancel your listing before its first bid',
      }[sub],
    );
    string(s, 'listing', 'Listing ID');
    if (sub === 'bid') integer(s, 'amount', economy.MAX, 'Total bid in coins');
    return s;
  });
data
  .addSubcommand((s) =>
    s
      .setName('list')
      .setDescription('Browse active listings')
      .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
  )
  .addSubcommand((s) => s.setName('claims').setDescription('Show available items, proceeds and bid refunds'))
  .addSubcommand((s) =>
    string(
      s.setName('collect').setDescription('Move available coins or items to your account'),
      'asset',
      'coins or an item ID from /market claims',
    ),
  );
async function execute(i, c) {
  const db = c.db,
    g = i.guildId,
    u = i.user.id,
    sub = i.options.getSubcommand(),
    now = Date.now();
  let content;
  if (sub === 'claims') {
    const rows = db
      .prepare('SELECT asset,quantity FROM market_claims WHERE guild=? AND user=? ORDER BY asset')
      .all(g, u);
    content = rows.map((r) => r.asset + ' · ' + r.quantity).join('\n') || 'No uncollected coins or items.';
  } else if (sub === 'list') {
    const rows = db
      .prepare('SELECT * FROM market_listings WHERE guild=? AND ends>? ORDER BY ends,id LIMIT 10 OFFSET ?')
      .all(g, now, ((i.options.getInteger('page') || 1) - 1) * 10);
    content =
      rows
        .map(
          (r) =>
            r.id +
            ' · ' +
            r.quantity +
            ' ' +
            r.item +
            ' · ' +
            r.price +
            ' coins · ' +
            r.kind +
            ' · <t:' +
            Math.floor(r.ends / 1000) +
            ':R>',
        )
        .join('\n') || 'No listings on this page.';
  } else {
    const args =
      sub === 'sell'
        ? {
            item: i.options.getString('item', true),
            quantity: i.options.getInteger('quantity', true),
            price: i.options.getInteger('price', true),
            kind: i.options.getString('kind') || 'sale',
            hours: i.options.getInteger('hours') || 24,
          }
        : sub === 'collect'
          ? { asset: i.options.getString('asset', true) }
          : {
              listing: i.options.getString('listing', true),
              ...(sub === 'bid' ? { amount: i.options.getInteger('amount', true) } : {}),
            };
    try {
      content = trade(db, g, u, i.id, sub, args, now);
    } catch (e) {
      if (e instanceof economy.InputError) fail(e.message);
      throw e;
    }
  }
  return i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
module.exports = { init, commands: [{ data, execute }], tick, trade };
