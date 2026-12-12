const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const market = require('../src/market');
const arcade = require('../src/arcade');
function game(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  arcade.init(db);
  market.init(db);
  const inv = db.prepare('INSERT INTO arcade_inventory VALUES(?,?,?,?)');
  inv.run('g', 'seller', 'perch', 4);
  const coin = db.prepare('INSERT INTO engagement_members(guild_id,user_id,coins) VALUES(?,?,?)');
  coin.run('g', 'a', 100);
  coin.run('g', 'b', 100);
  const run = (user, id, sub, opts = {}, now = 50, guild = 'g') =>
    market.trade(db, guild, user, id, sub, opts, now);
  const offer = (kind = 'sale') =>
    run('seller', 'listing', 'sell', { item: 'perch', quantity: 3, price: 20, kind, hours: 1 });
  const balance = (u) =>
    db.prepare("SELECT coins FROM engagement_members WHERE guild_id='g' AND user_id=?").get(u)?.coins || 0;
  return { db, run, offer, balance };
}
test('fixed-price sale holds stock, conserves coins and items, rejects cross-server buyers and replays safely', (t) => {
  const { db, run, offer, balance } = game(t);
  offer();
  assert.throws(() => run('a', 'x', 'buy', { listing: 'listing' }, 60, 'other'));
  assert.throws(() => run('seller', 'x', 'buy', { listing: 'listing' }));
  run('a', 'sale', 'buy', { listing: 'listing' });
  run('a', 'sale', 'buy', { listing: 'listing' });
  assert.equal(balance('a'), 80);
  assert.throws(() => run('a', 'sale', 'collect', { asset: 'perch' }));
  run('a', 'claim', 'collect', { asset: 'perch' });
  run('seller', 'pay', 'collect', { asset: 'coins' });
  assert.equal(balance('seller'), 20);
  assert.equal(db.prepare('SELECT SUM(quantity) AS n FROM arcade_inventory').get().n, 4);
  assert.throws(() => run('b', 'buy-again', 'buy', { listing: 'listing' }));
});
test('auctions reserve bids, return outbid funds, settle once after expiry and retain overflow', (t) => {
  const { db, run, offer, balance } = game(t);
  offer('auction');
  run('a', 'one', 'bid', { listing: 'listing', amount: 25 });
  run('a', 'two', 'bid', { listing: 'listing', amount: 30 });
  assert.equal(balance('a'), 70);
  assert.throws(() => run('seller', 'c', 'cancel', { listing: 'listing' }));
  assert.throws(() => run('b', 'low', 'bid', { listing: 'listing', amount: 30 }));
  run('b', 'top', 'bid', { listing: 'listing', amount: 42 });
  run('a', 'refund', 'collect', { asset: 'coins' });
  assert.equal(balance('a'), 100);
  const context = { db, config: { server: { id: 'g' } } };
  market.tick(null, context, 3600050);
  market.tick(null, context, 3600050);
  db.prepare("INSERT INTO arcade_inventory VALUES('g','b','perch',999999)").run();
  run('b', 'partial', 'collect', { asset: 'perch' });
  assert.equal(db.prepare("SELECT quantity FROM market_claims WHERE asset='perch'").get().quantity, 2);
  assert.throws(() => run('b', 'full', 'collect', { asset: 'perch' }), /full/);
  run('seller', 'pay', 'collect', { asset: 'coins' });
  assert.equal(balance('seller') + balance('a') + balance('b'), 200);
});
test('a cancelled or expired unsold lot returns to the seller', (t) => {
  const { db, run, offer } = game(t);
  offer();
  run('seller', 'cancel', 'cancel', { listing: 'listing' });
  run('seller', 'collect', 'collect', { asset: 'perch' });
  assert.equal(db.prepare("SELECT quantity FROM arcade_inventory WHERE user_id='seller'").get().quantity, 4);
  run('seller', 'new', 'sell', { item: 'perch', quantity: 4, price: 2, kind: 'auction', hours: 2 });
  market.tick(null, { db, config: { server: { id: 'g' } } }, 7200050);
  assert.equal(db.prepare('SELECT quantity FROM market_claims').get().quantity, 4);
});

function marketUI(t) {
  const g = game(t);
  t.mock.method(Date, 'now', () => 1000);
  let next = 0;
  const call = async (user, sub, args = {}, id = `market-${++next}`) => {
    let payload;
    await market.commands[0].execute({ guildId: 'g', user: { id: user }, id, options: {
      getSubcommand: () => sub, getInteger: key => args[key] ?? null, getString: key => args[key] ?? null,
    }, reply: result => { payload = result; } }, { db: g.db });
    assert.equal(payload.flags, 64); assert.deepEqual(payload.allowedMentions, { parse: [] });
    return payload;
  };
  return { ...g, call };
}

