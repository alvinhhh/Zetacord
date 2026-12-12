# Slash commands

96 top-level commands with 327 callable command paths. Angle brackets indicate required arguments. Square brackets indicate optional arguments. The Discord command picker shows available values.

## General

| Command | Action |
| --- | --- |
| `/avatar [member]` | Show a member’s avatar |
| `/botinfo` | Show Zetacord information |
| `/help [command]` | List Zetacord commands |
| `/ip` | Show the game server address |
| `/membercount` | Count server members |
| `/rules` | Show the server rules link |
| `/serverinfo` | Show server information |
| `/store` | Show the server store link |
| `/userinfo [member]` | Show a member’s profile and roles |

## Automation

| Command | Action |
| --- | --- |
| `/announcement list` | List announcements and last failures |
| `/announcement remove <event>` | Remove an announcement |
| `/announcement set <event> <channel> <text>` | Set an announcement |
| `/autodelete list` | List rules and last failures |
| `/autodelete remove <name>` | Remove a rule |
| `/autodelete set <name> <channel> <filter> [text] [exempt-roles]` | Create or replace a rule |
| `/automod enable <id> <enabled>` | Enable or disable a Discord rule |
| `/automod exemptions <id> [exempt-roles] [exempt-channels]` | Replace rule exemptions |
| `/automod keyword <name> <keywords> [allow] [exempt-roles] [exempt-channels] [feedback] [alerts]` | Create a keyword rule |
| `/automod list` | List native Discord rules |
| `/automod mentions <name> <limit> [exempt-roles] [exempt-channels] [feedback] [alerts]` | Create a mentions rule |
| `/automod preset <name> <preset> [allow] [exempt-roles] [exempt-channels] [feedback] [alerts]` | Create a preset rule |
| `/automod remove <id>` | Delete a Discord rule |
| `/autopurge list` | List rules and last failures |
| `/autopurge remove <name>` | Remove a rule |
| `/autopurge set <name> <channel> <interval-minutes> <minimum-age-minutes> <filter> [text]` | Create or replace a rule |
| `/autoresponder list` | List rules and last failures |
| `/autoresponder remove <name>` | Remove a rule |
| `/autoresponder set <name> <trigger> <match> <text> [channel] [roles] [cooldown-seconds]` | Create or replace a rule |
| `/customcommand list` | List rules and last failures |
| `/customcommand remove <name>` | Remove a rule |
| `/customcommand set <name> <text> [channel] [roles] [cooldown-seconds]` | Create or replace a rule |
| `/joinpolicy remove` | Disable the join policy |
| `/joinpolicy set <minimum-age-hours> <action> <channel>` | Set minimum Discord account age |
| `/joinpolicy show` | Show the join policy |
| `/macro list` | List macros available to you |
| `/macro remove <name>` | Remove a macro and its variables (Manage Server) |
| `/macro run <name> [arguments]` | Run a named macro privately |
| `/macro set <name> <json>` | Create or replace a macro (Manage Server) |
| `/macro show <name>` | Download macro configuration (Manage Server) |
| `/managedembed create <name> <channel> <json>` | Create an embed and save its message |
| `/managedembed delete <name>` | Delete the recorded message and configuration |
| `/managedembed edit <name> <json>` | Replace the saved embed and update its message |
| `/managedembed list` | List saved embeds and failures |
| `/managedembed refresh <name>` | Render and update the recorded message |
| `/slowmode <seconds> <channel>` | Set channel slowmode |
| `/tag list` | List available tag names |
| `/tag remove <name>` | Delete a saved response (Manage Server) |
| `/tag set <name> <text> [channel] [roles] [cooldown-seconds]` | Create or replace a response (Manage Server) |
| `/tag use <name> [args]` | Post a saved response |
| `/timedpost calendar <name> <channel> <time> <timezone> <text> [weekdays]` | Create or replace a calendar post |
| `/timedpost list` | List repeating posts and last failures |
| `/timedpost remove <name>` | Remove a repeating post |
| `/timedpost set <name> <channel> <interval-minutes> <text>` | Create or replace an interval post |
| `/workflow enable <name> <enabled>` | Enable or disable a workflow |
| `/workflow list` | List workflows and failures |
| `/workflow remove <name>` | Remove a workflow |
| `/workflow set <name> <json>` | Create or replace a workflow |
| `/workflow show <name>` | Show a workflow configuration |

