# Zetacord

Zetacord is a Discord bot for a single community server. It carries forward [Multicord](https://github.com/alvinhhh/Multicord)’s moderation, support tickets, staff tools and Minecraft server information, with slash commands, private replies and a compact prefix help menu. It also includes music, moderation automation, community games, personal reminders, social feeds and server management.

## Run the bot

Use Node.js 22.16 or later. Install dependencies and create the local configuration in the repository root.

```sh
npm ci
cp .env.example .env
cp storage/config.example.json storage/config.json
```

1. Create or select the Zetacord application in the [Discord Developer Portal](https://discord.com/developers/applications). In its Bot settings, enable **Server Members Intent**. Enable **Message Content Intent** for prefix commands, message-content logging or ticket transcripts. The default prefix is `!`.
2. In the application's Installation settings, use Guild Install with the `bot` and `applications.commands` scopes. Install it in the server you plan to configure. Give the bot View Channels, Send Messages, Embed Links, Read Message History and Add Reactions where it operates.
3. Set `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID` and `DISCORD_GUILD_ID` in `.env`. Enable Discord's Developer Mode to copy server, role and channel IDs. Set `MONGODB_URI` to a connection string **including the database name** for moderation history, channel locks and timed mutes.
4. Fill in the server details and feature-specific IDs in `storage/config.json`. Store IDs as quoted strings. Leave optional values empty until you enable the corresponding feature.
5. Run the following commands. Register again whenever the command definitions change. Registration replaces this application's command list in the configured server.

```sh
npm run register
npm start
```

Open `/help` in the server. For a local check without Discord credentials, run `npm test` and `npm run register -- --dry-run`. To include MongoDB recovery tests, set `MODERATION_TEST_MONGO_URI` to a disposable MongoDB instance. The suite creates and removes its own test database.

Run `npm run bench` to measure local message handling, voice XP, scheduled jobs, rankings, help and game rendering. See [performance results and reproduction steps](docs/performance.md) for the Discord replay, regression checks and database upgrade notes.

## Commands and configuration

| Feature | Commands and setup |
| --- | --- |
| Server information | `/help`, `/avatar`, `/userinfo`, `/serverinfo`, `/membercount`, `/botinfo`, `/ip`, `/store` and `/rules` reply privately. Set the address and links under `server`. The original prefix forms and lookup aliases still post to the channel. |
| Suggestions and bugs | `/suggest` and `/bug` send the report to its configured review channel and acknowledge it privately. Members can vote on suggestions. Administrators can accept or deny a suggestion or mark a bug reviewed. Set `bugs`, `pending_suggestions`, `accepted_suggestions` and `denied_suggestions` under `channel`. |
| Support tickets | `/ticket open` or a `/ticketembed` panel opens a private channel for general support, purchase support, ban appeals or player reports. Ticket actions include add, remove, rename, stafflock and close. Set `category.tickets`, `role.support`, `channel.tickets` and a staff-only `channel.ticketlogs`. Give the bot Manage Channels, Manage Roles, Read Message History and Attach Files where needed. |
| Moderation | Use `/baninfo user-id` to check a current ban privately. `/ban`, `/softban` and `/kick` accept `preview:True` to show the target, reason and effect. Other staff commands include `/warn`, `/unban`, `/mute`, `/unmute`, `/purge`, `/lock`, `/unlock`, `/history` and `/clearhistory`. Configure MongoDB for moderation and `channel.logs` for the staff audit feed. Grant the Discord permissions for the actions you enable. Move the bot role above its moderation targets and any roles it manages. |
| Staff publishing | Use `/message`, `/description`, `/embed`, `/image`, `/reaction` and `/polls` for channel posts. `/changelog` uses `channel.changelog`. `/directmessage` contacts a member. Set `client.owner` for the owner-only `/admin` and `/update` commands. |
| Staff roles | `/grant` and `/revoke` change roles and log the action. `/movement` records promotions and demotions in `channel.movement`. |
| Welcome and verification | Set `channel.welcome` for greetings. With `role.member` set, joining grants that role. Configure `channel.verification` to require a click on the `/verificationembed` panel instead. |
| Role panels | `/notificationembed` posts four notification toggles in `channel.notification`. `/regionembed` posts EU, NA and AU buttons in `channel.timezone`. Configure the corresponding roles under `role`. Give the bot Manage Roles. |
| Audit feed | `channel.logs` receives cached message edits and deletions. Restrict this channel to staff who should see content from the channels the bot monitors. |

## Games

| Command | How to play |
| --- | --- |
| `/tictactoe opponent` | Invite another member to a public board. They have five minutes to accept. Players take turns choosing squares for up to fifteen minutes. |
| `/trivia` | Answer three multiple-choice questions privately and see your score. A round stays open for ten minutes. |
| `/daily` | Unscramble the word from its letters and clue. Submit privately with `/daily guess`. Everyone gets the same puzzle until midnight UTC. |
| `/wordle` | Play the shared daily 5-letter Wordle or unlimited practice rounds with a rendered PNG board + keyboard, private guesses, streaks, and spoiler-free sharing. |
| `/boardgame` | Challenge a member to rendered Connect 4 or Battleship (private fleet & radar PNGs) with optional server-coin wagers. |
| `/cards`, `/poker` | Play multiplayer Blackjack, Uno (private hands), or Texas Hold’em poker (private hole cards & side pots) with server-coin tables. |
| `/party` | Host Mafia / Werewolf or Spyfall with private role/location cards, night actions, and voting. |
| `/musicquiz` | Guess the song title and artist from YouTube, Spotify, or Apple Music playlists in voice — accepts close typos and similar names. |
| `/roll`, `/coinflip`, `/choose` | Roll up to 20 dice, flip a coin, or pick from a list. Set `share` to post the result to the channel. |

Use `/game start` to launch trivia, invite a tic-tac-toe opponent, solve the daily word scramble, collect arcade supplies or open a creature capsule. Solo starts reply privately. Tic-tac-toe posts an invitation in the current channel.

Tic-tac-toe and trivia keep the current turn in the Discord message, so restarting Zetacord preserves a game until its deadline.

## Expanded commands

Open `!help` for a public category menu, `!help music` for usage, or `/help` for a private guide. The menu reads the registered command catalog. Selecting a category shows its commands privately. In channels, try `!starter` and `!fish` for the arcade, `!wa` and `!wg` to roll an anime or game character, or `!catch` for a creature capsule.

| Start here | Commands |
| --- | --- |
| Server automation | `/automod`, `/escalation`, `/workflow`, `/managedembed`, `/timedpost`, `/customcommand`, `/macro`, `/autoresponder`, `/tag` |
| Community tools | `/reminder`, `/highlight`, `/afk`, `/form`, `/servertools`, `/rolemenu`, `/servermanage` |
| Levels, coins and giveaways | `/xp enroll`, `/rankcard show`, `/economy`, `/points`, `/giveaway`, `/birthday`, `/reputation`. Staff can reroll from a giveaway message’s Apps menu. |
| Arcade and character collecting | `/arcade start` supplies equipment for fishing, farming and expeditions. `/collection roll` opens a public character claim. Members can work shifts toward prestige, sell inventory through `/market`, trade characters and challenge another collector with `/arena`. `/creature` offers capsules and evolution. |
| Music and social alerts | `/music play`, `!play`, `/music playlist`, `/feed add` |
| Personalization and integrations | `/appearance`, `/creative`, `/membership`, optional Discord-authenticated operator dashboard |

Browse the [command reference](docs/commands.md) or see the [feature comparison](docs/features.md) for coverage of the nine reference bots. Setup details are in [Automation](docs/automation.md), [Workflows](docs/workflows.md), [Engagement](docs/engagement.md), [Arcade](docs/arcade.md), [Member tools](docs/member-tools.md), [Integrations](docs/integrations.md), [Ticket panels](docs/ticket-panels.md), [Voice links](docs/voice-links.md) and [Dashboard](docs/dashboard.md).

Run one bot process per server database. Keep `storage/zetacord.sqlite` on persistent storage. To select different files, set `ZETACORD_CONFIG_FILE` and `ZETACORD_STATE_FILE` to absolute paths. Use separate configuration and state files when hosting another server. Shut down the bot before copying the SQLite file and any `-wal` and `-shm` sidecars, or use SQLite's online backup facility. MongoDB retains the moderation cases and mute deadlines. Features that inspect message text, including prefix commands, message filters and highlights, require Message Content in the Discord portal. If you disable the prefix, set `client.messageContent` to true to continue receiving message text.

## Migrating Multicord

Copy your existing configuration into `storage/config.json`. Environment variables take precedence over legacy `client.token`, `client.database` and `server.id`. Leave `client.prefix` empty to disable prefix commands. Personal settings, tokens and connection strings belong in the ignored local files.

Use the original MongoDB database to retain case histories. Zetacord reads the existing `logs` collection. New timed mutes record their deadlines. Multicord kept pending timers in memory, so review any existing muted roles during the cutover. Leave `role.muted` empty for Discord timeouts or configure a muted role with appropriate channel overwrites.

Existing tickets use the member ID in the channel topic under the tickets category. Keep the category, owner topics and private owner access overwrites when migrating open tickets. On closure Zetacord checks the transcript destination and retains the ticket if the conversation changes during export. Transcripts store message text and attachment links. Discord controls the lifetime of those links. Publish fresh panels when switching to a different Discord bot account. When reusing the same bot account, stop the old process before starting Zetacord.

## License

GPL-3.0. See [LICENSE](LICENSE).

Discord can accept an action before its reply reaches the bot. Moderation requests use the interaction ID to prevent duplicate changes on redelivery. Completed actions whose case write is interrupted are queued in SQLite for delivery to MongoDB. A process exit between Discord accepting a change and SQLite recording its case can leave the case history incomplete. Check Discord’s audit log and the affected member or channel before issuing a new command.

`/clearhistory` keeps a separate SQLite audit entry with the target, moderator, timestamp and confirmed deletion count. Staff can see the latest clear in `/history`. An unconfirmed count means the bot recorded the request and lost confirmation of the MongoDB result. The audit entry contains no deleted case text.
