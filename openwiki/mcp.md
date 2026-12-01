# MCP server for outside agents

Capy serves a remote MCP endpoint so a user can connect Claude, ChatGPT,
Claude Code, Cursor and similar clients, which then act as that user with that
user's permissions. The plan, its decisions (D1–D26) and the phases are in
`todo-mcp.md`, and the decisions are recorded in `human/mcp.md`; this page
describes what is built. Status: phase 0 (the
endpoint, authorization, connections and one tool, `list_workspaces`).

The in-app chat agent is separate and unchanged: nothing here changes what it
is sent (D17).

## Where it runs

The Go gateway serves MCP from `server/internal/mcpserver`, wired in
`httpapi.New`:

```
client ─HTTPS─▶ Cloudflare ─tunnel─▶ gateway
  mcpserver.Gate: MCP host → MCP handler (/healthz → app router); other hosts → app router (MCP paths 404)
  MCP handler (own chain: trace, access log, recovery, Sentry):
    POST /mcp: Origin check → signing keys held → bearer token → user:base → account
               → connection → tool scope → go-sdk (stateless)
    GET /.well-known/oauth-protected-resource[/mcp]: RFC 9728 metadata
  tool → in-process request through the app router as the user
```

- **Hosts.** `MCP_HOSTS` lists the MCP host names: `mcp.capynotebook.com` and
  `mcp-uat.capynotebook.com` (D4). A request whose `Host` is one of them
  reaches only the MCP handler, which serves `/mcp` and the metadata and
  answers 404 to every other path (`/dl/*` and `/ul/*` arrive in phases 1
  and 2), except `/healthz`, which the app answers on every host. Every other
  host answers 404 to `/mcp`, `/mcp/*`, `/dl/*`, `/ul/*` and `/.well-known/*`
  (the decoded path, so `/%6Dcp` too). Only `Host` routes; `X-Forwarded-Host`
  is ignored. The gate reads `Host` because the gateway otherwise
  routes by path, so the tunnel ingress for an MCP host must pass the client's
  `Host` (no `httpHostHeader`). The edge rule `capy_block_internal_paths`
  blocks `/api/internal/` and `/internal/` on the MCP hosts too.
- **Own chain.** `/mcp` never passes the session middleware or the global
  limiter, so an unauthenticated MCP call never lands in the anonymous
  per-address bucket that every Claude.ai user would share. After the token
  check each MCP message (any method, `initialize` and `tools/list`
  included) takes one request from the user's general allowance, `user:base`,
  which the app shares (300 a minute, §7; `ratelimit.Limiter.TakeBase`).
  Over it the answer is HTTP 429 `rate_limited` with `Retry-After`; while
  Redis cannot count, the message passes, as the app's base bucket does. A
  tool's in-process requests carry `ratelimit.WithBaseTaken`, so they take
  only their route's class buckets and one call is charged once. The `mcp`
  class buckets (D11) and their `isError` refusals come in phase 1.
- **Transport.** The official Go SDK (`github.com/modelcontextprotocol/go-sdk`
  v1.9.0) in stateless Streamable HTTP, which negotiates spec 2026-07-28 with
  clients that speak it and older revisions with the rest. `GET` and `DELETE`
  answer 405. `net/http`'s `CrossOriginProtection` refuses a browser `POST`
  from another origin with 403. The SDK also refuses a non-loopback `Host`
  on a loopback connection (kept on: `DisableLocalhostProtection` stays
  unset), so local development uses `127.0.0.1` as its MCP host
  (`deploy/.env.example`) and the app keeps `localhost`; the Docker
  healthcheck on `127.0.0.1` still reaches `/healthz`.
- **Tools run as requests.** A Go tool builds a request (`GET
  /api/workspaces`, for example) and serves it through the app router with
  the user in a context value (`auth.WithDispatchedUser`), which the session
  middleware takes in place of a token. No request from the network can carry
  it. Validation, body caps, per-operation middlewares, account gates and the
  route's rate class apply as for the app. A 404 or 403 reads "not found or
  not allowed" in the tool result; other refusals carry their status and the
  route's code and message.

## Authorization

Clerk is the authorization server (D3). Capy writes no authorize, token,
consent or refresh code.

1. A client calls `/mcp` with no token. The SDK's `RequireBearerToken` answers
   401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
2. The metadata names the resource (`MCP_RESOURCE_URL`), Clerk's issuer
   (`MCP_CLERK_ISSUER`) as the only authorization server, the scopes
   `capy:read` and `capy:write`, and `header` as the bearer method. It is
   also served at `/.well-known/oauth-protected-resource/mcp`, where clients
   probe without a pointer. Claude requests `scopes_supported` when the 401
   names none.
3. The client registers with Clerk (CIMD or DCR), the user signs in and
   consents on Clerk, and the client trades the code at Clerk for a JWT
   access token and a refresh token.
4. Each call is checked in Go with no call to Clerk (`verifier.go`): an RS256
   JWT with header `typ` `at+jwt` (RFC 9068, as Clerk's own SDK requires),
   signed by a key of the instance's JWKS (read through the Backend API with
   `CLERK_SECRET_KEY`), `iss` equal to `MCP_CLERK_ISSUER`, unexpired (30 s
   leeway), `aud` holding `MCP_RESOURCE_URL` exactly, a `sub`, a `client_id`,
   and `capy:read` or `capy:write` in `scope` (space-separated) or `scp`
   (array). Anything else is 401 `invalid_token`. A session token fails on
   `typ` and `aud`, and a UAT token fails production's `aud` and `iss`.
