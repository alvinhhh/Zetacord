# Arcade

`/arcade` provides original fishing, farming, pets, and short branching adventures.
All commands reply privately. Progress belongs to a member in one server. Coins
are the existing server economy balance; arcade XP is separate from chat XP.
There are no entry fees, bets, paid boosts, cash rewards, licensed art, or external
game services.

## Start and commands

Run `/arcade start` for a reed rod, three turnip seeds, and three pet food. Each
member can collect this kit once in each server. Any first successful game action
also initializes the same kit. Viewing a profile, inventory, shop, pet, farm,
guide, or achievements does not create a player or grant supplies.

| Command | Action |
| --- | --- |
| `guide` | Read the play loop and command summary. |
| `start` | Collect starter supplies once. |
| `profile` | Show arcade XP, rod, last fishing location, catches, discoveries, harvested plots, completed journeys, and coins. |
| `inventory` | List arcade items, quantities, and sale values. |
| `shop` | Show supply and rod prices and level requirements. |
| `buy item quantity` | Buy 1–100 seeds or pet food; rod upgrades require quantity 1. |
| `sell item quantity` | Sell 1–1,000,000 owned catches, crops, or ruins fragments. |
| `fish [location]` | Catch a fish; defaults to the last successful location, initially pond. |
| `farm` | Show three plots and grow times. |
| `plant crop plot` | Consume one seed and plant in an empty plot, numbered 1–3. |
| `harvest` | Collect all ready plots together. |
| `adopt species` | Buy one permanent pet: cat, owl, or otter. |
| `pet` | Show pet needs, skill, and bonuses. |
| `care activity [food]` | Feed with an owned fish/crop/pet food, or play. |
| `train` | Consume one pet food to train a healthy pet. |
| `adventure [choice]` | Start a journey, show the active scene, or make a scene choice. |
| `achievements` | Show seven achievement conditions and one-time coin awards. |

Example: start, fish, sell `minnow`, plant `turnip` in plot `1`, harvest after ten
minutes, sell `turnip`, then save for a pet. Fish and crops can instead feed the
pet. Keeping a trained pet healthy improves fishing and adventures.

## Fishing and progression

Every successful cast grants 12 arcade XP and a guaranteed catch. One 60-second
cooldown applies across all locations. The first cast is immediately available.
Changing locations cannot bypass that cooldown. Catch species remain discovered
after their items are sold or consumed.

| Location | Requirement | Base catch weights and sale values |
| --- | --- | --- |
| Reed pond (`pond`) | Level 1, rod tier 1 | Minnow 65% / 6 coins; perch 30% / 12; glassfish 5% / 40 |
| Lantern lake (`lake`) | Level 2, rod tier 1 | Carp 55% / 12; trout 38% / 20; starlight koi 7% / 60 |
| Moon coast (`coast`) | Level 4, rod tier 2 | Mackerel 60% / 20; moonray 35% / 35; pearlfin 5% / 90 |

Arcade level is `1 + floor(sqrt(XP / 100))`: levels 2, 3, 4, and 5 require
100, 400, 900, and 1600 XP. The willow rod (`rod_2`) costs 100 coins at level 3;
the tide rod (`rod_3`) costs 300 at level 5. Upgrades must be bought sequentially.
Each rod tier above 1 adds four to a 0–99 catch roll, capped at 99, moving weight
toward the rarer species. With tier 2, for example, pond weights become 61/30/9.

## Farming

There are three plots per member per server. A planted plot must be harvested
before replanting. Growth uses stored timestamps; the bot can be offline during
growth. Ready crops never wither or expire. Harvest is allowed exactly at the
ready timestamp and grants 15 XP per plot.

| Crop | Seed ID | Seed cost | Level | Grow time | Yield | Sale per item |
| --- | --- | --- | --- | --- | --- | --- |
| Turnip | `seed_turnip` | 5 | 1 | 10 minutes | 2 | 4 |
| Berry | `seed_berry` | 12 | 2 | 30 minutes | 3 | 9 |
| Moonflower | `seed_moonflower` | 25 | 3 | 2 hours | 2 | 32 |

Seeds, purchased pet food, and equipment cannot be sold. Arcade inventory is
separate from the configurable server shop inventory; their items cannot be
substituted for each other. A stack holds at most 1,000,000 items.

## Pets

Moss cat costs 60 coins; lantern owl and marsh otter cost 80. Species are cosmetic
choices with the same mechanics. One pet is permanent in each server. Adoption
grants 15 XP and starts both needs at 80/100.

The food meter (displayed as hunger, higher is better) falls by 5 per hour and
mood by 3 per hour. Decay is computed in whole points since the last care or
training action. Read commands never move the decay anchor. Meters stop at zero;
pets never die, disappear, or remove coins while the bot is offline.

