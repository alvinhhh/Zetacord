# Automation

Automation uses Discord.js 14 and the application's SQLite database. Configure it with slash commands in the configured server. Administrative responses are private.

| Command | Behavior |
| --- | --- |
| `/automod keyword` | Create an enabled native Discord keyword rule. Comma-separated keywords support Discord's `*` wildcard syntax. Optional allowed words, role exemptions and channel exemptions. |
| `/automod preset` | Create a native profanity, sexual-content, slurs, or combined preset rule. Optional allowed words and exemptions. |
| `/automod mentions` | Create a native unique-mention limit rule, including Discord mention raid protection. |
| `/automod list`, `enable`, `exemptions`, `remove` | Inspect Discord rules, enable/disable them, replace exemptions, or delete them by Discord ID. Omitted exemption lists clear those exemptions. |
| `/slowmode seconds channel` | Set channel slowmode from 0 through 21,600 seconds. Zero disables it. |
| `/autodelete set` | Immediately delete matching new messages in one channel. Filters: links, Discord invites, attachments, no attachments, contains text, or missing text. Staff with Manage Messages, exempt roles, bots, webhooks, system messages and pinned messages are skipped. |
| `/autopurge set` | Periodically inspect the latest 100 messages in one channel. Delete eligible messages matching the filter, optionally including all messages or only bot messages. |
| `/timedpost set` | Post a repeating message in one channel. The first post occurs after the configured interval. |
| `/announcement set` | Configure a join or leave message and destination channel. |
| `/joinpolicy set` | Alert on, or kick, new members whose Discord accounts are younger than the configured age. This checks account creation time, not a person's age or server membership duration. |
| `/customcommand set` | Save a text response invoked by `!name [arguments]`. It cannot dispatch another command. Use the configured bot prefix in place of `!`. An empty prefix disables text commands. Built-in names and legacy aliases are reserved. |
| `/autoresponder set` | Save a case-insensitive literal trigger, matched exactly, by substring, or by prefix. |
| `/tag set`, `use`, `remove`, `list` | Manage saved responses and invoke them with `/tag use name args`. Ordinary members can use available tags; changes require Manage Server. |

Named rule families have `set`, `remove` and `list` subcommands. `set` replaces the entire named rule, including optional settings. For announcements use `set`, `remove`, `list`; for the age policy use `set`, `remove`, `show`. Local rule names use 1–32 lowercase letters, digits, underscores or hyphens. Each local feature permits up to 100 rules per server.

For example:

```text
/automod keyword name:Blocked scams keywords:*free nitro*, *password* allow:password-manager
/automod mentions name:Mention limit limit:5
/slowmode seconds:10 channel:#general
/autodelete set name:uploads channel:#screenshots filter:no-attachments
/autopurge set name:bot-cleanup channel:#bot-commands interval-minutes:60 minimum-age-minutes:120 filter:bots
/timedpost set name:rules channel:#general interval-minutes:1440 text:Read the rules in #rules.
/announcement set event:join channel:#welcome text:Welcome {user.name} to {server}.
/joinpolicy set minimum-age-hours:24 action:alert channel:#moderation-log
/customcommand set name:faq text:Read https://example.com/faq
/autoresponder set name:hours trigger:opening hours match:contains text:Open Monday through Friday.
/tag set name:thanks text:Thanks, {user.name}. {args}
/tag use name:thanks args:Issue resolved.
```

Select actual channels through Discord's slash-command channel picker. Role lists and native AutoMod channel exemptions take comma-separated Discord IDs.

## Permissions and scope

All local configuration changes require Manage Server. Slowmode instead requires Manage Channels in the server and selected channel. Autodelete and autopurge additionally require the configuring member to have Manage Messages in their channel. Messages require channel access and Send Messages. The bot needs the corresponding channel permissions; autopurge also requires Read Message History. Destinations are server text or announcement channels; threads, forums, DMs and foreign server channels are refused.

Configuration commands fetch the acting member instead of trusting interaction permission snapshots. Stored rules record their configuring member. When a rule runs, the bot fetches that member again and checks the required server and channel permissions. Rules stop acting if that person leaves the server or loses access. Save a rule again under a current operator to transfer responsibility. Native Discord AutoMod rules run in Discord independently and retain Discord's own permission and exemption behavior after their creator loses access.

Responses can be restricted to one channel and up to ten caller roles. Restricted callers must currently hold at least one of the listed roles and be able to view and send in the channel. Responses are sent only to the channel where they are invoked. Stored response content cannot grant roles, moderate members, run another bot command, execute code, invoke a shell, read files or make network requests.

