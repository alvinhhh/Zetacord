# Server workflows and managed embeds

`/workflow` configures bounded event rules. `/managedembed` creates and maintains one recorded bot message per configuration. Both require Manage Server in the configured guild, fetched again when an action runs. Configuration and cooldowns are stored in SQLite.

The feature patterns draw from [YAGPDB custom commands](https://github.com/botlabs-gg/yagpdb-docs/blob/master/commands/custom-commands.md), [Dyno autoresponders](https://docs.dyno.gg/modules/autoresponder), [Carl-bot embeds](https://carl.gg/about), and [MEE6 variables](https://github.com/Mee6/Mee6-documentation/blob/master/docs/commands_variables.md). Zetacord uses its own declarative schema. It does not interpret those bots' scripting languages or import their configurations.

## Workflow commands

- `/workflow set name json`: create or replace and enable a rule.
- `/workflow show name`: download the complete saved configuration as JSON.
- `/workflow list`: list rules, enabled state, and last failures.
- `/workflow enable name enabled`: enable or disable; enabling revalidates references and transfers runtime authority to the configuring member.
- `/workflow remove name`: remove the rule; it does not undo completed actions.

Example: alert a staff channel when a member reacts to a particular message:

```json
{
  "event": "reaction-add",
  "conditions": {
    "channels": ["100000000000000005"],
    "messageId": "100000000000000008",
    "emoji": "✅"
  },
  "actions": [
    {
      "type": "send",
      "channel": "100000000000000006",
      "text": "{user.name} reacted {emoji} in {channel}. Message: {message.id}"
    }
  ],
  "cooldownSeconds": 30
}
```

Supported events:

| Event | Source and behavior |
| --- | --- |
| `message` | A new human message |
| `message-edit` | A message whose content changed |
| `message-delete` | A deleted message with an available author; unavailable content cannot match text conditions |
| `member-join`, `member-leave` | Member arrival or departure; no source channel |
| `reaction-add`, `reaction-remove` | Human reaction; emoji is the custom emoji ID or exact Unicode string |
| `voice-join`, `voice-leave`, `voice-move` | Channel transitions; mute/deafen changes are ignored |

Conditions are optional and combined with AND. `roles` matches any listed role; `withoutRoles` excludes any listed role. Each ID list allows at most 10 entries. Role conditions fetch current membership and are unavailable for departures. `channels` matches the message/reaction channel, the destination for a voice move/join, or the previous channel for a voice leave. Member events cannot use it.

`contains` performs a literal case-insensitive message substring comparison. `hasAttachment` is a boolean for message events. `emoji` and `messageId` apply to reaction events. `minimumAccountAgeHours` and `maximumAccountAgeHours` compare the Discord account creation time, from 0 to 876000 hours. Missing required event data fails the relevant condition. No regular expressions run.

Each rule has 1–3 actions:

```json
{"type":"send","channel":"100000000000000006","text":"{event}: {user.name}"}
```

```json
{"type":"embed","channel":"100000000000000006","embed":{"title":"Member event","description":"{user.name} · {event}","color":3447003}}
```

```json
{"type":"role-add","role":"100000000000000007"}
```

`role-remove` uses the same shape. Role actions require Manage Roles for the configuring member and bot. Roles must be unmanaged, have no server permission bits, and sit below both. The target must be a current, manageable, ordinary member below the configuring member, excluding the owner, bots, and members with Manage Server. Departures and message deletions cannot change roles. Channel overwrites on a role still determine what that role grants; review them before configuring a role action.

A rule cooldown is 5–86400 seconds (default 30), shared across all members. There is also a one-second server cooldown and a five-second destination-channel cooldown. At most one workflow starts per server per second; rules are considered alphabetically, so use multiple actions when several actions must respond together. Cooldowns are claimed atomically before execution and survive restart. Failures consume the claimed cooldown and do not replay. Actions run in order, stop on failure, and are not transactional: earlier successful actions remain applied. Failed rules record a short sanitized error and do not prevent later rules from being examined.

## Templates and embeds

Templates substitute these tokens once:

`{event}`, `{server}`, `{server.count}`, `{user}`, `{user.id}`, `{user.name}`, `{channel}`, `{channel.id}`, `{message.id}`, `{message.content}`, `{emoji}`, `{voice.before}`, `{voice.after}`.

Unavailable values become empty strings; unknown tokens remain literal. Substituted names and content never become instructions. Message content input is capped at 1000 characters. Text output is capped at 2000 characters. All sends and edits disable user, role, everyone, and reply pings through `allowedMentions`.

An embed accepts `title` (256 characters), `description` (4096), integer `color` (0–16777215), `footer: {"text": "..."}` (2048), and up to 10 `fields` with `name` (256), `value` (1024), and optional boolean `inline`. Combined text is capped at 6000 characters, including after rendering. No URL, image, thumbnail, author, webhook, components, attachment, executable code, shell, external fetch, or recursive template fields are accepted. Links typed inside ordinary text remain ordinary Discord text; the bot does not request their URLs.

Configuration JSON is limited to 6000 characters. Each server may save 50 workflows and 50 managed embeds.

## Managed embeds

- `/managedembed create name channel json`: publish an embed and save its message ID.
- `/managedembed edit name json`: replace its specification and edit the same message.
- `/managedembed refresh name`: render the saved specification again and edit the same message.
- `/managedembed delete name`: delete the recorded message and its configuration.
- `/managedembed list`: list configurations, recorded IDs, and failures.

Example embed JSON:

```json
{
  "title": "Server information",
  "description": "Members: {server.count}",
  "color": 3447003,
  "fields": [{"name":"Help","value":"Ask in the support channel.","inline":false}],
  "footer": {"text":"{server}"}
}
```

Refresh is explicit, with no timer. Managed embeds render guild/channel values; member/message/voice values are empty. Editing cannot move a message to another channel or target an arbitrary message ID. The recorded message must belong to this bot in its recorded channel. Missing messages are not recreated by refresh; delete the configuration and create again. Delete removes stale configuration when Discord reports that the message is already gone.

Each mutation rechecks the acting member's guild and channel permissions and the bot's channel permissions. Send Messages and Embed Links are required for both; the bot also needs Read Message History. In-process updates to the same managed embed are serialized by rejection while busy. Creation persists intent before sending. If delivery is interrupted before the message ID is recorded, the configuration remains without a message ID; delete it explicitly before recreating, and check the channel for an uncertain delivery first.

## Event integration and limits

Register `require('./workflows')` as a feature in `src/catalog.js`. Its `init(db)` participates in the normal state setup. It exports `message`, `messageUpdate`, `messageDelete`, `memberAdd`, `memberRemove`, `reaction`, `reactionRemove`, and `voiceStateUpdate` with the signatures already used by `src/events.js`. Every hook returns false or no handled result, so it does not suppress other features.

The dispatcher removes messages matched by the deletion filter before running workflows. Eligible messages can run a workflow and a text command. A join-policy kick ends onboarding before join workflows run. Configure event delivery/intents and Message Content access for the desired data; partial or uncached deletions may lack author/content, and only events Discord actually delivers are evaluated. No offline replay or gateway-event deduplication is provided; persistent cooldowns bound duplicate delivery. Run one bot process per database. These tests use mocked Discord objects and SQLite; live Discord delivery and permissions require deployment verification.

For every workflow action, the original configuring member must still have Manage Server and destination Send Messages (plus Embed Links for embeds). Both the member and bot must still have access to every actual source channel; message/reaction sources also require Read Message History. Voice moves check both old and new channels. The bot rechecks authority, hierarchy, and the stored rule revision before each external mutation. Revoked permissions stop later actions; completed actions cannot be rolled back.