## Community

| Command | Action |
| --- | --- |
| `/appearance image <kind> <image>` | Set the bot account avatar or banner (bot owner) |
| `/appearance nickname <name>` | Change the bot nickname for this server |
| `/appearance settings [prefix] [color] [activity]` | Set the prefix, embed color or bot activity |
| `/appearance welcome <enabled> [background] [accent]` | Configure an illustrated welcome card for the welcome channel |
| `/birthday channel [channel]` | Set or disable the birthday channel (Manage Server) |
| `/birthday remove` | Remove your birthday |
| `/birthday set <month> <day>` | Share your birthday month and day in this server |
| `/birthday upcoming` | Show the next ten birthdays |
| `/bug <text>` | Submit a bug report for review |
| `/economy balance [member]` | View a coin balance |
| `/economy buy <id> [quantity]` | Buy virtual items with coins |
| `/economy daily` | Claim 100 coins every 24 hours |
| `/economy inventory [page]` | View your virtual items |
| `/economy leaderboard` | View the top ten coin balances |
| `/economy pay <member> <amount>` | Transfer coins to another server member |
| `/economy remove <id>` | Remove an item from the shop (Manage Server) |
| `/economy shop [page]` | List available virtual items |
| `/economy stock <id> <name> <price>` | Create or update a virtual item (Manage Server) |
| `/economy work` | Earn 20–50 coins every hour |
| `/giveaway cancel <id>` | Cancel without selecting winners (Manage Server) |
| `/giveaway edit <id> [prize] [minutes] [winners]` | Edit an active giveaway (Manage Server) |
| `/giveaway end <id>` | End a giveaway and select winners (Manage Server) |
| `/giveaway enter <id>` | Enter a giveaway by ID |
| `/giveaway info <id>` | View a giveaway and your entry status |
| `/giveaway leave <id>` | Withdraw your entry from an active giveaway |
| `/giveaway list [status] [page]` | List active giveaways or browse past results |
| `/giveaway pause <id>` | Pause the timer and entries (Manage Server) |
| `/giveaway reroll <id>` | Draw new winners from remaining entrants (Manage Server) |
| `/giveaway resume <id>` | Resume a paused giveaway (Manage Server) |
| `/giveaway settings [color] [label] [emoji] [reset]` | View or change giveaway defaults (Manage Server) |
| `/giveaway start <prize> <minutes> [winners] [required-role] [bonus-role] [bonus-weight]` | Post a timed giveaway (Manage Server) |
| `/giveaway wizard [required-role] [bonus-role] [bonus-weight]` | Create a giveaway with a form (Manage Server) |
| `/membership plans` | View this server’s available Discord subscriptions |
| `/membership sync` | Apply the role for an active subscription |
| `/points adjust <member> <amount>` | Add or remove points (Manage Server) |
| `/points balance [member]` | View a member’s points |
| `/points leaderboard` | View the top ten point totals |
| `/rankcard show [member]` | Show an enrolled member’s rank card |
| `/rankcard style <background> <accent>` | Set your rank card colors |
| `/reputation give <member>` | Give a member one point, once per UTC day |
| `/reputation leaderboard` | Top ten members by reputation |
| `/reputation show [member]` | View reputation |
| `/suggest <text>` | Submit a suggestion for review |
| `/xp adjust <member> <amount>` | Add or remove enrolled member XP (Manage Server) |
| `/xp configure <enabled> [amount] [cooldown]` | Enable or disable message XP (Manage Server) |
| `/xp enroll` | Opt in to message and voice XP and the XP leaderboard |
| `/xp exclude <enabled> [role] [channel]` | Exclude a role or channel from text and voice XP (Manage Server) |
| `/xp leaderboard` | View the top ten XP totals |
| `/xp multiplier <factor> [role] [channel]` | Set a role or channel XP multiplier (Manage Server) |
| `/xp rank [member]` | View XP, level and rank |
| `/xp reward <level> <role>` | Set a safe reward role for a level (Manage Server and Roles) |
| `/xp reward-remove <level>` | Remove a level reward (Manage Server) |
| `/xp rewards` | List configured level rewards |
| `/xp rules [page]` | List XP exclusions and multipliers |
| `/xp voice <enabled> [amount]` | Configure voice XP (Manage Server) |
| `/xp withdraw` | Stop earning XP and hide from the XP leaderboard |

