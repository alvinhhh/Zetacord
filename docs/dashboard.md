# Control Panel

The optional Control Panel shows statistics for the configured Discord server, the command activity ledger, editable message XP settings, a shop editor and giveaway appearance controls. It uses the bot's shared SQLite database. Message XP awards are not individually recorded in the ledger. The daily and work cards count members whose latest claim was within the past 24 hours; they do not count historical claims.

## Configuration

Without `DISCORD_DASHBOARD_ORIGIN`, the dashboard opens no listener. To enable it, set:

```text
DISCORD_APPLICATION_ID=<Discord application ID>
DISCORD_GUILD_ID=<configured server ID>
DISCORD_DASHBOARD_CLIENT_SECRET=<Discord OAuth2 client secret>
DISCORD_DASHBOARD_ORIGIN=https://control.example.com
DISCORD_DASHBOARD_HOST=127.0.0.1
DISCORD_DASHBOARD_PORT=3838
```

Keep the client secret in the runtime environment. Register the exact redirect URI `https://control.example.com/oauth/callback` in the Discord application's OAuth2 configuration. Only the `identify` scope is requested. No bot invite or guild-wide OAuth scope is needed for sign-in.

The origin must be an explicit HTTPS origin without a path, query, fragment or credentials. The HTTP listener accepts only `127.0.0.1` or `::1`, so put it behind an HTTPS reverse proxy on the same machine. The proxy must preserve the public `Host` header. Forwarded host and protocol headers are ignored. Example nginx location inside the HTTPS server for `control.example.com`:

```nginx
location / {
    proxy_pass http://127.0.0.1:3838;
    proxy_set_header Host $host;
    proxy_http_version 1.1;
    client_max_body_size 4k;
}
```

For a public origin with a nondefault port, preserve that port in the upstream Host header, for example with nginx `$http_host`. Do not expose the listener through a separate public HTTP port. Browser cookies require HTTPS. The page uses no third-party scripts, fonts or analytics.

## Access and sessions

Sign in with a Discord account that currently has **Manage Server** in the configured server. Administrators and the server owner qualify through Discord's permission model. The bot fetches current roles and current membership on every management request. Permission loss, leaving the server or a Discord fetch failure denies access and invalidates the session. The bot must be able to fetch that member and the server's roles.

OAuth uses PKCE plus a five-minute, single-use state tied to a separate initiating-browser cookie. Login tokens are exchanged server-side and are never put in cookies, HTML or SQLite. The server discards OAuth tokens after identifying the account. Session cookies contain only a random identifier and use Secure, HttpOnly, SameSite=Lax and the `__Host-` prefix. Sessions expire one hour after sign-in and are held in memory; restarting the bot signs everyone out. Multiple pending logins in the same browser replace its login binding, so finish the latest attempt.

Every state-changing route requires a session, a current permission check, the exact configured Origin and a per-session CSRF token. Sign-out uses POST. XP settings use the engagement store's validation and an atomic activity receipt with the operator's Discord member ID. The dashboard cannot change balances, opt members in, grant roles, send messages or manage another server.

## Integration

`src/dashboard.js` exports `commands: []`, `init(db)` and `async ready(client, context)`. `context` supplies `{ config, db }`, with `config.server.id` selecting the sole server and `db` being the shared `node:sqlite` `DatabaseSync`. Initialization creates engagement tables idempotently. Call `ready` after Discord is ready; retain the returned handle and await its `stop()` during shutdown before closing SQLite. A disabled dashboard returns a no-op handle. Configuration or bind errors reject startup so the operator can fix them.

Routes: `GET /`, `/settings`, `/activity?page=1`, `/login`, `/oauth/callback`, `/assets/dashboard.css`; `POST /settings/xp`, `/logout`. The dashboard intentionally offers no JSON API. Activity is paged in groups of 50 and all database reads are limited to the configured server.

Run the route and authentication tests with:

```sh
node --test test/dashboard.test.js
```

Tests use an actual loopback HTTP listener, an in-memory SQLite database and mocked Discord endpoints/member fetches. Production HTTPS termination and a real Discord application must be configured separately.
