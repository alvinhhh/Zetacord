# Escalation rules

Escalation is an opt-in layer for repeated violations detected by selected native Discord AutoMod rules. It counts received native alerts, applies configured thresholds and records each decision in SQLite and a private staff feed. It does not scan messages, scrape outside services, edit native AutoMod rules or replay old channel history.

## Setup

1. Create a private staff text channel. Hide it from @everyone and all roles without moderation permissions. Explicit member View Channel allows are accepted only for current moderators and the bot. Staff roles must have at least one of Manage Server, Moderate Members, Kick Members or Ban Members. Administrator permission qualifies through Discord's permission model.
2. Choose that channel as `alerts` when creating a rule with `/automod keyword`, `/automod preset` or `/automod mentions`. For an existing rule, set its **Send alert** action in Discord’s AutoMod settings.
3. Run `/escalation enable feed` with the same destination.
4. Add thresholds with `/escalation rule native-rule threshold action window [duration]`.

For example, for one native rule ID, configure warning at 2 violations, a 30-second timeout at 3, and a private alert at 4, each with a 600-second window. Available actions are `alert`, `warn`, `timeout`, `kick` and `ban`. Timeout requires a duration from 10 to 3600 seconds. Other actions reject a duration. Windows range from 60 seconds to seven days; thresholds range from 1 to 100. At most 20 thresholds may be active.

Commands require current Manage Server permission. Creating a warning or timeout threshold also requires Moderate Members; kick requires Kick Members; ban requires Ban Members. The bot needs the matching permission and Manage Server. No configured-owner permission bypass applies to these rules. The member who last saves a threshold becomes its accountable creator.

## Counting and decisions

The handler accepts only native `SendAlertMessage` executions for the configured guild, selected rule IDs and exact staff-feed channel, with a stable `alertSystemMessageId`. Other action events are ignored, including block events without a message ID. This prevents counting each native action as another violation. When a message ID exists, all alerts for that rule and message count once; otherwise the native system alert ID is the deduplication key. A later edit of the same identifiable message does not add another violation for the same rule.

Counts use the bot's receipt time in a rolling window and survive restarts. Saving a threshold starts that revision's count from the save time. Delivery while the bot was offline is not recovered. There is no content matching fallback for missing event identifiers. Message content, matched text and keywords are never saved or copied by this module; native Discord alert messages may contain the content Discord itself includes.

At each event, the highest newly eligible threshold is selected. A threshold is adjudicated at most once in its rolling window, including skipped or uncertain attempts. A higher threshold already adjudicated in that window suppresses lower thresholds. A skipped higher action never falls back to a lower action. A later window can qualify again if it contains enough new received violations.

`warn` records a warning in the durable local decisions and private feed, matching the existing moderation system's recorded-warning behavior; it sends no member DM. `alert` records a private staff notification. These decisions are available through `/escalation adjudications`; they are stored in SQLite rather than the optional MongoDB moderation history. Native timeouts expire in Discord. The module preserves an existing active timeout, rejects protected/nonmoderatable members and never shortens or extends a current timeout. Bans use zero message-history deletion.

## Runtime safeguards and review

Before any threshold action, the bot fetches current roles, the creator, the target and itself, and checks the creator's Manage Server and action permission, the bot's permissions and both role hierarchies. The creator cannot target themselves, the bot or the server owner. The bot also verifies the current native rule and private-feed access. The checks run again after the private intent message is delivered, since Discord delivery can be delayed. A final synchronous settings check prevents a disabled or changed rule from being invoked afterwards. No action runs if private audit delivery fails.

SQLite stores a reservation before contacting Discord. If the mutation request fails without a certain outcome, the decision becomes `uncertain`. On startup, interrupted `reserved` decisions also become `uncertain`. The original event remains deduplicated. No uncertain operation is automatically retried, even if it may never have reached Discord. New automatic actions for that member are held until staff reviews the uncertainty. This trades automatic recovery for avoiding a second destructive operation.

Use these commands for operations:

- `/escalation rules` lists active thresholds and the module's enabled state.
- `/escalation remove native-rule threshold` disables that threshold and retains its evidence/history.
- `/escalation disable` stops automatic escalation and retains rules and decisions.
- `/escalation adjudications [page]` lists ten local decisions at a time, including observed, held, succeeded, skipped, uncertain and resolved outcomes and audit delivery status.
- `/escalation resolve decision outcome note` records staff's verified applied/not-applied result for an uncertain decision. Inspect the member and Discord audit log first. Review requires current Manage Server plus the corresponding action permission. Resolution never retries the operation or deletes the original event. Use the regular moderation commands for any separately authorized action.

The private feed receives intent and outcome records. Local outcomes remain available when the feed is unavailable; `audit_state=unavailable` identifies missing delivery. Successful actions are not retried because outcome delivery failed. If the feed becomes public, the module refuses to post further audit records or take further threshold actions. The local database contains member IDs and moderation decisions; retain its existing restricted storage permissions.

## Runtime

Zetacord subscribes to Discord's Auto Moderation Execution events. It needs **Manage Server** to receive them. The bot records decisions in the server's SQLite database. Run one instance per database so startup recovery can identify interrupted actions.

Run `node --test test/escalation.test.js` to check event handling, permissions and recovery with a local database and simulated Discord events.