## Moderation

| Command | Action |
| --- | --- |
| `/ban <user> <reason> [preview]` | Ban a member |
| `/baninfo <user-id>` | Look up a current Discord ban by user ID |
| `/clearhistory <user> <reason> <confirm>` | Delete moderation history for a user |
| `/escalation adjudications [page]` | List local escalation decisions |
| `/escalation disable` | Stop automatic escalation |
| `/escalation enable <feed>` | Enable escalation with a private staff feed |
| `/escalation remove <native-rule> <threshold>` | Remove an escalation threshold |
| `/escalation resolve <decision> <outcome> <note>` | Record a staff review of an uncertain action; never retry it |
| `/escalation rule <native-rule> <threshold> <action> <window> [duration]` | Save a threshold for a selected native AutoMod rule |
| `/escalation rules` | List active escalation thresholds |
| `/history <user> [page]` | View moderation history for a user |
| `/kick <user> <reason> [preview]` | Kick a member |
| `/lock <reason> [channel]` | Prevent members from sending messages in a channel |
| `/mute <user> <duration> <reason>` | Mute a member for a specified duration |
| `/purge <amount> <reason> [channel]` | Delete up to 100 recent messages |
| `/softban <user> <reason> [preview]` | Remove a member and delete recent messages |
| `/unban <user-id> <reason>` | Unban a user by ID |
| `/unlock <reason> [channel]` | Restore sending permissions in a channel |
| `/unmute <user> <reason>` | Remove a mute or timeout from a member |
| `/warn <user> <reason>` | Record a warning for a member |

## Administration and staff

| Command | Action |
| --- | --- |
| `/admin <title> <text>` | Send a message to the server owner |
| `/changelog <type> <text>` | Post a changelog entry |
| `/description <text> [channel]` | Post an embed |
| `/directmessage <user> <text>` | Send a direct message to a server member |
| `/embed <title> <text> [channel]` | Post an embed with a title |
| `/grant <user> <role>` | Grant a member role |
| `/image <text> <url> [channel]` | Post an image embed |
| `/message <text> [channel]` | Post a message |
| `/movement <action> <user> <role> [previous]` | Change a staff role and post the movement |
| `/notificationembed` | Post the notification panel |
| `/polls <question> <option1> <option2> [option3] [option4] [channel]` | Post a poll with two to four choices |
| `/reaction <message> <emoji> [channel]` | Add a reaction to a message |
| `/regionembed` | Post the region panel |
| `/revoke <user> <role>` | Revoke a member role |
| `/update <version> [text] [channel]` | Post a bot update announcement |
| `/verificationembed` | Post the verification panel |

## Tickets

