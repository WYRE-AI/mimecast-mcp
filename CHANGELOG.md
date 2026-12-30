# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Node HTTP transport refuses to start when CONDUIT_S2S_SECRET is shorter than 32 characters.
- Upgrade busybox in the container image to 1.38.0-r13 or later (`apk upgrade --no-cache busybox busybox-binsh` in the runtime stage). This clears CVE-2026-124747 (high), CVE-2026-38753 and CVE-2026-38755 (medium), and CVE-2025-60876 (low), which the `node:26-alpine` base still ships as busybox 1.38.0-r9.
- Bump vite to 8.4.3 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).

### Added

- **Handler-level test coverage for all domain tools.** The tool surface (registration, `_meta`, resource wiring) and credential isolation were already well tested, but the request-shaping/response-mapping logic inside each domain handler's `handleCall()` was only exercised for `mimecast_get_message_info`'s card-building path — `mimecast_find_message`, `mimecast_hold_message`, `mimecast_release_message`, `mimecast_get_queue_status`, `mimecast_get_threat_incidents`, `mimecast_get_ttp_logs` (all three `type` branches), and `mimecast_get_audit_events` were never actually invoked by a test. Added `src/__tests__/messages.handlers.test.ts`, `src/__tests__/queue.handlers.test.ts`, and `src/__tests__/threats.handlers.test.ts`, which mock `@wyre-technology/node-mimecast` and invoke every exported tool handler directly, asserting both the outbound call shape (snake_case tool args → the client's camelCase params) and the response transformation (raw API response → the tool's returned JSON), plus the non-array-response normalization, `unknown tool` branch, and error-propagation path for each.

- **Interactive message card via MCP Apps (SEP-1865).** `mimecast_get_message_info` results now render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other hosts advertising the `io.modelcontextprotocol/ui` extension), instead of a wall of JSON. The card shows the subject, delivery status, sender/recipients as display-name-resolved strings, key timestamps, route, sender IP, spam score, size, attachment presence, and any rejection details. The card is read-only — hold/release stay explicit model-driven tool calls. Non-App hosts are unaffected: the tool's JSON payload is unchanged apart from a new `_card` field.
  - The renderable tool advertises the UI via `_meta` (`ui/resourceUri`, plus the nested `ui.resourceUri` form) pointing at a new `ui://mimecast/message-card.html` resource served as `text/html;profile=mcp-app`. The card HTML is a self-contained vite single-file bundle embedded at build time (`src/generated/message-card-html.ts`, committed), so it serves identically from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime. The server now declares the `resources` capability and answers `resources/list` / `resources/read` (`src/resources.ts`) on both the Node and Worker entry points.
  - The card is neutral by default (system fonts, no vendor identity, no external fetches) and brandable via `window.__BRAND__` injection or `MCP_BRAND_*` env vars (`MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT`): at serve time the server replaces the card's BRAND_INJECT marker with an inline, `<`-escaped `window.__BRAND__` script, so self-hosters can theme the card without rebuilding. No brand configured = HTML served unchanged.
  - The card payload builder is best-effort: an unexpected `MessageInfo` shape drops the card without affecting the tool result. New contract tests in `src/__tests__/mcp-apps.test.ts` pin the `_meta` advertisement, the `ui://` resource wire shape, the neutral-default/brand-injection behavior, and the card normalization.

### Fixed

- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- `GET /health` (and new `/healthz` alias) is now a shallow, unauthenticated
  liveness handler that always returns HTTP 200 `{"status":"ok"}` without
  checking credentials. Previously `/health` ran `getCredentials()` and
  returned HTTP 503 whenever credentials were absent. In gateway mode
  credentials arrive per-request via `X-Mimecast-*` headers on `/mcp`, so the
  probe endpoint had none and returned 503 on every check — causing Azure
  Container Apps to mark the revision Unhealthy and SIGTERM the container in a
  crash loop (and emitting a `Missing Mimecast credentials` warning every 30s,
  matching the probe period).

### Changed

- Require a valid X-Gateway-S2S header on the Cloudflare Workers /mcp route by default; refuse requests when CONDUIT_S2S_SECRET is unset unless MCP_ALLOW_INSECURE_DEV=1. Restrict CORS: no Access-Control-Allow-Origin by default, optional CORS_ALLOWED_ORIGINS allowlist. README: corrected Workers notes, added Deployment models.

- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.

