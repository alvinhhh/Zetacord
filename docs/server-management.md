# Server management

Self-hosted role menus, delayed autoroles, staff event feeds, invite estimates and aggregate activity. Configuration and jobs use the shared `node:sqlite` `context.db` connection. Tables use the `sm_` prefix, and every record is scoped to `context.config.server.id`. Call `init(db)` before events. Run one bot process per database.

## Commands

All responses are ephemeral and suppress mentions. Configuration fetches the operator's current membership. **Manage Server** is required; role-menu and autorole configuration also require **Manage Roles**. The configured bot-owner ID does not bypass these checks. Selecting a destination requires the operator's **View Channel** and **Manage Channels** there.

| Command | Behavior |
| --- | --- |
| `/rolemenu create name channel mode transport [title] [max-selections]` | Create an unpublished menu. Mode is `single`, `many`, `sticky` or `remove-only`; transport is `buttons` or `reactions`. Pick-many limits range from 1 to 20, default 20. |
| `/rolemenu option name role [label] [emoji] [requires] [excludes] [joinable]` | Add/update a role option. Requirements/exclusions accept up to ten space-separated role IDs each. Reaction options require a Unicode emoji or an emoji from this server. |
| `/rolemenu remove-option name role` | Unlist an option without changing members' current roles. |
| `/rolemenu publish name [max-selections]` | Send controls, bind their message ID and retire the previous binding. Optionally set/update a pick-many limit without replacing the menu or its options. |
| `/rolemenu list`, `/rolemenu remove name` | List menu state or remove configuration. Removing a menu retains existing member roles. |
| `/rank list`, `/rank join role`, `/rank leave role` | Discover/join/leave options explicitly marked joinable, using the same menu policy. |
| `/servermanage autorole set role seconds` | Assign a safe role after a delay of 1–604,800 seconds following future human joins. |
| `/servermanage autorole list`, `autorole remove role` | Inspect configuration or cancel an autorole. |
| `/servermanage feed set channel [events]`, `feed off` | Configure/disable a private metadata feed. Event types are comma-separated `member,audit,channel,role,message`; all are enabled by default. |
| `/servermanage invites member` | Staff-only results for a member's latest five recorded joins, including explicit uncertainty reasons. Active invite codes are not displayed. |
| `/servermanage activity metric [days]` | Staff-only lifetime recorded total and UTC daily values for 1–30 days, default seven. |
| `/servermanage milestone set metric threshold channel`, `milestone remove metric threshold` | Post once when a recorded lifetime total reaches a threshold. Metrics: `messages`, `joins`, `leaves`, `voice_minutes`. |

## Role policy

There are at most 20 menus, 20 options per menu, 20 autoroles and 20 milestones. Each option role belongs to one menu. Option edits invalidate the published binding until an administrator publishes again. Controls on replaced, removed or unpublished messages are inert. Failed deletion of an old panel does not reactivate it. Menu removal remains available when its channel has been deleted.

Menu modes apply to buttons, reactions and joinable rank commands:

| Mode | Behavior |
| --- | --- |
| `single` | Buttons toggle a role. Selecting another option removes the menu's other roles. Reaction add/remove events grant/relinquish the option. |
| `many` | Buttons toggle independent options. Reaction add/remove events grant/relinquish an option. The maximum applies to currently held options from this menu, including roles granted manually; unrelated roles do not count. |
| `sticky` | Buttons and adding a reaction only grant the option. Repeated clicks and removing a reaction retain the role. No clear button is published; crafted clear controls and `/rank leave` are rejected. |
| `remove-only` | Clicking an option or adding its reaction only relinquishes it. An unheld option is never granted. Removing a reaction does nothing. `/rank join` is rejected; `/rank leave` remains available. |

Single, pick-many and remove-only buttons also include **Clear roles**, subject to prerequisites. Unrelated roles are preserved in every mode. Reaction marks are not synchronized after role changes; the member's actual roles are authoritative. A rejected reaction selection can leave its reaction mark present, so remove and add the reaction again after making room. Reaction rejections are silent; buttons and rank commands return an error.

Set a pick-many cap during creation or with `/rolemenu publish name max-selections`. Republishing binds the cap and controls together and invalidates old controls. Omitting the option retains the saved cap; menus created before this setting retain the previous maximum of 20 options. Lowering a cap never removes existing member roles. Members above the cap can relinquish roles but cannot gain another menu option until they make room. Caps are checked under the existing per-member lock, including simultaneous button, reaction and rank requests.