| Command | Action |
| --- | --- |
| `/ticket add <user> <reason>` | Add a member to this ticket |
| `/ticket close <reason>` | Close this ticket and save a transcript |
| `/ticket open <type>` | Open a ticket |
| `/ticket remove <user> <reason>` | Remove a member from this ticket |
| `/ticket rename <name>` | Rename this ticket |
| `/ticket stafflock <reason>` | Remove support role access to this ticket |
| `/ticketembed` | Post the ticket panel |
| `/ticketpanel list` | List configured ticket panels |
| `/ticketpanel publish <id> <channel>` | Post a configured panel |
| `/ticketpanel remove <id>` | Disable a panel and its published buttons |
| `/ticketpanel setup <id> <title> <category> <support> [limit] [description] [question_1] [question_2] [question_3] [question_4] [question_5]` | Create or update a ticket panel |

## Games and fun

| Command | Action |
| --- | --- |
| `/arcade achievements` | View arcade achievements and coin rewards |
| `/arcade adopt <species>` | Adopt one pet in this server |
| `/arcade adventure [choice]` | Start or continue a three-stage adventure |
| `/arcade buy <item> [quantity]` | Buy arcade supplies or upgrade your rod |
| `/arcade care <activity> [food]` | Feed or play with your pet |
| `/arcade farm` | View three plots and harvest times |
| `/arcade fish [location]` | Cast a rod; one catch per minute |
| `/arcade guide` | Read commands and game rules |
| `/arcade harvest` | Collect all ready crops |
| `/arcade inventory` | View arcade items and sale values |
| `/arcade job <career>` | Choose a career; keeps progress and shift cooldown |
| `/arcade jobs` | View careers, advancement, and prestige rules |
| `/arcade pet` | View pet needs, training, and bonuses |
| `/arcade plant <crop> <plot>` | Plant a seed in an empty plot |
| `/arcade prestige [confirm]` | Review optional career prestige, then explicitly confirm |
| `/arcade profile` | View arcade progress and server coins |
| `/arcade sell <item> [quantity]` | Sell catches, crops, or ruins fragments for server coins |
| `/arcade shift` | Work a career shift; one every 30 minutes |
| `/arcade shop` | View seeds, pet food, and equipment prices |
| `/arcade start` | Collect starter equipment and supplies once |
| `/arcade train` | Train with one pet food; 30 minute cooldown |
| `/arena challenge <member>` | Challenge another member using selected characters |
| `/arena profile [member]` | Show selection, training and arena record |
| `/arena rankings` | Show server arena rankings |
| `/arena resume` | Publish fresh controls for your current match here |
| `/arena select <id>` | Select a character you currently own |
| `/arena status` | Show your current or most recent arena match |
| `/arena train` | Train the selected character once per hour |
| `/boardgame battleship <opponent> [wager]` | Challenge a member to Battleship with private fleet boards |
| `/boardgame claim` | Collect wager coins held above the coin balance cap |
| `/boardgame connect4 <opponent> [wager]` | Challenge a member to Connect 4 |
| `/boardgame resume [match-id]` | Repost your active Connect 4 or Battleship board in this channel |
| `/boardgame stats [member]` | Show Connect 4 and Battleship records |
| `/cards blackjack [bet]` | Open a multiplayer Blackjack table (1–5 players) |
| `/cards resume [table-id]` | Repost an active Blackjack or Uno table if its message failed or was deleted |
| `/cards uno [max-players]` | Open a multiplayer Uno table with private hands (2–6 players) |
| `/choose <choices> [share]` | Pick one option at random |
| `/coinflip [share]` | Flip a coin |
| `/collection add <id> <name> <series> <pool>` | Add a server character (Manage Server) |
| `/collection artwork <id> [image]` | Set or remove server artwork on a character (Manage Server) |
| `/collection daily` | Collect the daily five-gem allowance |
| `/collection detail <id>` | Show character information |
| `/collection favorite <id>` | Toggle a favorite character |
| `/collection favorites [page]` | Show your favorite characters |
| `/collection find <search>` | Find a character by name or series |
| `/collection leaders [by]` | View top collections or gem balances |
| `/collection note <id> [text]` | Set or clear a note on an owned character |
| `/collection profile` | View roll and claim timers |
| `/collection release <id>` | Release a character for 10 gems |
| `/collection roll [pool]` | Roll a character for this channel |
| `/collection series [name]` | Hide or restore a series in your rolls |
| `/collection trade <member> <give> <receive>` | Offer a character swap to another member |
| `/collection upgrade` | Spend 20 gems for one extra roll per hour, up to five upgrades |
| `/collection view [member] [page]` | Show a collection |
| `/collection wish <id>` | Toggle a character on your wishlist |
| `/collection wishes [page]` | View your wishlist |
| `/creative ask <request> [character]` | Send a question to OpenAI |
| `/creative character <name> <description>` | Create or update a character (Manage Server) |
| `/creative characters` | List server characters |
| `/creative image <request>` | Generate an image with OpenAI |
| `/creative remove <name>` | Remove a server character (Manage Server) |
| `/creature collection` | View creature copies and essence |
| `/creature draw` | Open a free creature capsule every 30 minutes |
| `/creature evolve <species>` | Use two duplicate copies and two essence to evolve |
| `/creature guide` | Read capsule odds and evolution recipes |
| `/creature release <species> [count]` | Release duplicates for essence; retain your last copy |
| `/daily [guess]` | Solve today’s word scramble |
| `/game start <game> [opponent]` | Choose a game to start |
| `/market bid <listing> <amount>` | Bid server coins on an auction |
| `/market buy <listing>` | Purchase a fixed-price listing |
| `/market cancel <listing>` | Cancel your listing before its first bid |
| `/market claims` | Show available items, proceeds and bid refunds |
| `/market collect <asset>` | Move available coins or items to your account |
| `/market list [page]` | Browse active listings |
| `/market sell <item> <quantity> <price> [kind] [hours]` | List arcade items at a fixed price or auction the stack |
| `/party mafia` | Open a Mafia / Werewolf lobby (4–12 players) |
| `/party spyfall [minutes]` | Open a Spyfall lobby (3–10 players) |
| `/poker resume [table-id]` | Repost an active poker table if its message failed or was deleted |
| `/poker start [buyin] [small-blind]` | Open a 2–6 player Texas Hold’em table |
| `/roll [sides] [count] [share]` | Roll dice |
| `/tictactoe <opponent>` | Invite a member to play tic-tac-toe |
| `/trivia` | Play a private three-question quiz |
| `/wordle guess <word> [mode]` | Submit a 5-letter Wordle guess privately |
| `/wordle play [mode]` | Open your Wordle board privately |
| `/wordle share [mode]` | Post your spoiler-free Wordle grid in this channel |
| `/wordle stats [member]` | Show Wordle statistics and guess distribution |

