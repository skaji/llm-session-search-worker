# llm-session-search-worker

Private Codex and Claude conversation search across your computers. A Go CLI
reads local JSONL files, uploads only changed messages, and a TypeScript
Cloudflare Worker searches the shared D1 copy. Local JSONL files remain the
source of truth. This is a small, personal application, not a multi-user service.

## Worker

The deployment URL and allowed email are configured in the untracked `settings.json`.
The application database is `llm-session-search`; it is separate from the
throwaway `llm-session-search-playground` database.

```sh
npm ci
cp settings.example.json settings.json
# Edit settings.json: set url (HTTPS origin) and email.
npm run db:remote     # Apply schema migrations
npm run deploy
```

`npm run deploy`, `npm run dev`, and the database migration commands read
`settings.json` and generate the ignored `wrangler.local.json` from `wrangler.jsonc`.
The page footer shows the Git commit used for the build, with a warning if the
working tree had uncommitted changes. If Git metadata is unavailable, the commit
shows as `unknown`. The footer also shows when each device last reported its
sync status.
The URL hostname becomes the Worker custom domain; the email becomes `ALLOWED_EMAIL`
and the local development identity. The URL must be an HTTPS origin without a path.
Keep `settings.json` on each development/deployment machine; it is not committed.
Use the npm commands rather than invoking `wrangler deploy` directly.

In Cloudflare, protect **all traffic** to this Worker with an Access policy allowing only
the `email` in `settings.json`. In its Zero Trust application, enable only
One-time PIN and choose the desired session duration. These settings are
managed in Cloudflare, not by `npm run deploy`.

The Worker also requires `ctx.access.getIdentity().email` to match
`ALLOWED_EMAIL` (the `email` in `settings.json`). With Access missing or misconfigured,
it returns 403. Arbitrary email headers and the old probe secret cannot bypass
this check. Native invocation logs are disabled to avoid storing search terms
from request URLs in Workers Logs. Error logs contain no request data.

The browser UI supports words or quoted phrases, session-level AND across
messages, device and working-directory filters, recent sessions, and paginated
message reading, with each session's synced message count shown in the list and
on its detail page. Messages support plain text and optional Markdown rendering.
Browser searches submitted with the Search button are saved in D1 per authenticated
email. The latest 20 distinct queries are shared across devices; repeating a query
moves it to the top. Recent-search buttons rerun only the query, without device or
directory filters. Clear history removes that user's saved queries. Empty searches,
page navigation, reloads, and CLI/API searches do not write history.

The logout link uses Cloudflare's logout endpoint, which can also invalidate
sessions for other applications in the same Zero Trust organization.

## MCP

The Worker serves a stateless MCP endpoint at `/mcp`, protected by the same
Access identity and allowed-email check as the browser UI and HTTP API.
It exposes two read-only tools:

- `search_sessions`: `query` (defaults to empty for recent sessions), optional
  `cwd` and `device` filters, and `offset` (defaults to 0). Terms use session-level
  AND; double quotes match phrases. Each page contains up to 20 sessions.
  Pass `next_offset` as `offset` to continue.
- `get_session`: numeric `id` from a search result and `after` (defaults to 0).
  Each page contains up to 40 messages. Pass `next_after` as `after` to continue.
  A null cursor marks the end. Synced messages may contain truncation markers.

Tool results include both JSON text and structured content. Search results are
excerpts; retrieve the session messages before drawing conclusions. Source paths
refer to the originating computer. MCP reads do not write search history.

For OAuth clients, enable **Managed OAuth** in the existing self-hosted Access
application's **Advanced settings**, retaining its email policy and One-time PIN
login. Configure the allowed redirect URIs for the chosen client, or allow
localhost/loopback callbacks for a local client. Connect the client to the HTTPS
origin from `settings.json` with `/mcp` appended. Access handles OAuth discovery,
client registration, login, token issuance, and refresh; the Worker reads the
authenticated identity through `ctx.access.getIdentity()`.