Sticky means add-only through these controls, rather than permanent ownership: staff can still remove the role, and the member can use the control to regain it afterwards. The bot does not restore it automatically after a member leaves/rejoins. Remove-only does not strip roles automatically. Changing a menu's mode or channel still requires removing and recreating its configuration; existing member roles are retained.

Prerequisites require all listed roles; exclusions forbid any listed role. The prospective result is checked against every held option across all configured menus. Leaving a role required by another held option is blocked. These conditions are enforced during menu/rank actions, not continuously after moderator changes. Rank commands require a published menu and access to its channel. Menus are limited to public, non-NSFW text/announcement channels where `@everyone` has view/history permission and no overwrite denies either permission. Threads are excluded.

Roles must be below the bot and configuring operator, except the guild owner has no operator hierarchy limit. The bot must have **Manage Roles**. Managed roles, `@everyone`, configured `member`, `muted` and `support` roles are reserved. The shared administration self-role allowlist rejects guild and channel-overwrite moderation/administrative permissions. Additional checks reject roles that unlock restricted view/history/connect access through effective channel permissions or explicit overwrites. These checks run at configuration and again during assignment/removal. They do not automatically undo roles granted before a later administrator policy change.

Human recipients must be below the bot's highest role, must not be the guild owner, and must have completed membership screening. Current membership is fetched with `force: true`. Mutations are serialized per member in this process; they use individual role add/remove calls, never replacement of the member's full role set. Discord role operations are not atomic: failed requests can leave a single-choice change partially applied, especially after removals. Check current roles before retrying.

Delayed autorole jobs persist across restarts and bind to the member's original join timestamp. Departures, a changed join timestamp, configuration removal/change and newly unsafe roles cancel pending jobs. Changes to an autorole cancel its queued jobs and affect future joins only. Screening/transient failures retry up to ten attempts with delays of 1 minute through 1 hour; jobs are discarded after exhausting those attempts. Jobs process at most 25 per tick. There is no retroactive assignment, failed-job browser or automatic retry of discarded jobs. Role grant/retry state is not a moderation audit substitute.

## Staff feeds and invite estimates

The destination must be a guild text/announcement channel where `@everyone` cannot view. Configure staff-only role/member overwrites explicitly; the bot does not prove that every reader is staff. Privacy and bot posting permissions are checked again on every delivery. Reconfiguration/off discards queued events. Events already being sent can still complete.

Feeds contain event type and IDs only: member arrivals/departures, member-role changes, audit action number/executor/target, role changes, public channel changes, and public message edit/delete IDs. No message bodies, attachments, names, audit reasons/changes, webhook URLs or active invite codes are copied. Private/NSFW/thread message and channel events are omitted. Audit entries can include private target IDs in the deliberately configured staff channel. Correlation of an audit executor with a separate gateway event is not attempted. Invite estimates on join events identify an inviter only when supported by an observed counter change.

Invite snapshots need **Manage Server** and live invite-fetch access. Vanity counters are fetched separately when a vanity code exists; vanity joins never invent an inviter. Exactly one increment of exactly one previously observed invite, without resets/deletions/concurrent pending joins, can produce `attributed`. Vanity increments produce `vanity`. Multiple uses/codes, deleted or expired invites (including consumed single-use invites), unseen used codes, counter resets and concurrent joins produce `ambiguous`. Unavailable/startup/restarted baselines or no increment produce `unknown`. A no-increment join invalidates the baseline so a later counter update is not confidently attached to the next member. Invite creation with zero uses can establish a new code's baseline.

Discord does not attach the invite code to member-join events. Results are estimates, not proof of causation: delayed updates, missed gateway events and concurrent external actions can prevent reliable attribution. Ready/resume refreshes discard offline counter deltas. The bot does not guess from a deleted invite, vanity owner or the most recent inviter. Results retain join/member/inviter IDs and observed codes privately in SQLite for 30 days. Current code/use snapshots remain until replaced. Protect the database and backups.

Feeds queue at most 1,000 events per guild and drop new events beyond that cap. Delivery processes 25 events per tick with five attempts, exponential retry and then discard. Stable event IDs accompany posts. A crash after Discord accepts a send but before SQLite records completion can duplicate a post; this is at-least-once delivery, not a lossless audit archive.

## Activity boundaries

Messages count human, non-webhook, non-system messages in the same public text channels permitted for menus. Bots, private/NSFW channels and all threads are excluded. No Message Content intent or content storage is needed. Replayed message/join/leave events are deduplicated for three days using identifiers. Joins/leaves count human gateway events with a known join timestamp; startup does not reconstruct history.