## Music

| Command | Action |
| --- | --- |
| `/music clear` | Clear queued tracks |
| `/music filter <mode>` | Choose an audio filter |
| `/music history` | Show recent tracks |
| `/music join` | Join your voice channel |
| `/music leave` | Disconnect and clear the queue |
| `/music library` | List server library tracks |
| `/music like` | Save or unsave the current track |
| `/music liked` | List your saved tracks |
| `/music loop <mode>` | Set repeat mode |
| `/music lyrics [track]` | Read lyrics for the playing track or a named library recording |
| `/music move <number> <to>` | Move a queued track |
| `/music now` | Show the current track |
| `/music pause` | Pause playback |
| `/music play <query> [source]` | Play or queue a track or playlist |
| `/music playlist add <list> <query>` | Save a search, link or library track |
| `/music playlist delete <list>` | Delete this playlist |
| `/music playlist list` | List your playlists |
| `/music playlist play <list>` | Queue this playlist |
| `/music playlist remove <list> <position>` | Remove a saved track |
| `/music playlist show <list>` | Show saved tracks |
| `/music playtop <query> [source]` | Queue music at the front |
| `/music queue [number]` | View the queue |
| `/music remove <number>` | Remove a queued track |
| `/music resume` | Resume playback |
| `/music search <query> [source]` | Search the music provider |
| `/music seek <number>` | Seek to a time in seconds |
| `/music shuffle` | Shuffle the queue |
| `/music skip` | Skip or vote to skip |
| `/music skipto <number>` | Skip to a queue position |
| `/music volume [number]` | Set playback volume |
| `/musicquiz guess <answer>` | Submit a guess for the active music quiz round |
| `/musicquiz leaderboard` | Show the server Music Quiz leaderboard |
| `/musicquiz skip` | Vote or force-skip the current quiz clip |
| `/musicquiz start <playlist> [rounds] [seconds]` | Start a music quiz in your voice channel |
| `/musicquiz stop` | End the active music quiz |