Age-policy kicks require both the configuring member and bot to have Kick Members. Discord role hierarchy and the target's `kickable` status are enforced. The server owner and members with Manage Server are exempt. A kicked member receives no automation welcome message. Alerting and join announcements may both run for younger accounts when the policy uses `alert`. Bot accounts are skipped. The configured log channel must remain accessible for enforcement to run. If a kick succeeds and the subsequent log post fails, the kick remains effective and the failure is recorded.

## Templates and rate limits

Templates support only these placeholders:

| Placeholder | Value |
| --- | --- |
| `{user}`, `{user.id}`, `{user.name}` | Triggering member mention text, ID, or username |
| `{server}`, `{server.count}` | Server name or current member count |
| `{channel}` | Destination channel mention text |
| `{args}`, `{arg1}` through `{arg99}` | Supplied arguments, or individual whitespace-separated arguments |

Timed posts have no triggering member, so member placeholders are empty. Unknown placeholders stay literal. Substitution runs once: text supplied in arguments or usernames cannot become new template instructions. Templates and output are limited to 2,000 characters; arguments are limited to 500. User, role and everyone mentions never notify recipients, including mention-looking text supplied by an operator.

Custom commands, autoresponders and tags share a persistent per-rule cooldown of 30 seconds by default (configurable from 5–3,600 seconds), plus a shared five-second cooldown per response channel. At most one matching responder posts per incoming message. Bot and webhook messages do not trigger replies. Automatic join/leave announcements share a five-second destination-channel cooldown; additional announcements during that window are dropped. Age-policy log messages have their own five-second channel cooldown. Age-policy kicks continue during cooldowns.

## Scheduling and deletion limits

Repeating intervals range from five minutes to seven days. The runtime should call `tick` approximately every 30 seconds. Each call processes at most 20 due jobs for the configured server, in due-time order. Configuration, due times, cooldowns and last failures survive process restart in SQLite. Native AutoMod rules and slowmode persist in Discord.

The scheduler records the next due time before calling Discord. After downtime each overdue job runs at most once, then starts a fresh interval. There is no catch-up replay. Failed sends or purges record a sanitized error visible in `list` and wait for the next interval. A process crash after claiming a run can skip that occurrence; there is no exactly-once delivery guarantee across the SQLite/Discord boundary. Concurrent tick calls in one process and SQLite due-time claims prevent duplicate claims. Run one gateway process per database to avoid duplicate processing of member/message events.

Autopurge inspects one page of up to 100 recent messages per run, applies the selected minimum age (1–20,159 minutes), and skips pinned messages and messages at least 14 days old, with a ten-second safety margin. It never walks the entire channel history or individually deletes old messages. A busy channel can therefore bury eligible messages beyond the inspected page. Autopurge may delete staff and bot posts when they match the selected filter; unlike live autodelete, it has no role exemptions. Deletion is permanent. Autodelete handles only new message events; edits and historical messages are outside its scope. Native AutoMod also handles edits according to Discord behavior.

## Runtime contract and verification

`src/automation.js` exports `commands`, `init(db)`, `message(message, context)`, `memberAdd(member, context)`, `memberRemove(member, context)` and `tick(client, context, nowMs)`. The context supplies a `node:sqlite` `DatabaseSync`, the Discord client, the command map, and `config.server.id`. Call `init` before handling events. The dispatcher calls `filterMessage` before other message features, then runs text commands alongside activity observers. `memberAdd` returns `true` after a policy kick so subsequent onboarding can stop. The host controls any separate legacy welcome post or automatic role assignment.

Focused verification:

```sh
node --test test/automation.test.js
```

Tests cover slash schemas, authorization, native AutoMod request construction, response restrictions, template safety, deletion boundaries, reopening persisted state, scheduler overlap, job replacement and age-policy hierarchy. Discord HTTP methods are mocked; passing tests do not establish live server permissions, privileged intent availability, API acceptance or delivery. Message Content and Guild Members intents must be enabled where required by Discord. The bot must be running for local automation.

This module implements the feature families above. It does not provide full Dyno/MEE6 parity, dashboards, visual workflow builders, regex autoresponders, script templates, role-changing templates, ban policies, delayed live deletion, calendar/cron scheduling, timezone schedules, external feeds, or a historical purge crawler. Native AutoMod actions created here block messages; alerts and automatic timeouts are not configured by these commands. Keyword and preset contents are recreated by removing and creating a rule; only enabled state and exemptions are editable here. Discord's own native rule quotas and API limits apply.

## Feature references

The public [Dyno module directory](https://docs.dyno.gg/en/modules) describes AutoMod, slowmode, autodelete, autopurge, timed messages, announcements, custom commands, autoresponders and tags. [MEE6 Premium](https://mee6.xyz/en/premium) lists its corresponding moderation, welcome and automation families. These are feature references, not compatibility guarantees. Native behavior and quotas follow [Discord's Auto Moderation API](https://docs.discord.com/developers/resources/auto-moderation).
