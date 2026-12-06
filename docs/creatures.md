# Creature capsules

An original text-only collecting game with nine species, free timed draws, duplicate releases and three evolution recipes. It uses no external assets, paid draws, imported character catalogs or shared economy balances.

## Commands

- `/creature draw` opens one free capsule per member every 30 minutes in the configured server. The first draw is available immediately. Duplicate draws increase the species' copy count.
- `/creature collection` shows current copies, capsule count, essence and the next draw time.
- `/creature release species [count]` releases 1–100 duplicate copies, default one, for one essence per copy. The last copy is protected.
- `/creature evolve species` consumes two duplicate copies and two essence to create one evolved creature. Three copies of the original are needed; one original always remains. Evolved creatures can accumulate duplicate copies and be released under the same last-copy protection.
- `/creature guide` shows draw odds and evolution recipes.

Replies are private, readable text and suppress mentions. No role, channel or moderation permission changes are performed.

## Species and odds

| Species | Rarity | Chance per capsule |
| --- | --- | --- |
| Wickroot | Common | 30% |
| Puddlecap | Common | 30% |
| Pebbleskip | Common | 25% |
| Fernwhorl | Rare | 7% |
| Duskspindle | Rare | 6% |
| Starweft | Mythic | 2% |
| Groveglow | Rare | Evolution only |
| Rainmantle | Rare | Evolution only |
| Cragwhorl | Rare | Evolution only |

Wickroot evolves into Groveglow; Puddlecap into Rainmantle; Pebbleskip into Cragwhorl. Each recipe has the same cost. There are no ownership claims, player trades, server-wide supply limits, combat or automatic evolution. Rarity describes the fixed draw distribution, not a promised outcome within a number of draws.

## Persistence and retry behavior

The shared SQLite database holds `creature_players`, `creature_inventory` and `creature_receipts`, scoped by guild/member. A transaction covers the inventory change, cooldown, essence and interaction receipt. A retried interaction returns its exact saved result without another draw, release or evolution. Receipts bind the member, action and arguments; an interaction ID cannot be reused for a different request. Cooldown or validation failures are also saved, so retrying that same interaction after the cooldown still returns the original response; a new command invocation receives a new interaction ID.

Unexpected internal/database failures roll back the operation. There is no Discord mutation between the local transaction and the reply, so a reply-delivery failure does not reroll or repeat a mutation. Receipts and cooldowns survive bot restarts. If a member leaves and rejoins, their collection and cooldown remain.

Limits are one million copies per species and one billion essence/capsules opened per member. A full stack prevents that draw/evolution; an essence overflow prevents release. Failed operations consume no copies, essence or cooldown. Run one bot process per database, following the host's existing SQLite storage and backup policy.

## Running the game

Open `/creature guide` for odds and evolution recipes. Use `/creature draw` for a private result, or `!catch` to open a capsule in the channel. The prefix follows the server’s configuration.

Run `node --test test/creatures.test.js` to check cooldowns, evolution, ownership, repeated requests and recovery from SQLite.