See [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
Enabling OAuth is a separate Cloudflare configuration step; deploying the Worker
does not change Access settings. The MCP handler uses Workers' `nodejs_als`
compatibility flag for the SDK's request context, without Durable Objects.

## Install and configure the CLI

Requires Go 1.27 or later. The CLI supports macOS and Linux.

The CLI was previously named `llm-session-sync`. Existing configuration and
checkpoints remain in the same directory. After upgrading, update scripts and
background services to use `llm-session-search-worker-sync`.

```sh
go install ./cmd/llm-session-search-worker-sync
worker_url=$(node -p 'JSON.parse(require("fs").readFileSync("settings.json", "utf8")).url')
llm-session-search-worker-sync configure -url "$worker_url"
llm-session-search-worker-sync
```

Enable **Managed OAuth** on the same Access application as the Worker. Allow
loopback clients (`127.0.0.1`) and set **Grant session duration** to the desired
reauthentication interval (for example, Custom, 2160 hours for 90 days).
The default 15-minute access token lifetime is fine. The CLI and MCP share
the grant duration. The browser UI keeps its normal Access session duration.

`configure` asks for a unique, stable computer name, then opens a browser for
Cloudflare Access login. Use the allowed email from `settings.json` on the
same computer. The CLI uses a temporary loopback listener, dynamic client
registration, and authorization code flow with PKCE. It verifies the login
with the Worker before replacing the saved credentials. Neither setup nor
sync requires `cloudflared`.

To migrate from a saved application JWT or renew an expired grant, run:

```sh
llm-session-search-worker-sync login
```

An existing JWT still works until expiry. Upgrade any running sync process
before migrating because older versions cannot read OAuth credentials.
Login preserves the device name and checkpoints. It does not require a rebuild.
The CLI saves credentials in `~/.llm-session-search-worker/config.json` (0600)
alongside checkpoints in a private directory (0700). Never commit or share it.

Changing the device name creates another cloud copy. Delete the old copy
explicitly if that is not intended. To use another Worker, run
`llm-session-search-worker-sync configure -url https://your-worker.example.com`; changing
origins clears the previous token.

## Sync

With no command, the CLI syncs immediately and continues syncing every minute
in the foreground. Stop it with Ctrl-C. Sync errors are logged and retried at
the next interval. Default input directories are `$CODEX_HOME`
(or `~/.codex`) and `$CLAUDE_CONFIG_DIR` (or `~/.claude`). Codex archived sessions
are included, and both `.jsonl` and Zstandard-compressed `.jsonl.zst` files
are supported for both sources. Codex and Claude subagent files are excluded, matching the local app.

Session update times use the latest timestamp among the displayed user and
assistant messages. Hidden events and file modification times do not affect
them. If no displayed message has a valid timestamp, the API returns
`updated_at_ms: 0` and the UI shows "Unknown update time".

To update previously synced timestamps, upgrade the CLI on each source device
and run a normal sync.
Every sync rereads the local logs and uploads changed metadata, preserving
session IDs and URLs; no database migration or `-rebuild` is needed. Sessions
whose source logs are no longer available cannot be corrected from the cloud
copy alone, because individual message timestamps are not stored there.

```sh
llm-session-search-worker-sync -dry-run             # Parse and count; no uploads or checkpoint changes
llm-session-search-worker-sync                      # Sync continuously in the foreground
llm-session-search-worker-sync -interval 5m         # Change the sync interval
llm-session-search-worker-sync -once                # Sync once and exit
```

Continuous sync rereads the configuration before each sync, so you can run
`login` without restarting an OAuth-capable daemon. Sync, search and show
automatically refresh access tokens as needed. When the grant expires or
is revoked, run `login` again. Background sync never opens a browser to
renew an expired grant.

When upgrading from v0.0.15, deploy the Worker before upgrading the CLI or
applying migration `0005_drop_sync_status_expiry.sql`. The new Worker accepts
both status formats and works with either schema. The migration removes only
the obsolete expiry column and preserves the last report time.

The CLI reports its status after a successful sync, at most once per day
or sooner after a new login. The last report can be older than the latest sync.

To run the sync in the background on macOS, you can use
[macos-super-daemon](https://github.com/skaji/macos-super-daemon):

```sh
macos-super-daemon exec llm-session-search-worker-sync
```

Input-directory overrides are available as `-codex-home` and `-claude-home`;
pass an empty value to disable one source. `-data-dir` overrides the default
configuration directory for testing.
Only one sync command can run per data directory, including `-once`, `-rebuild`,
and `-dry-run`. The command holds a lock on `sync.lock` until it exits; the lock
file remains in the data directory and should not be deleted while sync is running.

By default, missing local session files do not remove cloud sessions. To remove
previously synced sessions that have disappeared locally:

```sh
llm-session-search-worker-sync -once -prune
```

To rebuild this device's cloud copy, including after losing a checkpoint or
recreating the remote database:

```sh
llm-session-search-worker-sync -rebuild
```

Rebuild runs once. It deletes only the
configured device's copy, then uploads the local source again. It is not an
atomic whole-device replacement, so search may temporarily show partial results.

## Search from the CLI

Flags must precede search words or the session ID. Output is JSON.

```sh
llm-session-search-worker-sync search 'github actions'
llm-session-search-worker-sync search -cwd /Users/skaji/src/github.com/skaji '"a phrase"'
llm-session-search-worker-sync search -filter-device imac -offset 20 database
llm-session-search-worker-sync show 123
llm-session-search-worker-sync show -after 100 123
```

Search returns up to 20 sessions with `next_offset`. Message retrieval returns
up to 40 records with `next_after`. Source paths and line numbers refer to the
originating computer; the message endpoint makes local file access unnecessary.

## Design and current limits

- The parsers are adapted from `github.com/skaji/llm-session-search`. They extract
  user/assistant conversation text, omit tool payloads, and remove known injected
  context. They have no dependency on that app or its running server.
- Each sync scans and hashes local messages. Unchanged records and metadata
  cause no HTTP requests. This favors a simple implementation over incremental
  local file-offset tracking.
- Identity is `(device, source, source_id)`; records are keyed by JSONL line.
  Changes, appended messages, and removed lines become bounded delta batches.
- A request contains at most 40 records and 128 KiB of JSON. The CLI also checks
  encoded byte size, including JSON escaping. A D1 batch updates the session,
  records, and FTS index atomically. Different batches can be visible separately.
- **Long messages are currently limited to roughly 16 KiB**, retaining the
  beginning and end with an explicit `[truncated]` marker. Original JSONL files
  are untouched. This bounds Worker CPU and response sizes; it is a limitation
  of this first version, not a D1 requirement.
- Checkpoints store metadata and record hashes. A pending batch temporarily
  includes its message text so a failed or interrupted request can be replayed
  before calculating the next delta. Successful batches are checkpointed locally.
  Duplicate requests are idempotent; no conflict resolution across competing
  uploaders with the same device ID is attempted.
- UTF-8 queries of at least three characters use FTS5 trigram; shorter terms scan
  text. Up to five terms are allowed. SQLite's built-in case folding applies.
- Images, attachments, tool output, and arbitrary Markdown rendering are outside
  the current scope. Existing transcript secrets are not automatically redacted.

## Development and tests

```sh
npm run dev                     # 127.0.0.1:8790, separate from the local app's 8787
npm run typecheck
npm test                        # Worker + Go CLI integration, synthetic data

gofumpt -w cmd internal
goimports -w cmd internal
go build ./...
go test ./...
golangci-lint run ./...
```

`npm run dev` automatically applies pending migrations to the local D1 database
before starting the server. It does not modify the remote database.

`npm run dev` sets an `access.dev` identity from `settings.json` solely for local development.
It is not deployed as an authentication bypass. Use a separate CLI data directory
with `configure -data-dir /tmp/session-search-dev -url http://127.0.0.1:8790`
and synthetic input directories for local manual testing. Local setup does not
ask for an Access token.

The original feasibility results are in [docs/d1-experiment.md](docs/d1-experiment.md).
Legacy SQL probes now use `wrangler.probe.jsonc` and the disposable playground
D1 only. Run them with `npm run probe:d1` or `npm run probe:d1:remote`. They delete
fixtures in that disposable database. The legacy probe Worker is not deployed
by the main configuration; its source is retained as `src/probe.js`.

## CLI releases

`llm-session-search-worker-sync -version` prints the release version (for example, `0.1.0`).
Plain `go build` builds report `dev`. This command does not require CLI configuration.

Pushing a version tag such as `v0.1.0` runs the release workflow. After Go tests
pass, GoReleaser creates a GitHub Release with these archives and `checksums.txt`:

- `llm-session-search-worker-sync-darwin-arm64.tar.gz`
- `llm-session-search-worker-sync-linux-amd64.tar.gz`
- `llm-session-search-worker-sync-linux-arm64.tar.gz`

Each archive contains the CLI, README, and example settings. Local settings and
credentials are not included. The workflow uses the built-in `GITHUB_TOKEN`;
no Cloudflare credentials are needed. It does not deploy the Worker.

To validate packaging locally without publishing:

```sh
goreleaser check
goreleaser release --snapshot --clean
```

GoReleaser writes its output to `release-dist/`.

## Message display

Session pages display up to 40 messages per page.

Session pages show user messages in blue bubbles aligned to the right and
assistant messages on the left. Role labels and source line numbers are hidden;
search links still jump to the matching message.

Search results open session pages with `markdown=1`. Use the Markdown checkbox
or add `markdown=1`
to a session URL to render Markdown, including tables and fenced code blocks.
`markdown=0` (or no parameter) keeps plain text. Pagination and the link back to
the beginning preserve this setting. Markdown is rendered in the browser to
avoid adding Worker CPU time; raw HTML is displayed as text. If JavaScript is
unavailable, the original text remains readable.

Session message counts include all synced user and assistant records, regardless
of the current search or message page. D1 stores `sessions.message_count` and
updates it with insert/delete triggers; editing or retrying a message does not
increment it. Migration `0003_message_count.sql` backfills existing counts without
resyncing. Apply it with `npm run db:remote` before deploying this version to
production; `npm run dev` applies it automatically to the local database.
