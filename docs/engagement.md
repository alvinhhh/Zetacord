# Engagement

Server-scoped message/voice XP, manual points, coins, virtual inventory and timed giveaways.
The implementation uses CommonJS, discord.js v14 and the application's persistent
`node:sqlite` `DatabaseSync` connection. It does not contact Dyno or MEE6 or import
their data.

## Integration

`require('./engagement')` exports:

- `commands`: four `{ data: SlashCommandBuilder, execute(interaction, context) }` commands.
- `init(db)`: create the `engagement_*` tables and indexes. Safe to call again.
- `message(message, context)`: process eligible new guild messages for XP.
- `component(interaction, context)`: handle `eng:giveaway:` buttons and giveaway
  wizard modal submissions; returns `true` for a handled control and `false` for
  other component IDs. Forward modal submits as well as message components.
- `ready(client, context)`: establish current voice baselines without backfilling
  prior time; returns a cleanup resource with `stop()`.
- `voiceStateUpdate(oldState, newState, context)`: settle observed eligible voice
  intervals and reconcile the new presence state.
- `suspend(context)`: discard voice cursors and partial intervals on gateway
  disconnect, reconnecting or guild unavailability.
- `resume(client, context)`: establish fresh baselines after reconnect; do not
  count disconnected time.
- `tick(client, context, nowMs = Date.now())`: settle voice XP, finalize due
  giveaways and update their announcements. Call at least every 30 seconds.

Pass `context.db` to each hook. Optional `context.config.server.id` restricts all
hooks to that server. Pass the normal application configuration so XP roles also
honor protected `config.role.support`, `muted` and `member` roles. Optional
`context.logger.warn` receives role and giveaway delivery failures.

Register the commands and wire these hooks through the existing application
dispatcher. Await or catch hook promises. The module does not create timers,
open a second database, manage gateway intents, or close the supplied connection.
Message XP requires guild message events and access to message content, including
Discord's Message Content intent where required. No XP is awarded without message
content. Giveaways and currency do not require message content.
Voice XP requires Guild Voice States events and current voice/member caches.
Forward ready, suspend and resume hooks as well as voice events; run one active
dispatcher for a database. Voice XP stores presence accounting, not audio.

Replies are private except `/giveaway start` and a successful wizard submission,
which create a public announcement in the current channel. The caller needs
permission to post there; the bot needs View Channel and Send Messages
(Send Messages in Threads for a thread). A configured embed color also requires
the bot's Embed Links permission. User text
is escaped and all outgoing messages suppress mention notifications. The bot does
not ping winners.

## Commands

### XP

Message XP and voice XP are independently disabled until a moderator enables
them. Each member must enroll explicitly before either can award XP.

| Command | Behavior |
| --- | --- |
| `/xp configure enabled amount? cooldown?` | Manage Server required. Default: 15 XP, 60-second per-member cooldown. An omitted setting resets to its default. Amount: 1–100; cooldown: 15–3,600 seconds. |
| `/xp enroll` | Opt in to enabled message/voice XP and the XP leaderboard. |
| `/xp withdraw` | Stop earning and hide from the XP leaderboard. Preserve XP, cooldown and assigned roles. Stored XP remains available through `/xp rank`. |
| `/xp rank member?` | Show level, XP, next threshold and rank; defaults to the caller. |
| `/xp leaderboard` | Top ten enrolled members with positive XP. |
| `/xp reward level role` | Manage Server and Manage Roles required. Configure a safe role for a level from 1 to 3,000, up to 20 reward levels. |
| `/xp reward-remove level` | Manage Server required. Remove a reward configuration; keep already assigned roles. |
| `/xp rewards` | Show configured level rewards. |
| `/xp adjust member amount` | Manage Server required. Add or remove a nonzero whole amount of XP for an enrolled human member. Reject a result outside 0–1,000,000,000. Does not enroll anyone or change the message cooldown. Positive adjustments can grant safe level rewards; reductions retain existing roles. |
| `/xp exclude enabled role? channel?` | Manage Server required. Choose exactly one role or channel/category to include or exclude from message and voice XP. Any matching exclusion overrides multipliers. |
| `/xp multiplier factor role? channel?` | Manage Server required. Choose exactly one role or channel/category. Set a multiplier from 0.1–10 with up to two decimal places; 1 removes that multiplier. |
| `/xp rules page?` | List exclusions/multipliers, ten per page, and the voice XP setting. |
| `/xp voice enabled amount?` | Manage Server required. Enable optional voice XP independently of message XP. Base amount: 1–100 XP per completed eligible minute, default 15. Requires another eligible enrolled human in the same channel. |