## Member tools

| Command | Action |
| --- | --- |
| `/afk clear` | Clear your away status |
| `/afk set [reason]` | Show your away reason when someone mentions you |
| `/form list` | List available staff forms |
| `/form submit <name>` | Open a form; your response will be sent to staff |
| `/highlight add <keyword>` | Consent to direct-message alerts for a keyword |
| `/highlight clear` | Remove all your keyword alerts |
| `/highlight list` | List your keyword alerts |
| `/highlight remove <keyword>` | Remove one keyword |
| `/reminder add <minutes> <text>` | Schedule a reminder by direct message |
| `/reminder cancel <id>` | Cancel one of your reminders |
| `/reminder list` | List your pending or failed reminders |
| `/servertools counter list` | List configured counters and their channels |
| `/servertools counter remove <kind> [slot]` | Stop updating a counter; keep its channel |
| `/servertools counter set <kind> <channel> [template] [notation] [role] [source] [slot]` | Use an existing voice channel as a counter |
| `/servertools forms create <name> <prompt> <channel>` | Create or update a form that sends responses to staff |
| `/servertools forms remove <name>` | Remove a form and cancel undelivered responses |
| `/servertools starboard off` | Disable starboard and remove tracked posts |
| `/servertools starboard set <channel> <threshold>` | Use a public text channel for starred message links |
| `/servertools voice off` | Stop creating rooms; empty tracked rooms are still removed |
| `/servertools voice set <lobby> <limit>` | Create a room when a member joins this lobby |

## Server management

| Command | Action |
| --- | --- |
| `/rank join <role>` | Join a rank |
| `/rank leave <role>` | Leave a rank |
| `/rank list` | List joinable ranks |
| `/rolemenu create <name> <channel> <mode> <transport> [title] [max-selections]` | Create a menu |
| `/rolemenu list` | List configured menus |
| `/rolemenu option <name> <role> [label] [emoji] [requires] [excludes] [joinable]` | Add or update an option |
| `/rolemenu publish <name> [max-selections]` | Publish menu controls |
| `/rolemenu remove <name>` | Remove a menu |
| `/rolemenu remove-option <name> <role>` | Remove an option |
| `/servermanage activity <metric> [days] [format]` | Recorded daily activity totals |
| `/servermanage autorole list` | List autoroles |
| `/servermanage autorole remove <role>` | Remove an autorole |
| `/servermanage autorole set <role> <seconds>` | Set a delayed autorole |
| `/servermanage feed off` | Disable the event feed |
| `/servermanage feed set <channel> [events]` | Set the staff event channel |
| `/servermanage invites <member>` | Recent invite attribution for a member |
| `/servermanage milestone remove <metric> <threshold>` | Remove a milestone |
| `/servermanage milestone set <metric> <threshold> <channel>` | Set a milestone |
| `/voicelink list` | List links and restoration failures |
| `/voicelink reconcile` | Recheck voice presence and restore stale access |
| `/voicelink remove <voice-id>` | Remove a link and restore member access |
| `/voicelink set <voice> <text>` | Link a private text channel to a voice channel |

## Feeds

| Command | Action |
| --- | --- |
| `/feed add <provider> <account> <channel>` | Subscribe a channel to new posts or live streams |
| `/feed list [page]` | List subscriptions and delivery issues |
| `/feed remove <id>` | Remove a subscription |
