# Music, feeds and optional services

## Standalone music player

Give Zetacord Connect and Speak in a regular guild voice channel. Start a Lavalink v4 server with Discord voice support, then set `LAVALINK_URL` (HTTP or HTTPS origin) and `LAVALINK_PASSWORD` in Zetacord’s environment. Use TLS when connecting across a network. Lavalink performs streaming and decoding. Provider links and search depend on its source managers, plugins and the provider's availability. [Lavalink configuration](https://lavalink.dev/configuration/config/file.html)

For a local audio server with YouTube, Spotify, and Apple Music plugins preconfigured, set `LAVALINK_URL=http://127.0.0.1:2333` and a strong `LAVALINK_PASSWORD` in the bot's `.env`. From the repository root, run:

```sh
docker compose --env-file .env -f examples/audio/compose.yaml up -d
```

The Compose stack mounts `examples/audio/application.yml`, which loads `youtube-plugin` (`dev.lavalink.youtube:youtube-plugin:1.18.2`) for YouTube and YouTube Music (`ytsearch`, `ytmsearch`, video and playlist URLs) and `lavasrc-plugin` (`com.github.topi314.lavasrc:lavasrc-plugin:4.8.3`) for Spotify and Apple Music mirroring through YouTube. It also serves an original sound-check clip inside the Compose network (`integrations.musicLibrary.soundcheck` pointing at `http://library:8080/soundcheck.ogg`). Restart Zetacord, join voice and use `!play library:soundcheck`, `/music play query:<song>`, or paste a YouTube, Spotify, or Apple Music track/playlist link. Run the same Compose command with `down` in place of `up -d` to stop the audio services.

- **YouTube & YouTube Music:** works out of the box with `youtube-plugin`. Supports `youtube.com`, `youtu.be`, and `music.youtube.com` track and playlist links, plus `ytsearch:` (`yt:`) and `ytmsearch:` (`ytm:`) search prefixes or the optional `source` parameter on `/music play`, `/music playtop`, and `/music search`.
- **Spotify:** supports `open.spotify.com`, `play.spotify.com`, and `spotify:` URIs for tracks, albums, playlists, and artists. Set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in `.env` (from the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)) to enable full LavaSrc Spotify resolution and `spsearch:` / `source:Spotify` text search. If Spotify API credentials are omitted, Zetacord automatically resolves public Spotify track, album, playlist, and artist links (up to 100 tracks per collection) via YouTube Music / YouTube search.
- **Apple Music:** works out of the box via LavaSrc's Apple Music source (`music.apple.com` and `embed.music.apple.com` playlist, album, song, `?i=` track, and artist links, plus `amsearch:` / `am:` / `source:Apple Music` text search). Set `APPLE_MUSIC_MEDIA_API_TOKEN` or `APPLE_MUSIC_COUNTRY_CODE` in `.env` to override the automatic web token or storefront region. If the connected Lavalink node does not have LavaSrc Apple Music enabled, Zetacord automatically falls back to resolving public Apple Music links (up to 100 tracks per collection) via YouTube Music / YouTube.
- **Playlists across all three:** `/music play`, `/music playtop`, `!play`, and `/music playlist add` accept playlist and album URLs from YouTube, YouTube Music, Spotify, and Apple Music. Large playlists queue up to the 500-track server queue limit instead of failing outright.

For a different library, put an HTTP audio file you control in the server library, enable the HTTP source on Lavalink and restart the bot with this local configuration.

```json
{
  "integrations": {
    "musicLibrary": { "intro": "https://media.example.org/intro.ogg" },
    "musicLyrics": { "intro": "Lyrics or notes for the recording." }
  }
}
```

Choose the default text search source using `integrations.musicSearch`. The default is `ytsearch`; `ytmsearch`, `spsearch`, `amsearch` and `scsearch` are also supported when enabled on your Lavalink node. You can override the default per request with the `source` option or a prefix (`yt:`, `ytm:`, `sp:`, `am:`, `sc:`, `ytsearch:`, `ytmsearch:`, `spsearch:`, `amsearch:`, `scsearch:`).

