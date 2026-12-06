# Member and server tools

These tools use the shared `node:sqlite` `DatabaseSync` connection in `context.db`. All records are scoped to `context.config.server.id`. Call `init(db)` before dispatching events. Tables use the `mt_` prefix; initialization is idempotent. Run one bot process per database.

## Commands

| Command | Behavior |
| --- | --- |
| `/reminder add minutes text` | Schedule a direct message, from one minute to one year away. |
| `/reminder list`, `/reminder cancel id` | View pending/failed reminders or cancel your own pending/failed reminder. |
| `/afk set [reason]`, `/afk clear` | Publish an away reason when mentioned; your next normal server message clears it. |
| `/highlight add keyword` | Consent to direct-message alerts for literal, case-insensitive text. |
| `/highlight list`, `/highlight remove keyword`, `/highlight clear` | Review or withdraw your subscriptions. |
| `/form list`, `/form submit name` | Open a single-response modal and queue its response for the configured staff channel. |
| `/servertools starboard set channel threshold`, `starboard off` | Configure or disable starred message links. |
| `/servertools forms create name prompt channel`, `forms remove name` | Create/update or remove a staff form. |
| `/servertools voice set lobby limit`, `voice off` | Configure a join-to-create voice lobby or stop room creation. |
| `/servertools counter set kind channel`, `counter remove kind` | Display Discord membership, channels, roles, boosts, emoji, stickers or external metrics in a voice channel name. Use `counter list` to see configured channels. |

All command acknowledgments are ephemeral. Configuration requires a freshly fetched member with **Manage Server**. Selecting a channel also requires the operator's **View Channel** and **Manage Channels** there. Discord's default slash-command permission setting is supplemented by these runtime checks. These tools never assign roles or give room creators extra permissions.

## Event integration

The registered member-tools module exports the following hooks.

```js
{ commands, init, message, tick, reaction, reactionRemove, voiceStateUpdate, component }
```

Each command exports `{ data, execute(interaction, context) }`. The existing interaction dispatcher can route both slash commands and modal submissions through the feature's `component`. It returns `false` for unrelated interactions and `true` for recognized form submissions.

Zetacord forwards these events after checking the configured server.

- `MessageCreate` → `message(message, context)`, in addition to existing message handling.
- `MessageReactionAdd` → `reaction(reaction, user, context)`.
- `MessageReactionRemove` → `reactionRemove(reaction, user, context)`.
- `VoiceStateUpdate` → `voiceStateUpdate(oldState, newState, context)`.
- On ready, and every 15–30 seconds → `tick(client, context, Date.now())`.

Fetch partial reactions, messages and users before forwarding reaction events. Log event errors using the application's existing sanitized error handler. Catch interval errors as well. The tick function guards against overlapping calls on its database connection. It processes up to 25 reminders and 25 form deliveries per tick; maintenance checks up to 25 starboard records per minute and rotates through the rest. Voice cleanup runs once per minute and on voice moves. Counter updates run at most once per ten minutes, including failed attempts.

Required gateway intents: `Guilds`, `GuildMessages`, `MessageContent`, `GuildMessageReactions`, and `GuildVoiceStates`. Enable the privileged Message Content intent in the developer portal for AFK/highlight message handling. `GuildMembers` is recommended for current membership counts and requires its developer-portal toggle. `GuildPresences` and `DirectMessages` are not needed. Use `Partials.Message`, `Partials.Channel`, `Partials.Reaction`, and `Partials.User` for uncached reaction events.

## Permissions and privacy

**Highlights.** Subscriptions can only be created for the invoking user, with ten keywords per member. Each match fetches the recipient's current membership and the source channel, then requires effective **View Channel** and **Read Message History**. Threads also require parent-channel read access; private threads additionally require explicit thread membership or **Manage Threads**. Removed members and failed permission checks receive nothing. Consent is checked again after these requests. Alerts contain only a message link, without source text, attachments, author identity, keyword text or channel name. Discord enforces access again when opening the link. There is a maximum of one alert per recipient per minute and 20 recipients per message; delivery failures are not retried.

**Starboard.** Only ordinary, non-NSFW guild text channels qualify, for both source and destination. `@everyone` must have effective view/history permission, and *any* view/history-denying overwrite disqualifies the channel. All threads are excluded. The bot also needs source view/history and destination view/history/send permissions. Posts contain a count and a non-previewing message link; no original text, embeds, attachments, author identity or source channel name is copied. The threshold is 2–20 human reactions, excluding bots and the source author. Voters are sampled from at most 100 fetched reaction users, so busy messages can be undercounted. Bot/webhook-authored messages and messages already in the board channel are excluded. Removing a star below threshold removes its board post. Maintenance also checks thresholds, including bulk reaction clears and missed events, and removes tracked links after disabling/reconfiguring the board, source deletion, or permission changes; removal can be delayed by Discord permissions or outages. Counts displayed on surviving posts refresh on reaction events. Missing access retains the cleanup record for a later attempt.

