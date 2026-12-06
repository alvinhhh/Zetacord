# Character arena

The arena uses characters members already own in the server's collection. It adds original fantasy combat, personal character training, and separate competitive records. It does not change collection ownership, claims, rolls, gems, keys, favorites, notes, or trades.

## Commands

- `/arena select id`: select a character currently owned in this server.
- `/arena profile member`: show selection, training, collection-key count, and arena record. Member is optional.
- `/arena train`: complete one free drill for the selected character, at most once per hour per member/character.
- `/arena challenge member`: offer a duel using both members' selected characters.
- `/arena status`: show the current or most recent match privately.
- `/arena resume`: publish fresh controls for the current match in its original channel.
- `/arena rankings`: show the server's top ten arena records privately.

Slash responses are ephemeral. Challenge and resume commands also publish a bot message in the channel with controls for the two players. All messages suppress mentions, including member, role, everyone, and reply pings. Both players must be human guild members who can view and send messages in the arena channel. Text and announcement channels are supported; threads and DMs are not. The bot needs View Channel, Send Messages, and Embed Links.

Players select before challenging. A member can participate in one pending or active match at a time. Selection and training are locked for both participants until it ends. Challenges have a one-minute cooldown per challenger, and a server may have at most 100 live matches. No character is staked or transferred. The invited member chooses Accept or Decline; only the challenger can Withdraw an unanswered challenge. Challenges expire after five minutes without affecting records.

## Original combat rules

Each fighter starts with 90 vitality, zero focus, and no ward. Up to 20 personal drills add two maximum vitality per drill and one Strike power per four drills. Strike starts at 12 power and reaches 17. Training belongs to the member/character pair, so it does not move with a traded character. It remains available if the same member later reacquires that character. Collection keys are displayed for reference and do not affect combat or get consumed.

The starting player is chosen randomly when the recipient accepts. Subsequent turns alternate. There are four abilities:

| Ability | Effect |
| --- | --- |
| Strike | Deal Strike power damage and gain one focus, up to three. |
| Ward | Replace the current ward with 14 protection and gain one focus, up to three. |
| Arc | Spend two focus to deal Strike power plus 14 damage. A ward can absorb at most half that attack's raw damage. |
| Mend | Spend two focus to restore up to 18 missing vitality. |

Ward protection absorbs damage and decreases by the amount absorbed. Repeated Wards replace rather than stack protection. Focus never exceeds three. Arc and Mend are unavailable without two focus. Vitality stays between zero and the fighter's maximum.

A fighter reaching zero vitality loses. Combat ends after at most 24 actions; the higher remaining vitality percentage wins, with equal percentages producing a draw. The active player can Concede. Each turn has a three-minute clock, bounded by a total match deadline 30 minutes after challenge creation. Expiry closes the match without awarding points or losses; it does not award a timeout win.

## Rankings

Rankings are server-local and separate from the collection economy. A rated win earns three points, a draw earns one point per member, and a loss earns zero. Wins, losses, and draws are tracked. Existing points are never deducted. The top ten are ordered by points, then wins, then member ID.

A match must have at least two completed actions to affect rankings. Immediate concessions and all declined, withdrawn, expired, or invalidated matches are unranked. The same pair of members can receive a ranked result at most once per hour; other duels remain playable. This is a casual leaderboard, not protection against coordinated alternate accounts. Ranking updates commit atomically with the terminal match state and cannot be replayed by old controls.

## Ownership, controls, and recovery

Every button binds a random match ID and current revision. The handler also verifies the configured guild, original channel, recorded message ID, participant, and current turn. Challenge controls additionally bind the recipient or challenger as appropriate. Each accepted action increments the revision; copied, stale, replayed, or simultaneous duplicate clicks cannot act twice. A live ownership check occurs at challenge creation, acceptance, resume, and every combat action. Loss of ownership, membership, or required player channel access closes a match without ranking changes when the next action checks it. Transferred characters retain their collection behavior.

Match snapshots, training, selected characters, clocks, rankings, and rating cooldowns persist in SQLite. Restarting the bot does not restart a turn, reset a clock, or discard an active duel. Existing controls work while their message and revision still match. The startup hook and normal feature tick expire overdue matches. A stale board may remain visible until someone checks status or resumes; its buttons still reject expired actions.

Use `/arena resume` when a board was deleted, a delivery failed, or controls need to be republished. Either participant can do this in the original channel, at most once every 30 seconds per match. Resume binds a newly published bot message and invalidates previous controls without extending the clock or resetting combat. If the original channel is unavailable, the match must expire; resume does not move a duel into another channel. A Discord message update can fail after the game move commits. Status and resume show the committed state without replaying the action.

Database changes commit before Discord messages are sent or edited. An interrupted challenge publication may leave a pending match without a recorded message; resume recovers it, or the five-minute expiry releases both members. A process-local guild queue serializes arena operations, and database revision checks protect turn and result updates. Run one bot process per database; separate processes are not coordinated for challenge creation or control publication.

## Integration and verification

Register `require('./arena')` as a feature in `src/catalog.js`, after the collection feature so its tables are initialized. Exports are `commands`, `component`, `init(db)`, `ready(client, context)`, and `tick(client, context, now)`. Existing interaction routing and scheduled feature hooks provide the required wiring. No additional gateway events or dependencies are required.

Arena tables are separate from `cards`, `card_owners`, `card_players`, and `card_preferences`. The feature reads existing ownership and character metadata, and reads collection-key counts for profiles. It writes only its own `arena_*` tables. Tests use mocked Discord objects and real SQLite, including restart recovery, ownership invalidation, replay binding, turn limits, ability costs, expiry, leaderboard idempotence, and unchanged collection assets. Live Discord delivery and permission behavior require deployment verification.

## Server character catalog

Use `/collection add` for a single character. To import a catalog, set the guild ID in local configuration and prepare a JSON array:

```json
[{"id":"crest","name":"Crest","series":"The Crossing","pool":"game"}]
```

Preview with `node --env-file-if-exists=.env scripts/import-characters.js characters.json --dry-run`, then remove `--dry-run` to apply. Existing identical characters are skipped. Conflicting IDs abort the batch. Pools are `anime` and `game`. IDs use lowercase letters, numbers, underscores or hyphens. Manage Server can use `/collection artwork` to attach a PNG, JPEG, WebP or GIF up to 1 MiB to a character for this server. Rolls and character details display the saved image.