- Feeding consumes one owned item: pet food restores 35 food points, fish 25,
  and crops 15. All feeds also restore 5 mood. Needs cap at 100; feeding is
  refused when the food meter is already full. Pet food (`kibble`) costs 8 coins.
- Play restores 30 mood and uses 5 food points, with a ten-minute cooldown.
- Training requires both needs at least 40, consumes one pet food, uses 5 food
  and 10 mood, grants 20 arcade XP and one skill level, and has a 30-minute
  cooldown. Skill caps at 10.
- At skill 3+, with both current needs at least 40, the pet doubles each cast's
  catch quantity and adds one starting supply to an adventure. The catch XP
  remains 12. Adventure supplies are fixed when that journey starts.

## Adventures

Each journey has three scenes: creek (`bridge`/`woods`), courier
(`help`/`search`), and watchtower (`climb`/`return`). Each command displays the
current scene's choices. Repeating the command without a choice shows the active
scene. Journeys begin with two supplies and no finds, last 20 minutes, and have a
30-minute start cooldown. Expiry grants no reward. Starting after cooldown
replaces an expired journey; an active journey cannot be rerolled or replaced.

- Bridge costs one supply and has a 65% chance of two finds. Woods grants one
  supply and one find.
- Help costs one supply and grants two finds. Search has a 60% chance of three
  finds; otherwise it uses one supply, stopping at zero.
- Climb needs and costs one supply, granting three finds 70% of the time and
  one otherwise. Return ends safely with the finds already collected. The
  return option remains available even when supplies run out.

Three independent cryptographic rolls are saved at journey start. Scene reads
and retries cannot change them, and future rolls are never sent to Discord.
Completing the journey grants `20 + 8 × finds` server coins, 35 XP, and
`1 + floor(finds / 2)` ruins fragments. Fragments sell for 18 coins each. Risk
changes journey supplies and finds; it never removes owned items or coins.

## Achievements

| Achievement | Condition | Coins |
| --- | --- | --- |
| First catch | Catch one fish | 10 |
| Green thumb | Harvest three plots | 25 |
| Companion | Adopt a pet | 15 |
| Pet trainer | Reach pet skill 3 | 30 |
| Trailblazer | Complete three journeys | 40 |
| Fish collector | Discover four fish species | 35 |
| Level five | Reach arcade level 5 | 100 |

Awards are checked with each successful write, recorded once per member/server,
and credited in the same transaction. Arcade XP caps at 1,000,000,000; the server
coin limit remains the economy module's 1,000,000,000. If any credit, stack gain,
or achievement would exceed a limit, the entire action rolls back. Spend coins
or sell/use items as appropriate, then retry; no catches, crops, pet food,
adventure progress, or receipts are partially consumed.

## Integration and verification

Load `src/arcade.js`, call `init(context.db)` during database initialization,
include its `commands` in slash-command registration and dispatch, and pass the
normal context with `db` to `execute(interaction, context)`. `init` also ensures
the existing engagement tables exist. There are no component handlers or tick
hooks: persisted times resolve lazily without background jobs or Discord API
calls inside transactions. This module alone does not change the entrypoint or
registration script.

Every state change runs inside `engagement.once`/`BEGIN IMMEDIATE`, including coin
changes, rewards, inventory, cooldowns, adventure state, and receipt creation.
Receipts bind the guild, actor, action, and normalized arguments to the Discord
interaction ID. An exact replay returns the original result without rerolling;
reusing an interaction with another actor, item, quantity, plot, or choice is
rejected. Different interaction IDs still obey cooldowns, current scene choices,
plot ownership, inventory quantities, and one-time grants. Failed operations
leave no receipt, allowing retry after resolving a full balance or inventory.
Time comes from the server clock, never a slash-command argument.

Run `node --test test/arcade.test.js` for 28 tests covering starter grants,
receipt replays and changed payloads, forged options and prototype names,
cooldown and grow-time boundaries, all fish tables and rod requirements,
shared-economy purchases and sales, rollback on inventory/coin limits,
multi-plot harvest rollback, pet food/decay/training, pet bonuses, both success
and failure adventure branches, expiry and restart recovery, achievements,
guild/member separation, and private bounded Discord replies. These are local
SQLite and mocked-interaction tests. Live Discord registration, permissions,
delivery, and production database migration need host integration verification.

Arcade pets keep their species and farms have three plots. Characters compete in the separate arena. Server birthdays use `/birthday`.

## Player market

`/market sell` lists a stack of arcade items at a fixed total price or opens an auction. Each seller can have ten active listings, expiring in 1–168 hours. `/market list` shows IDs and deadlines. Buying or bidding reserves server coins. Higher bids return the previous bidder's coins to their claims. Sellers can cancel before the first bid. Unsold stock returns to the seller after expiry.

`/market claims` shows earned coins, refunds and purchased or returned items. Use `/market collect` to move them into the wallet or inventory. Any amount beyond a wallet or stack cap stays available. Listings, bids and claims survive restarts.