test('market cards identify whole-stack prices and preserve buy, cancel and partial claim receipts', async t => {
  const g = marketUI(t);
  const sale = { item: 'perch', quantity: 3, price: 20, hours: 1 };
  const opened = await g.call('seller', 'sell', sale, 'lot');
  assert.match(opened.embeds[0].description, /20 coins total.*<t:3601:R>.*\n.*\/market cancel listing:lot/);
  assert.match(JSON.stringify(await g.call('a', 'list')), /3 × Perch.*Fixed price 20 coins.*\/market buy/);
  assert.doesNotMatch(JSON.stringify(await g.call('a', 'list')), /<@seller>/);
  assert.match(JSON.stringify(await g.call('seller', 'list')), /Your listing.*\/market cancel/);
  const bought = await g.call('a', 'buy', { listing: 'lot' }, 'buy');
  assert.match(bought.content, /3 × Perch · −20 coins/);
  assert.doesNotMatch(JSON.stringify(bought), /<@seller>/);
  assert.match(bought.embeds[0].description, /\/market collect asset:perch/);
  assert.deepEqual(await g.call('a', 'buy', { listing: 'lot' }, 'buy'), bought);
  assert.equal(g.balance('a'), 80);
  assert.match(JSON.stringify(await g.call('seller', 'claims')), /20 coins/);
  g.db.prepare("INSERT INTO arcade_inventory VALUES('g','a','perch',999999)").run();
  const partial = await g.call('a', 'collect', { asset: 'perch' }, 'partial');
  assert.match(partial.content, /1 × Perch/);
  assert.match(partial.embeds[0].description, /2 × Perch still in/);
  assert.deepEqual(await g.call('a', 'collect', { asset: 'perch' }, 'partial'), partial);
  await g.call('seller', 'sell', { ...sale, quantity: 1 }, 'another');
  const cancelled = await g.call('seller', 'cancel', { listing: 'another' });
  assert.match(cancelled.embeds[0].description, /1 × Perch returned.*\n.*collect asset:perch/);
  assert.match((await g.call('b', 'list')).content, /No active listings/);
});

test('auction cards distinguish opening bid, leading bid, increase, capped price and paginated results', async t => {
  const { call, db } = marketUI(t);
  await call('seller', 'sell', { item: 'perch', price: 20, quantity: 3, kind: 'auction' }, 'auction');
  assert.match(JSON.stringify(await call('a', 'list')), /Opening bid 20 coins.*Minimum 20/);
  await call('a', 'bid', { listing: 'auction', amount: 25 });
  const raised = await call('a', 'bid', { listing: 'auction', amount: 30 });
  assert.match(raised.embeds[0].description, /5 coins debited now/);
  assert.match(JSON.stringify(await call('a', 'list')), /High bid 30 coins.*You lead.*Minimum 31/);
  assert.match(JSON.stringify(await call('seller', 'list')), /Cannot cancel/);
  db.prepare('UPDATE market_listings SET price=1000000000').run();
  const capped = JSON.stringify(await call('b', 'list'));
  assert.match(capped, /1,000,000,000 coins.*Bid cap reached/);
  assert.doesNotMatch(capped, /1,000,000,001/);
  for (let n = 0; n < 10; n++) db.prepare("INSERT INTO market_listings VALUES(?,'g','b','perch',1000000,'sale',1000000000,NULL,99999999)").run(`lot-${n}`);
  const first = (await call('b', 'list')).embeds[0];
  assert.equal(first.fields.length, 10); assert.match(first.footer.text, /Page 1\/2.*list page:2/);
  assert.equal((await call('b', 'list', { page: 2 })).embeds[0].fields.length, 1);
  assert.match((await call('b', 'list', { page: 3 })).content, /Last page/);
});

test('old text receipts still replay without needing an active listing or a second debit', async t => {
  const { call, db, balance } = marketUI(t);
  db.prepare('INSERT INTO engagement_receipts VALUES(?,?,?,?,?,?)').run('g', 'legacy',
    JSON.stringify(['market', 'buy', { listing: 'old' }]), 'a', JSON.stringify('Purchased. Use /market claims to collect the items.'), 1);
  const receipt = await call('a', 'buy', { listing: 'old' }, 'legacy');
  assert.match(receipt.content, /Purchased/); assert.equal(balance('a'), 100);
});
