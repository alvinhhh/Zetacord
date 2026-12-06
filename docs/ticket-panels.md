# Ticket panels

`/ticketpanel` manages up to 25 named panels for the configured server. Panels and their posted messages are stored in SQLite and continue working after a bot restart. The original `/ticket open`, `/ticketembed`, reaction panels and ticket staff commands remain available.

## Commands

- `/ticketpanel setup id title category support [limit] [description] [question_1 … question_5]` creates or replaces a configuration. Panel IDs begin with a lowercase letter and contain up to 24 lowercase letters, digits, underscores or hyphens. The limit defaults to one, with a maximum of five. Each optional question is a required paragraph answer on the ticket form, with a label of up to 45 characters and an answer of up to 1000 characters. Omitted questions remove previous questions on an update.
- `/ticketpanel publish id channel` posts the current panel. Each panel can have multiple published messages. Updating its configuration invalidates older buttons and outstanding forms; publish the updated version for members to use it.
- `/ticketpanel list` shows enabled panels, routing, limits and question counts privately.
- `/ticketpanel remove id` disables new openings and pending forms, then tries to remove buttons from published messages. If a message cannot be edited, its old buttons still reject interaction. Existing ticket channels remain tracked and manageable. A later setup with the same ID creates a new revision.

Setup, publish, list and remove require current Manage Server permission, or the configured bot owner's existing administrative override. Setup also requires View Channel and Manage Channels in the destination ticket category. Publishing requires View Channel, Send Messages and Manage Channels in the panel channel. Administrator permission qualifies through Discord's normal permission model. The bot needs View Channel, Manage Channels and Manage Roles in the ticket category, plus normal posting and embed permissions in the panel channel.

## Member flow and privacy

The member presses **Open ticket** on a saved bot publication. Panels with questions show a five-minute form bound to that member and channel. Submissions are single-use and recheck membership, channel access, routing, panel revision and the bot's permissions. Panels without questions open directly.

The selected panel's member limit counts all currently existing tracked panel tickets owned by that member, plus legacy numeric-topic tickets in the configured legacy tickets category. This prevents bypassing a limit by selecting another panel. Ticket creation shares the legacy per-member lock, so concurrent forms and legacy opens cannot create duplicates during the same operation. The legacy open command retains its original one-ticket-per-category behavior.

Tickets use a numeric owner topic and explicit private overwrites for the member, the routed support role and the bot, with @everyone denied View Channel. Discord administrators can access channels through their normal permission bypass. Answers are posted only inside the new private ticket. They are not saved in panel configuration, pending form rows or public panel messages, and are not echoed in the ephemeral response. Closing saves the existing transcript, which includes the private answer post, in the configured ticket logs before deleting the channel. Configure that logs channel for the intended staff audience.

If the initial ticket message fails, the private channel stays tracked and counts toward the limit; staff can still manage and close it. If saving the routing record fails, the bot attempts to remove the empty channel before posting answers. Manual channel deletion stops that channel from counting toward limits. Disabling or updating a panel does not change existing ticket permissions or its original support-role routing.

## Integration

Register the `ticket-panels` feature alongside `tickets`. Call `ticket-panels.init(context.db)` during startup, add its `commands` to registration/dispatch and pass component interactions to its `component(interaction, context)`. Context supplies the shared `node:sqlite` `DatabaseSync`, `client` and the existing configuration. No configuration-file additions or new dependencies are needed. There are no in-memory collectors or background tasks.

Keep the `tickets` feature available for existing tracked channels even if panel creation is later disabled. Its original close buttons, reason modal, transcript export, add/remove, rename and administrator-only staff lock are reused. Routed channels remain recognized through `ticket_panel_channels`, including after the panel is removed; staff lock uses the support role saved when that channel was created. Retain these records until the corresponding channels are closed. Changing a topic away from its numeric tracked owner prevents management through these controls until it is restored.

The `ticket_panels`, `ticket_panel_posts`, `ticket_panel_forms` and `ticket_panel_channels` tables are scoped to the configured guild. Pending forms store only routing identifiers and expiry, never answers. At most 500 pending forms and 1000 saved publication records are accepted. Expired forms are pruned on panel interactions; removing unused panels frees their publication records.

Validation:

```sh
node --test test/tickets.test.js test/ticket-panels.test.js
```

Tests cover persisted multiple panels, routing and current permissions, exact publication binding, form ownership/expiry/single use, private answers, cross-panel limits, concurrent opens, panel removal and reuse of original staff and transcript controls. Real Discord publication and channel creation require a configured running bot.