5. `tools/list` follows the granted scopes: `list_workspaces` needs
   `capy:read` (`toolScopes` in `tools.go` names each tool's scopes). A
   `tools/call` of a known tool the token lacks scope for answers 403 with
   `WWW-Authenticate: Bearer error="insufficient_scope", scope="<every scope
   it needs>", resource_metadata="…"` (§2), so the client can ask its user
   for more; an unknown tool is the SDK's JSON-RPC error.

**Signing keys** (`verifier.go`). The key set is read again when it is over
an hour old or lacks the token's key id, at most once a minute whether the
last read worked or not; concurrent requests share one read, outside the
mutex. A failed read keeps serving the keys already held. While no key is held
at all (Clerk unreachable since boot), a request with a token answers 503
`token_keys_unavailable` with `Retry-After`, never 401.

**The app API and the Ops API refuse MCP tokens.** clerk-sdk-go checks no
audience and lets a token without `azp` through, so the session middleware
(`auth.Middleware`) and the Ops API's Clerk check (`ops.clerkVerifier`) admit
only session-shaped tokens (`auth.SessionToken`): a `sid`, and no `aud`,
`scope`, `scp` or `client_id` claim (any value, null included). An MCP token
at `/api/*` is 401 on an app host and 404 on an MCP host, and 401 on the Ops
API.

**Accounts.** The chain admits an existing, unlocked Capy account only
(`store.MCPAccountAllowed`, D2): a Clerk user who never opened the app gets
403 `account_not_found` and nothing is provisioned; a suspended, deleted or
deletion-pending account gets 403 with the app's lock code.

## Connections

`mcp_connections` (migration 0202) holds one row per app a user let act as
them: user, OAuth client id, the client's name and logo (empty until read from
its metadata, a later phase), registration (`cimd` when the client id is an
https URL, else `dcr`), the scopes of its latest call, `created_at`,
`last_used_at` and `revoked_at`.

- **Per request** (`store.AdmitMCPConnection`, one statement): the newest row
  for the user and client decides. Revoked → 403 `connection_revoked`;
  `last_used_at` older than 30 days → 403 `connection_lapsed` (D22);
  otherwise `last_used_at` moves to now when it is over a minute old, and
  `scopes` becomes the token's when they differ, so a grant widened by
  re-consent shows as granted. The row is the gate because
  Clerk cannot recall a JWT and its refresh tokens never expire, so after a
  revoke the client may keep refreshing tokens the chain refuses.
- **Creation (fallback).** Whether Capy can run its own code on Clerk's
  consent Allow is unconfirmed, so the first authorized call with no row for
  that user and client makes one, under an advisory lock so racing first
  calls make one row. A revoked or lapsed row refuses calls until the user
  reconnects. `createMCPConnection` is the one place a row starts, so moving
  creation to Allow later means calling it from there and refusing the
  no-row case in `AdmitMCPConnection`.
- **App routes** (signed-in user, own rows only): `GET /api/mcp-connections`
  lists rows newest first with `state` `live`, `revoked` or `lapsed`
  (history included); `POST /api/mcp-connections/{id}/revoke` revokes
  (idempotent); `POST /api/mcp-connections/{id}/reconnect` makes a new row with
  the same client when the given row is the client's newest and is revoked or
  lapsed, else 409 `connection_not_reconnectable`; it starts with the old
  scopes and takes the token's on its next call. Another account's id
  answers 404 on both. Settings →
  Connected apps comes later from mocks.
- Account purge deletes the rows.

## Tools

| Tool | Scope | Reads | Result |
|---|---|---|---|
| `list_workspaces` | `capy:read` | `GET /api/workspaces`; with `workspace_id`, `GET /api/workspaces/{id}` and `…/topics` | `workspaces` (id, name, description, kind, role, `can_edit`, `can_manage_members`, counts, tags) and, with `workspace_id`, `topics` |

Results carry `structuredContent` and the same JSON as text. Annotations are
set explicitly on every tool (`title`, `readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint: false`), since the spec's defaults are
destructive and open-world.

## Configuration

| Variable | Example (UAT) | Meaning |
|---|---|---|
| `MCP_HOSTS` | `mcp-uat.capynotebook.com` | Comma-separated host names (lower case, no port) that serve only MCP |
| `MCP_RESOURCE_URL` | `https://mcp-uat.capynotebook.com/mcp` | The URL users give their client; the metadata's `resource` and every token's `aud`. Must be on one of `MCP_HOSTS` with path `/mcp` |
| `MCP_CLERK_ISSUER` | `https://clerk.uat.capynotebook.com` | The Clerk Frontend API origin; the metadata's authorization server and every token's `iss` |

All three or none (none serves no MCP host); the gateway refuses to start
otherwise, and with MCP on it needs `CLERK_SECRET_KEY`. They are `app`
variables in `deploy/env-manifest.json`. Manual setup (Clerk, DNS, tunnel,
edge rule, Claude's egress) is in `deployment-runbook.md` §2.5.

## Tests

`server/internal/mcpserver/mcpserver_test.go` (token negatives, admission,
metadata, host gate, key read failures, `insufficient_scope`, `Config.Validate`,
protocol through an in-process go-sdk client),
`server/internal/httpapi/mcp_test.go` (the same through the full gateway with
Postgres and Redis, connection routes, the anonymous bucket, one charge per
message), `server/internal/store/mcp_connections_test.go`,
`server/internal/auth/oauth_refusal_test.go` and
`server/internal/ops/clerk_azp_test.go`. What the in-app chat agent is sent is
pinned by `pipeline/tests/test_chat_profiles.py` (D17). Rows in
`test-catalog.md`.