**Forms.** A configured form has a 1–30 character public name and a response label of up to 45 characters. Its destination must be a guild text channel where `@everyone` cannot view; administrators must select a channel with appropriate staff-only role overwrites. The bot needs view/send/embed permissions. That destination check runs again before delivery, so a newly public destination is rejected. Submissions include the submitting member's ID and a stable submission ID. They do not include the channel where the form was opened. Modal tokens are random, expire after ten minutes, are bound to a guild/member, and are consumed transactionally with the saved submission. Up to three modals can be open per member, ten forms can be submitted per member per day, and twenty forms can be configured. Responses are limited to 2,000 characters. Removing a form or changing its destination cancels undelivered submissions; an already in-flight Discord send may still complete.

**Voice rooms.** The bot needs view/connect/move-member/manage-channel permissions in the lobby and sufficient permission to create channels in its category. New rooms copy the lobby's explicit permission overwrites, parent category and configured member limit. No owner-specific overwrite is added. A returning owner reuses their tracked room only if they still have view/connect access there. The system creates at most 25 tracked rooms per server, with a one-minute creation cooldown per owner. Only tracked, empty voice rooms are deleted, after a minimum 30-second age; lobby and unrelated channels are never deleted. Both channel member and guild voice-state caches must report the room empty. Keep Guild Voice States enabled so those caches are maintained. Missing access preserves ownership records; confirmed channel deletion releases them. Stopping creation leaves occupied rooms intact and continues empty-room cleanup.

**Counters.** Counter channels must be existing guild voice channels, separate from the lobby and tracked temporary rooms. The bot needs view/manage-channel permissions. Removing a counter stops renames and retains the channel and its last name. The members count includes bots; the channels count includes categories and excludes active/archived threads not returned by the guild-channel endpoint; the roles count includes `@everyone` and managed roles. This feature does not create counters or change connect permissions.

Use `slot` to add another channel for the same metric. Omitting it selects the original channel for that kind. Each server supports 25 counter channels. A name template accepts `{count}` with plain, grouped, or compact notation. For example, use `kind:role` and one named slot per region to display regional membership.

External counters take a public source. Use `github-stars` with an owner/repository, `steam-players` with an app ID, `bluesky-followers` with a handle, or `youtube-subs` with a channel ID. Subscriber counts use a YouTube Data API key from `YOUTUBE_DATA_API_KEY` and reflect the publicly reported, rounded count. When a service is unavailable or hides its count, the channel keeps the previous name.

All automated sends suppress mentions, including mentions in user-supplied reminder, AFK or form text.

## Delivery and storage limits

Reminders and form deliveries survive restarts. A job is leased while delivering and becomes eligible for retry after a five-minute expired lease. Transient failures use exponential delays, with five attempts total. Closed reminder DMs fail immediately; failed reminders appear in `/reminder list` and can be canceled/rescheduled. A reminder currently being delivered cannot be canceled. Each user can have 25 pending reminders.

Discord and SQLite do not share a transaction: a process crash after Discord accepts a send but before SQLite records success can cause a duplicate. Stable reminder/submission IDs identify those duplicates. Run one process per database; process-local locks protect starboard and room creation. A crash between voice-channel creation and recording its ID can leave an untracked channel requiring administrator cleanup. The bot never searches for and deletes untracked channels by name.

Delivered reminder and submission bodies are erased from the database. Terminal reminder records are removed after 30 days from their latest scheduled attempt; terminal form records after 30 days from submission. Failed bodies are retained until that cleanup, with no staff browsing/retry command in this version. Pending work, opt-in keywords, AFK reasons and feature configuration persist until delivery, removal or an administrator's database cleanup. Protect the database and backups as server data. Bot removal, deleted staff messages and Discord outages cannot be repaired automatically beyond these bounded retries.

Run the isolated tests with:

```sh
node --test test/member-tools.test.js
```

The tests use real SQLite and mocked Discord objects. They cover persistence/recovery, consent, effective read permission gates, private-thread membership, mention suppression, star thresholds/removal, form identity/replay/expiration and routing, configuration authorization, voice ownership/cleanup, and counter throttling. A real Discord server smoke test is still required to verify gateway settings and channel permissions.
