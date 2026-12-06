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