Level is `floor(sqrt(XP / 100))`: level 1 at 100 XP, level 2 at 400, level 3
at 900. Cooldown applies across all channels in a server. Bots, webhooks, system
messages, empty content, messages more than five minutes old, and timestamps more
than five seconds in the future do not earn XP. Edited-message events should not
be forwarded to the hook. Duplicate and out-of-order timestamps cannot bypass
the persisted cooldown. There is no content scoring.

#### Exclusions and multipliers

Each server can configure 100 role/channel rules. Exclusions apply before
multipliers and do not consume the message cooldown. A matching channel includes
the immediate parent: a thread's parent text channel or a channel's category.
For each event, take the highest matching role multiplier and highest matching
channel/parent multiplier, multiply those factors together, then round the base
XP down once to a whole number. A factor below 1 reduces XP. If rounding produces
zero, no XP or cooldown is consumed. Ordinary earnings cap at 1,000,000,000.
Setting an exclusion off retains that target's multiplier; setting a multiplier
to 1 retains its exclusion. Neutral rules are removed.

When role rules exist, message XP fetches fresh member roles before awarding.
A role lookup failure skips the award. Missing role/channel facts also skip
an award when those facts are needed by configured rules. Existing direct
`earnXP(db,guild,user,now)` callers keep their original behavior without rules;
with rules, supply `{channelId,parentId,roles}` as the optional fifth argument.
Voice observations use the current cached member roles. Changing XP rules
discards partial voice intervals so a new policy does not apply retroactively.

#### Voice XP accounting

Voice XP joins the same stored XP total, levels, leaderboard and safe reward
roles. It uses a separate per-minute clock and never consumes the message XP
cooldown. A channel must contain at least two enrolled eligible humans. Bots,
self/server-deaf members, suppressed stage listeners, the server AFK channel,
excluded roles/channels and opted-out members do not qualify or supply the peer
requirement. Muted but non-deaf members remain eligible; this measures presence,
not whether someone spoke. No audio is collected.

Only completed eligible minutes earn XP. A voice event can settle the preceding
observed interval up to a leave, move or deafening transition. Partial minutes
are discarded when eligibility or channel changes, when voice settings/rules
change, or when a member withdraws. Periodic observations also discard an
uncertain interval if the channel or multiplier changed. A gap greater than 90
seconds discards elapsed and partial time rather than backfilling missed
observations. Keep the normal dispatcher running at least every 30 seconds.

Session cursors, fractional minutes and XP writes commit in one SQLite
transaction. Repeated ticks/events at the same timestamp cannot credit time
twice; older timestamps are ignored. Startup, suspension and resume clear
sessions and establish a new baseline. Restart and gateway downtime never earn
XP. If the client reports that it is unready, voice accounting suspends until
the resume hook is called. This requires one active voice dispatcher per
database; there is no distributed voice ownership lease.

XP configuration and session records use additive `engagement_xp_rules`,
`engagement_voice_settings` and `engagement_voice_sessions` tables. Existing
member/settings tables, rank results and currency/arcade balances are unchanged.
Moderator adjustments retain the actor, target and signed amount in the existing
interaction receipt; replays return the stored result.

