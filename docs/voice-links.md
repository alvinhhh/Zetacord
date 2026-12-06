# Voice-linked text access

`/voicelink` links one existing voice channel to one existing private text channel. Human members present in that voice channel receive temporary member-level View Channel and Read Message History allows in the linked text channel. Send Messages and all other permissions stay unchanged. This follows the access pattern described in [Dyno Voice Text Linking](https://docs.dyno.gg/en/modules/voicetextlinking).

## Commands

- `/voicelink set voice text`: create a link and reconcile members already connected.
- `/voicelink remove voice-id`: disable the link and restore tracked member overwrites. The ID also supports deleted voice channels.
- `/voicelink list`: show channel links, enabled/restoring state, pending records, and sanitized failures.
- `/voicelink reconcile`: recheck voice presence and retry unfinished work.

Only a human member with Manage Channels in the configured server can use these commands. Setting a link additionally requires the configuring member to have View Channel and Manage Channels in the voice channel, plus View Channel, Manage Channels, and Manage Roles in the destination text channel. The bot needs View Channel in the source and View Channel, Read Message History, Manage Channels, and Manage Roles in the destination. Text and announcement channels are supported; voice and stage channels are supported. No channel is created.

The destination must explicitly deny View Channel to `@everyone`. Setup never changes that baseline or a category overwrite. Existing role or member permissions can still give other people access; linking does not make the channel exclusive to voice occupants. The bot checks the source, destination, current configuring-member permissions, current member presence, and the member's View Channel/Connect permissions before a grant. Bots, the server owner, and administrators do not receive temporary member overwrites.

Each voice channel and each text channel can participate in one link. A server can configure at most 25 links. Remove a link and finish its restoration before reusing either channel. To remove a link, the acting member must also be able to view and manage permissions in the destination; cleanup of a deleted destination remains available to a server member with Manage Channels. Removal does not depend on the original creator retaining permissions or on the source still existing. Disabling remains possible when the bot has lost access, while the restoration itself waits for the bot's permissions to be repaired.

## Overwrite preservation

Before the first grant, SQLite records whether a member overwrite existed and its original allow/deny bitfields. This write happens before Discord is called. The record remains durable for ambiguous API failures and process interruptions.

On leave, move, removal, or invalidated configuring-member authority, the bot restores the original tri-state View Channel and Read Message History values: allowed, denied, or inherited. It preserves unrelated permission changes made while the link was active. If the overwrite did not originally exist and no unrelated bits remain, it deletes the temporary overwrite. An originally existing overwrite remains present, including one whose permissions were all inherited. If an administrator has already deleted the whole member overwrite, cleanup respects that deletion and clears the tracking record.

Changes to the two owned bits made during an active link are restored to their saved values at cleanup; changes to other bits are preserved. Discord has no compare-and-swap API for channel overwrites, so avoid editing the same member overwrite concurrently with a reconciliation request. The bot does not repeatedly reassert active grants; an administrator can change an active overwrite, and the saved baseline is still used when cleanup runs.

A move between linked channels restores the old destination before granting the new one. Any outstanding restoration blocks new grants until it is resolved. Restoration requires the bot to retain View Channel and Manage Roles in the destination and does not require the original creator's permissions. This prevents creator demotion from leaving the temporary allow intentionally active. If Discord rejects a restore, its record stays in `restore` state with a short error and retries on the next reconciliation. Deleted destinations are safe to forget because their overwrites no longer exist.

A new grant or restoration may succeed at Discord immediately before the process stops. Durable intent makes the next reconciliation safe: it retries a pending grant only while presence and configuration still authorize it, or restores the saved baseline. It never recaptures an already tracked temporary overwrite as the original.

## Runtime integration

Register `require('./voice-links')` in `src/catalog.js`. The module exports `commands`, `init(db)`, `ready(client, context)`, `tick(client, context)`, `voiceStateUpdate(before, after, context)`, and `reconcile(guild, context)`. The existing event dispatcher already provides these hooks. Enable the Guild Voice States gateway intent. The normal startup hook and 30-second feature tick reconcile the stored links against Discord's current voice-state cache. Mute/deafen changes without a channel transition do not trigger a pass.

Only one reconciliation runs per database in this process. Gateway bursts are coalesced, with at most one immediate follow-up pass for changes during an API request. Each pass considers at most 50 access grants/restores, rotates through candidates to avoid starvation, and gives restorations priority. The server can track at most 1000 temporary overwrites, with a 200-member limit per destination. A subsequent tick continues remaining work. These limits include failed or ambiguous requests.

Run one bot process against a database. SQLite persists recovery state; it does not coordinate independent bot processes. Gateway state after startup determines current presence; a disconnected bot cannot revoke access immediately. If the bot loses channel access or Manage Roles, temporary access may persist until those permissions are repaired and reconciliation succeeds. Inspect `/voicelink list` after configuration changes or failures. Other channels' new grants pause while any restoration remains unfinished.

The feature does not purge messages, move members, change roles, create voice rooms, alter baseline channel access, or send join/leave announcements. It adds explicit linked-text access alongside the existing temporary-room feature and Discord's native voice-channel chat. Local tests exercise mocked Discord objects and real SQLite persistence. Live gateway delivery, permission enforcement, and deployment remain separate checks.