Join a voice channel and run `/music play query:library:intro` or `!play intro`. An exact library name plays the configured recording. `/music search` checks library titles before the external provider. `/music library` lists names. `/music lyrics track:intro` returns the supplied notes or lyrics privately. Listeners can omit the track name to use the current recording. The prefix form `!lyrics [track]` delivers the file by DM. For automatic lookup, install LavaLyrics and a supported lyrics source on your audio node. [LavaLyrics setup](https://github.com/topi314/LavaLyrics). Keep signed and credential-bearing URLs out of the library. A provider may expose the source URI through track metadata.

Use `/music queue`, `now`, `search`, `pause`, `resume`, `seek`, `volume`, `loop`, `filter`, `skip`, `move`, `remove` or `shuffle` in the same voice channel. Members can vote to skip. Set `role.dj` to allow shared playback controls. Manage Server and the sole listener also qualify. `/music playlist` saves and replays personal lists. `like`, `liked` and `history` store favorites and recent titles. The current queue and skip votes last for the player session. Prefix shortcuts include `!p`, `!q`, `!np` `!dc`, `!replay` and `!loopqueue`.

## Social alerts

Use `/feed add` with a provider, account and destination. The initial read establishes a baseline. Subsequent checks post new entries oldest first. `/feed list` shows subscription IDs and delivery failures. `/feed remove` stops a subscription. New items that leave a provider's recent-results window between successful polls can be missed.

| Provider | Account field | Operator configuration |
| --- | --- | --- |
| YouTube | Channel ID beginning with UC | Public uploads feed |
| Bluesky | Public account handle | Public author feed |
| Steam | Numeric app ID | Public game news |
| RSS, podcast | Configured short name | Set the name under `integrations.rss` to a trusted HTTPS Atom or RSS URL |
| Reddit | Subreddit name | `REDDIT_ACCESS_TOKEN` for the Reddit API |
| X | Numeric user ID | `X_BEARER_TOKEN` with timeline access |
| Twitch | Broadcaster login | `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` |
| Kick | Channel slug | `KICK_CLIENT_ID` and `KICK_CLIENT_SECRET` with channel-read access |
| Instagram | Local account alias | Set `INSTAGRAM_GRAPH_VERSION` and `INSTAGRAM_TOKEN_<ALIAS>` for an authorized professional account |
| TikTok | Local account alias | Set `TIKTOK_TOKEN_<ALIAS>` for an authorized account with video-list access |

Uppercase account aliases in environment variable names. Operators supply and renew account tokens. Twitch and Kick application grants refresh automatically. Add sources only after the provider permissions you need have been granted.

## Creative commands

`/creative ask` submits one user-entered request to OpenAI. `/creative image` generates an image. Responses are private. Manage Server can maintain named characters with `/creative character`; naming a character includes its configured description in the request. Requests exclude channel history. Ask uses the Responses API with storage disabled. Image requests require a model that returns base64 image data. [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) · [Images API](https://developers.openai.com/api/reference/resources/images)

Both features start disabled. To enable one, set `OPENAI_API_KEY`, `ZETACORD_AI_TEXT_MODEL` or `ZETACORD_AI_IMAGE_MODEL`, and its positive integer `ZETACORD_AI_TEXT_DAILY_LIMIT` or `ZETACORD_AI_IMAGE_DAILY_LIMIT`. Limits count attempts across the server. Each member can submit up to ten text and two image requests per UTC day within those budgets. The provider bills the operator's account under its own terms.

## Membership roles

If your Discord application is eligible for monetization, create user subscription SKUs in the Developer Portal and configure `integrations.memberships` as an object mapping each SKU ID to a role ID. Give Zetacord Manage Roles and place its role above the subscription roles. `/membership plans` displays Discord purchase buttons for available user subscriptions. `/membership sync` checks the member's Discord entitlements and applies the matching roles. The bot periodically reconciles its own grants, including after restarts. Ordinary commands work without purchasing a plan. Checkout, eligibility, pricing, cancellation and payouts are handled by Discord. [Discord app subscriptions](https://docs.discord.com/developers/monetization/implementing-app-subscriptions)

## Appearance, birthdays and reputation

`/appearance settings` changes the local prefix, embed color and bot activity. An empty prefix in configuration or the command's `off` setting disables prefix commands. Enable Message Content to use a prefix. `/appearance welcome` enables a customized PNG in the configured welcome channel. Manage Server can change the bot nickname, and the configured bot owner can change the account avatar or banner. `/rankcard style` saves two colors for an enrolled member's XP card.

`/birthday set` records a month and day. `/birthday upcoming` lists upcoming opt-in birthdays. Manage Server chooses an announcement channel and members can withdraw with `/birthday remove`. Announcements follow UTC, including February 29 in leap years. `/reputation give` lets each member thank one other member per UTC day. Reputation, XP, staff-awarded points and spendable coins are separate balances.