The high-level reference is MEE6's [Community & Fun page](https://mee6.xyz/en/plugins/engagement-and-fun)
and [Premium page](https://mee6.xyz/en/premium), which describe XP, levels and role
rewards. The combination, exclusion and voice-accounting rules above are
Zetacord's explicit rules; those pages did not establish exact MEE6 voice or
multiplier behavior. There are no global cross-server XP accounts.

Reward safety reuses `src/administration/common.js` self-role checks. It checks
the bot's Manage Roles permission and hierarchy, rejects managed and protected
roles, and rejects privileged permissions at both guild and channel overwrite
levels. Configuration also checks the moderator's role hierarchy. Checks run
again immediately before each grant. A failed grant does not undo earned XP;
missing rewards are retried on later eligible message/voice XP earning events. Rewards are
cumulative, and enabling or changing a reward does not bulk-edit members.

### Manual points

| Command | Behavior |
| --- | --- |
| `/points balance member?` | Show a points balance. |
| `/points leaderboard` | Top ten positive points balances. |
| `/points adjust member amount` | Manage Server required. Add a positive amount or remove a negative amount. The recipient must be a current human member. |

Points are separate from XP and coins. Balances cannot become negative. Successful
adjustments retain the moderator ID, target ID and amount in the receipt table.

### Economy

| Command | Behavior |
| --- | --- |
| `/economy balance member?` | Show a coin balance. |
| `/economy daily` | Earn 100 coins on a rolling 24-hour cooldown. |
| `/economy work` | Earn a uniformly random 20–50 coins on a separate rolling one-hour cooldown. |
| `/economy pay member amount` | Transfer a positive amount to another current human member. |
| `/economy leaderboard` | Top ten positive coin balances. |
| `/economy shop page?` | List item IDs, names and prices; ten items per page. |
| `/economy stock id name price` | Manage Server required. Create, update or reactivate an item. |
| `/economy remove id` | Manage Server required. Remove an item from sale; preserve purchased inventory. |
| `/economy buy id quantity?` | Buy 1–100 virtual items, default 1. |
| `/economy inventory page?` | List the caller's item IDs, names and quantities; ten items per page. |

Economy commands are available without XP enrollment. Coins have no monetary value.
The shop has up to 25 active items, unlimited stock and no role grants or external
fulfillment. IDs use 1–24 lowercase letters, digits, underscores or hyphens; names
use up to 60 characters. Prices range from 1 to 1,000,000,000 coins. Inventory is
capped at 1,000,000 units per item/member. Removing an item preserves it in inventory;
updating a name updates that member's stored name on their next purchase.

### Giveaways

| Command | Behavior |
| --- | --- |
| `/giveaway start prize minutes winners? required-role?` | Manage Server required. Post a giveaway for 1 minute to 30 days, with 1–20 winners, default 1. Optionally require one role when entering. The announcement shows its ID and requirement. |
| `/giveaway wizard required-role?` | Manage Server required. Open a creation form for prize, duration in minutes and winner count; optionally select a required role before opening. Submit to post in the current channel. |
| `/giveaway settings color? label? emoji? reset?` | Manage Server required. Show or change defaults for new giveaways. Color is six-digit hex or `none`; label is 1–80 characters; emoji is one Unicode emoji or `none`. Use `reset:true` alone to restore all defaults. |
| `/giveaway enter id` | Enter an open giveaway; also available through its button. |
| `/giveaway leave id` | Withdraw your own entry while open or paused. You may reenter while open. |
| `/giveaway info id` | Show the prize, timer/status, winner count or result, entry count, your entry status and announcement link. |
| `/giveaway list status? page?` | List active (open or paused) giveaways by default, ten per page. Choose `all`, `ended` or `cancelled` to browse past results. Each row links to the announcement. |
| `/giveaway edit id prize? minutes? winners?` | Manage Server required. Change one or more fields while active. Minutes replace the remaining duration from now, or from the next resume while paused. Entries and the role requirement are retained. |
| `/giveaway pause id` | Manage Server required. Freeze the remaining timer and stop entries. Paused state survives restart. |
| `/giveaway resume id` | Manage Server required. Reopen entries and continue with the stored remaining duration. |
| `/giveaway cancel id` | Manage Server required. Stop an open or paused giveaway without selecting winners. Entries are retained; cancellation cannot be undone or rerolled. |
| `/giveaway end id` | Manage Server required. End early and select winners. Repeating end preserves the draw. |
| `/giveaway reroll id` | Manage Server required. Draw from entrants who have never won this giveaway. Must already be ended. |

Every `id` accepts a giveaway ID, its announcement message ID, or its Discord
message link. Lookup stays within the current server; links must also match the
stored channel. Commands reply privately except public creation announcements.

Wizard forms expire after 15 minutes. Each stored form is bound to its creator,
server and channel. Submitting checks Manage Server, posting permissions, the
required role's continued existence and numeric bounds again before creating a
public reply. A form can create only one giveaway; repeat submissions link to
that giveaway. A form retains its expiry across restart through the existing
interaction receipt store. Invalid or expired forms report a private error; run
the wizard again to correct the form.

Styling defaults apply only to new giveaways and are saved with each giveaway.
Changing or resetting server defaults leaves existing announcements unchanged.
The default appearance remains the original text post with an `Enter giveaway`
button. A configured color renders the post as an embed. Unicode button emoji
are supported; custom server emoji are not. Colored posts remain pending if
Embed Links is later revoked, and use the existing durable edit retry path.

Each server can have 20 open or paused giveaways. Each giveaway accepts up to 10,000 distinct
human member entries. Repeat clicks do not add entries. Entries close at the exact
stored deadline, even if the timer has not run. Button handlers verify the stored
channel, announcement ID and bot author, rejecting copied controls.
The insert itself enforces the deadline, unique member key and capacity, including
when different SQLite connections enter concurrently. A pause or deadline reached
during the role lookup is checked again before saving the entry.

For a required role, both slash and button entry fetch fresh server membership
before the database transaction. The member must hold that role at entry time.
The role requirement cannot change after creation. Losing the role later does
not remove an existing entry; roles are not rechecked during draws. All eligible
entries have equal weight. There is no administrator bulk-entry import.

Draws use `node:crypto.randomInt` without replacement. If fewer eligible entrants
remain than the configured winner count, all remaining entrants win. An empty
giveaway ends without winners; rerolling with no eligible entrants returns an
error. All previous winners remain excluded from subsequent rerolls. Membership
is established by the guild interaction when entering; it is not checked again
at draw time, so a departed member can win. Moderators can reroll when needed.

The original interaction reply is the announcement; the module never posts a
second announcement during retries. Draws and pending announcement versions are
stored before sending Discord updates. A failed edit does not redraw winners.
Retries use a one-minute exponential delay capped at one hour. Deleted messages,
deleted channels and revoked permissions leave updates pending until corrected;
`/giveaway info`, `/giveaway list status:ended` and `/giveaway end` still expose the durable result. There is no
automatic prize delivery.

Each tick processes at most 25 overdue draws and 25 pending announcement edits;
larger backlogs finish over later ticks. Overlapping ticks on the same connection
are ignored. Due giveaways resume from SQLite after restart. The application must
keep calling `tick`; ending time is not a guarantee of an immediate announcement
while the bot is offline.

The existing giveaway and entry tables are unchanged. An additive
`engagement_giveaway_options` table stores optional required roles and paused
remaining time; old giveaways default to no role requirement. Additive
`engagement_giveaway_settings` and `engagement_giveaway_styles` tables store
server defaults and each new giveaway's style. Older giveaways retain their
original appearance. Original store callers remain supported. Resume, edits,
cancellation and withdrawal use interaction receipts; announcement changes use
the durable edit retry path.

### Giveaway reference and limits

The first-party [GiveawayBot command reference](https://giveawaybot.party/)
documents setup/start, early ending, cancellation without a draw, running lists,
rerolls, and button/color customization. Its Premium link redirects to
[GiveawayBot's Patreon membership page](https://www.patreon.com/cw/discordgiveaways/membership),
which did not expose readable premium benefits during the December 6, 2026 review.
Pause/resume, editing and role requirements here are practical additions; this
is not a verified claim of matching GiveawayBot premium features.

Context-menu reroll, legacy prefix commands, weighted entries, scheduled/repeating giveaways and
automatic prize fulfillment are not implemented. The slash command is the
public command interface; timers use the existing dispatcher.

Recurring posts are deferred because the current delivery retry path edits an
already stored message. Repeated creation needs a durable occurrence record,
stable send nonce, recovery when Discord accepts a send but its response is lost,
and fresh creator/channel permissions for every occurrence. Interaction receipts
alone cannot prove that an ambiguous send did not publish a message. No recurring
send loop or automatic repost retry is enabled.

## Persistence and bounds

All member, settings, reward, shop, inventory, receipt, giveaway and entry records
include explicit guild keys. XP, points and coin balances are capped at
1,000,000,000; calculations stay within safe JavaScript integers. Leaderboard ties
sort by user ID and queries return at most ten rows.

Every successful interaction mutation uses `BEGIN IMMEDIATE`, a guild/interaction
unique receipt and synchronous writes. The receipt binds the action and actor,
retains the result, and returns that same result on replay. Transfers, purchases,
cooldown claims, configuration changes, entry creation and manual draws commit
atomically with their receipts. Failed operations roll back all writes and do not
consume a cooldown. Passive XP and scheduled draws use synchronous transactions
and persisted state checks. Database transactions never span Discord requests.

Discord edits and role changes are separate external operations. An interaction
may commit even when its final reply fails; receipts protect committed writes from
duplicate delivery. Giveaway announcement edits retry durably. Reward roles retry
only when a member next earns XP. The in-process delivery locks protect one bot
process; run one active dispatcher/timer process for a given database. There is
no distributed Discord delivery lease for multiple bot processes.

The tables retain user IDs, XP, balances, inventory, enrollment, cooldown times,
XP rule targets and active voice channel/cursor data,
interaction receipts and giveaway history. No message content, birthdays, access
tokens or credentials are stored. Receipts and completed giveaways are not pruned
automatically; retaining receipts preserves replay protection. Back up and manage
retention alongside the application's database. Withdrawing from XP is not data
deletion.

Use `/birthday` for server birthdays and `/arcade achievements` for gameplay achievements. The XP and economy modules do not include external ranking imports, automatic reward-role removal, shop role fulfillment, public balance sharing or administrator coin minting.

## Validation

Run `node --test test/engagement.test.js test/giveaway*.test.js test/xp*.test.js`.

The focused tests use in-memory SQLite, a temporary file shared by four worker
connections for entry capacity/uniqueness checks, and Discord mocks. They cover schema
serialization, guild isolation, opt-in and cooldown rules, caps, receipt replay,
rollback, coin conservation, purchases, permissions, role safety, giveaway
deadlines, unique entries/draws, rerolls, restart initialization, delivery retry
and message length limits, pause/resume/edit/cancel transitions, role-gated entry,
withdrawal, message-link lookup, active-list pagination, modal binding/expiry and
validation, lost permissions, persisted style defaults, moderator XP adjustments,
role/channel policies, voice eligibility and reconnect/gap/duplicate accounting.
These tests do not verify live Discord API behavior or
the application's dispatcher, gateway intents or timer wiring.