Voice minutes count time connected to public voice/stage channels with no view/connect-denying overwrite, excluding bots, deafened members and suppressed stage audience members. Muting does not exclude connected time. Sessions are flushed by voice changes and maintenance and split at UTC midnight. A newly private channel causes its unflushed interval to be discarded. Ready/resume resets the session start; disconnect suspension discards unflushed time. Offline duration is never reconstructed. Accurate live gateway/cache maintenance is required.

Daily aggregates persist for 90 days; lifetime totals remain until administrator database cleanup. No message text or per-member activity leaderboard is retained. Active voice sessions temporarily retain member/channel IDs. Milestones use public destinations and recheck access, suppress mentions and retry failed delivery at most once per ten minutes. A threshold already reached posts on the next maintenance tick. Updating an existing threshold does not reset its announced state; removing/recreating it does. A crash during send may duplicate an announcement. No channel-renaming counters, temporary voice channels or starboard are implemented here; those remain in member-tools.

`/servermanage activity format:chart` renders the selected UTC series as a downloadable PNG. The text format lists daily values.

## Integration

Add `require('./server-management')` to the catalog. The feature exports `commands`, `init`, `ready`, `memberAdd`, `memberRemove`, `message`, `reaction`, `reactionRemove`, `component`, `voiceStateUpdate`, `tick`, and the additional hooks below. Each command uses `{ data, execute(interaction, context) }`. `component` returns false for unrelated controls; `reaction`/`reactionRemove` return false for unrelated panels/emojis.

| Discord event | Feature call |
| --- | --- |
| Client ready | `ready(client, context)` before normal maintenance |
| Guild member add/remove | `memberAdd(member, context)` / `memberRemove(member, context)` |
| Message create | `message(message, context)` |
| Message reaction add/remove | `reaction(reaction, user, context)` / `reactionRemove(reaction, user, context)` |
| Interaction create | `component(interaction, context)` for buttons |
| Voice state update | `voiceStateUpdate(oldState, newState, context)` |
| Guild member update | `memberUpdate(oldMember, newMember, context)` |
| Guild audit log entry create | `auditLogEntryCreate(entry, guild, context)` |
| Invite create | `inviteCreate(invite, context)` |
| Channel create/delete | `serverEvent('channelCreate' or 'channelDelete', channel, context)` |
| Channel update | `serverEvent('channelUpdate', newChannel, context)` |
| Role create/delete | `serverEvent('roleCreate' or 'roleDelete', role, context)` |
| Role update | `serverEvent('roleUpdate', newRole, context)` |
| Message delete/update | `messageDelete(message, context)` / `messageUpdate(oldMessage, newMessage, context)` |
| Shard disconnect/configured guild unavailable | `suspend(context)` immediately to invalidate invite and voice baselines |
| Shard resume/configured guild available | `ready(client, context)` to establish fresh baselines |
| Every 15–30 seconds | `tick(client, context, Date.now())` |

Check configured-server scope before forwarding. Fetch reaction/message/user partials before forwarding reactions. Supply full cached/fetched member role sets for member updates. There is no bulk-message-delete hook; forward each available message to `messageDelete` if wanted. Invite deletion intentionally does not erase the previous snapshot: the next join needs to detect its disappearance. No historical audit-log fetch/poll is performed.

Required intents depend on enabled functions: `Guilds`, privileged `GuildMembers`, `GuildMessages`, `GuildMessageReactions`, `GuildVoiceStates`, `GuildInvites`, and `GuildModeration` for live audit entries. Enable privileged Guild Members in the developer portal. **View Audit Log** is required for live audit events; **Manage Server** is required for invite snapshots. Role management needs **Manage Roles** and hierarchy. Posting needs **View Channel**, **Send Messages**, **Embed Links**, plus **Read Message History** and **Add Reactions** for reaction menus. Use message/channel/reaction/user partials for uncached reactions/deletions. Suppress and sanitize event errors through the host's existing error handler, including rejected ready/tick promises.

Tick calls do not overlap on the same connection. Activity maintenance runs at most once per minute; role jobs and feeds run every tick. There is no cross-process lease. Register the new slash commands after integration. This implementation does not modify the catalog or host dispatcher.

Run focused verification with `node --test test/server-management.test.js`. Tests use real in-memory SQLite and mocked Discord objects; they establish local behavior, not live gateway delivery or server permission configuration. A Discord smoke test remains necessary.
