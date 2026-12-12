const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { items } = require('./arcade/catalog');
const { number, time } = require('./arcade/format');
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
const stack = (asset, n) => asset === 'coins' ? `${number(n)} coins` : `${number(n)} × ${items[asset]?.name ?? asset}`;
const collectHint = asset => `Collect with \`/market collect asset:${asset}\`.`;
const receipt = (content, description, color = 0x27886f) => ({ content, embeds: [{ color, description }] });

function tradeReceipt(db, g, u, id, sub, args, now) {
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
      const priceLabel = kind === 'sale' ? 'Fixed price' : 'Opening bid';
      return receipt(`**Listing opened** · ${stack(item, quantity)} · \`${id}\``,
        `${priceLabel} · **${number(price)} coins total** · Ends ${time(now + hours * 3600000)}\n` +
        `Items held until settlement. Cancel ${kind === 'auction' ? 'before the first bid' : 'before purchase'} with \`/market cancel listing:${id}\`.`);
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
      return receipt(`**Collected** · ${stack(asset, n)}`, n < claim.quantity ?
        `${stack(asset, claim.quantity - n)} still in \`/market claims\`. Make room and collect again.` :
        asset === 'coins' ? 'Added to your server balance.' : 'Added to \`/arcade inventory\`.');
    }
    const row = listing(db, g, args.listing, now);
    if (sub === 'cancel') {
      if (row.seller !== u || row.buyer) fail('Only the seller can cancel a listing before its first bid.');
      finish(db, row, false);
      return receipt(`**Listing cancelled** · \`${row.id}\``,
        `${stack(row.item, row.quantity)} returned to \`/market claims\`.\n${collectHint(row.item)}`, 0x65788c);
    }
    if (row.seller === u) fail('Choose another member’s listing.');
    if (sub === 'buy') {
      if (row.kind !== 'sale') fail('Use /market bid for an auction.');
      spend(db, g, u, row.price);
      finish(db, { ...row, buyer: u }, true);
      return receipt(`**Purchased** · ${stack(row.item, row.quantity)} · −${number(row.price)} coins`,
        `Listing \`${row.id}\` · Items ready in \`/market claims\`.\n${collectHint(row.item)}`);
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
    const paid = row.buyer === u ? amount - row.price : amount;
    return receipt(`**Bid held** · ${number(amount)} coins total · ${stack(row.item, row.quantity)}`,
      `Listing \`${row.id}\` · Ends ${time(row.ends)} · ${number(paid)} coins debited now.\n` +
      'Collect winnings or outbid funds from \`/market claims\`.', 0x4385db);
  });
}
// Keep the existing text API for callers and support receipts written before cards.
function trade(...args) {
  const result = tradeReceipt(...args);
  return typeof result === 'string' ? result : result.content;
}

function browse(db, g, user, page, now) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM market_listings WHERE guild=? AND ends>?').get(g, now).n;
  if (!count) return { content: '**Player market** · No active listings.\nUse an item ID from \`/arcade inventory\` with \`/market sell\`.' };
  const pages = Math.ceil(count / 10);
  if (page > pages) return { content: `No listings on this page. Last page · \`/market list page:${pages}\`` };
  const rows = db.prepare('SELECT * FROM market_listings WHERE guild=? AND ends>? ORDER BY ends,id LIMIT 10 OFFSET ?')
    .all(g, now, (page - 1) * 10);
  const fields = rows.map(row => {
    const own = row.seller === user, leading = row.buyer === user, auction = row.kind === 'auction';
    const amount = row.price + (row.buyer ? 1 : 0);
    const price = !auction ? 'Fixed price' : row.buyer ? 'High bid' : 'Opening bid';
    const action = own ? row.buyer ? 'Bidding started · Cannot cancel' : '\`/market cancel\`' :
      !auction ? '\`/market buy\`' : amount > economy.MAX ? 'Bid cap reached' : `\`/market bid\` · Minimum ${number(amount)}`;
    return {
      name: `${stack(row.item, row.quantity)} · ${price} ${number(row.price)} coins`,
      value: `\`${row.id}\` · ${own ? 'Your listing · ' : ''}Ends ${time(row.ends)}\n${leading ? 'You lead · ' : ''}${action}`,
    };
  });
  const next = page < pages ? ` · /market list page:${page + 1}` : '';
  return { content: `**Player market** · ${number(count)} listings · ${number(economy.member(db, g, user).coins)} coins available`,
    embeds: [{ color: 0x4385db, description: 'Prices cover the entire stack. Use the listing ID with the action shown.', fields,
      footer: { text: `Page ${page}/${pages}${next}` } }] };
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
  let payload;
  if (sub === 'claims') {
    const rows = db
      .prepare('SELECT asset,quantity FROM market_claims WHERE guild=? AND user=? ORDER BY asset')
      .all(g, u);
    payload = rows.length ? receipt('**Market claims** · Use \`/market collect\` with an asset ID.',
      rows.map(r => `**${stack(r.asset, r.quantity)}** · \`${r.asset}\``).join('\n')) :
      { content: 'No uncollected coins or items. Browse \`/market list\`.' };
  } else if (sub === 'list') {
    payload = browse(db, g, u, i.options.getInteger('page') || 1, now);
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
      const result = tradeReceipt(db, g, u, i.id, sub, args, now);
      payload = typeof result === 'string' ? { content: result } : result;
    } catch (e) {
      if (e instanceof economy.InputError) fail(e.message);
      throw e;
    }
  }
  return i.reply({ ...payload, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
module.exports = { init, commands: [{ data, execute }], tick, trade };
