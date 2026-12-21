# Skills Hub

One self-hosted registry for agent skills (`SKILL.md` folders). Serve curated
skills to any MCP-capable agent with **per-token visibility**, manage everything
from a web UI, and import from any GitHub repo the way `npx skills` does.

**One process, one SQLite file, one volume.** No native deps, no external
database.

| Overview | Dark mode |
|---|---|
| ![Skills Hub overview — light theme](docs/screenshots/dashboard-light.png) | ![Skills Hub overview — dark theme](docs/screenshots/dashboard-dark.png) |
| **Skills ledger** | **Token scoping** |
| ![Skills ledger with categories and tags](docs/screenshots/skills.png) | ![Token detail with live visibility preview](docs/screenshots/token-detail.png) |

[![Docker image](https://github.com/bacnh85/skills-hub/actions/workflows/docker.yml/badge.svg)](https://github.com/bacnh85/skills-hub/actions/workflows/docker.yml)

## What it does

- **Admin web UI** — skills, categories, collections, tags, tokens, sources,
  AI-assisted organisation, an AI assistant chat with saved sessions, and a full
  audit log. Light and dark themes.
- **MCP server** at `/mcp` — five tools with three-tier progressive disclosure,
  so agents fetch only what they need.
- **Per-token visibility** — issue one token per project or machine; each token
  sees only what you assign to it.
- **Import pipeline** — point it at `owner/repo` or a URL; every import is
  linted and scanned for prompt injection before it lands.
- **Client HTTP** — `GET /s/<name>/SKILL.md`, `GET /s/<name>.tgz`,
  `GET /c/<collection>.tgz`, compatible with `npx skills add`.

## Quick start (Docker Compose)

```bash
mkdir skills-hub && cd skills-hub
curl -O https://raw.githubusercontent.com/bacnh85/skills-hub/main/docker-compose.yml
docker compose up -d
docker compose logs | grep "Admin token" -A 2   # shown once on first boot
```

Open `http://localhost:8787/ui/index.html`, paste the admin token, done.
Prefer a fixed token? Set `ADMIN_TOKEN` in `docker-compose.yml` before first boot.

To build locally instead of pulling:

```bash
git clone https://github.com/bacnh85/skills-hub && cd skills-hub
# uncomment "build: ." in docker-compose.yml
docker compose up -d --build
```

### Run from source (Node 22+)

```bash
npm install
npm run build
npm start            # prints a generated admin token on first boot
```

## Connect an agent

Issue a client token in the UI (**Tokens → Issue**), assign what it may see,
then wire up your agent:

```bash
claude mcp add skills-hub --transport http \
  --header "Authorization: Bearer ct_…" \
  http://localhost:8787/mcp
```

Or install a skill directly with the standard CLI — no MCP setup needed:

```bash
npx skills add http://localhost:8787/s/pdf-report.tgz?token=ct_…
```

## Two-way skill sync (per project or global)

The `skills-hub` CLI syncs skills both directions between a project and this
hub. Pin the project's skill scope in `.agents/skills.json` (committed):

```json
{ "hub": "http://localhost:8787", "skills": { "pdf-report": "1.2.0", "browser-automation": "latest" } }
```

```bash
npx github:bacnh85/skills-hub sync     # pull pinned versions into .agents/skills/
npx github:bacnh85/skills-hub status   # drift report (local edits, hub updates)
npx github:bacnh85/skills-hub push     # publish changed skills back to the hub
```

Env: `HUB_URL` (or the manifest `hub` field) and `HUB_TOKEN` (`ct_…` client
token or the admin token). Add `--global` to operate on `~/.agents/skills/`
instead of the project dir.

The sync policy is git-style, never merge: **pull refuses to overwrite local
changes** (hash-checked against `.agents/skills.lock.json` — commit it for
reproducible new-machine setups), and **push always creates a new version**.
Pushes with a client token land **pending** until an admin approves them in
the UI; pushes with the admin token publish immediately. Binary files are
skipped with a warning (the hub stores text only).

### pi coding agent

Copy the bundled extension for one-command sync inside pi:

```bash
cp pi-extension/skills-hub.ts ~/.pi/agent/extensions/
```

Then `/hub` syncs and reloads (skills go live without restarting the
session), `/hub push [names]` publishes local changes, and pi shows a
drift notice on session start when a project manifest exists.

## How visibility works

A token sees **only** what you assign:

- a **category** (all its skills), a **collection** (a named bundle), or a
  **single skill**
- each assignment carries a version policy: `latest`, `major:N`, or `exact:X.Y.Z`
- when several apply, the most specific wins: **skill > collection > category**

The token detail page shows a live *"what this token sees"* preview, so you
never have to guess what an agent will get.

Tokens with `skills:write` can propose skills over MCP. Proposals are stored
**pending** and stay invisible until an admin approves them.

## Importing skills

Sources accept what `npx skills` accepts: `owner/repo`, GitHub/GitLab URLs
(including `/tree/<ref>/<subpath>`), direct `.tgz` URLs, and local paths.

Every import is scanned before it lands:

- malformed frontmatter is rejected outright by the linter (score + diagnostics)
- prompt-injection and credential patterns force the skill to `draft` with flags
  visible on its record
- re-importing unchanged content is a no-op (no version churn)

Use **Preview only** to inspect a source without storing anything.

## MCP tools

| Tool | Tier | Purpose |
|---|---|---|
| `skills_list` | 1 | name, version, description of assigned skills |
| `skills_search` | 1 | keyword match over your visible set |
| `skills_get` | 2 | full `SKILL.md` + bundled-file manifest |
| `skills_get_file` | 3 | one `references/`, `assets/` or `scripts/` file (text; never executed) |
| `skills_create` | — | propose a skill/version (requires `skills:write`; lands pending) |

## AI desk

Optional. Runs advisory jobs against any OpenAI-compatible endpoint (Ollama
works): sort uncategorised skills into categories, review duplicate pairs,
rewrite weak descriptions. Results are proposals in the UI with explicit Apply
buttons — the model never mutates the registry directly.

**AI assistant chat** lives on the same page: ask about the catalog in natural
language, and change requests come back as proposals you apply with one click
(same trust boundary). Conversations are saved server-side as sessions — start
a new one or continue any previous from the session picker. Thinking level
(low / medium / high, sent as `reasoning_effort`) is configured under Settings
and applies to both chat and batch jobs.

## Configuration

| Env | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | listen port |
| `DB_PATH` | `./data/portal.db` | SQLite file (the whole registry) |
| `PUBLIC_BASE_URL` | inferred | canonical external URL (required behind TLS proxy for OIDC callbacks) |
| `TRUST_PROXY` | `false` | honor `x-forwarded-proto` / `x-forwarded-host` from reverse proxy |
| `TZ` | browser local | display time zone for logs and UI (IANA name, e.g. `Europe/Berlin`, `Asia/Tokyo`, or `UTC`); also editable under Settings |
| `ADMIN_TOKEN` | generated | break-glass / CI admin token; otherwise printed once at first boot |
| `LOCAL_AUTH_ENABLED` | `true` | enable email/password login and first-boot setup |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | — | optional non-interactive bootstrap for the first local admin user |
| `OIDC_ENABLED` | `false` | enable SSO login via OIDC (Pocket ID, Authentik, Authelia, etc.) |
| `OIDC_DISPLAY_NAME` | `Pocket ID` | button label shown on the login screen |
| `OIDC_ISSUER` | — | OIDC issuer URL (e.g. `https://id.example.com`) |
| `OIDC_CLIENT_ID` | — | OIDC client ID |
| `OIDC_CLIENT_SECRET` | — | optional (leave blank for Pocket ID Public Client + PKCE) |
| `OIDC_SCOPES` | `openid profile email groups` | requested scopes (`groups` is required for Pocket ID group claims) |
| `OIDC_ADMIN_GROUPS` | — | comma-separated IdP groups mapped to `admin` |
| `OIDC_EDITOR_GROUPS` | — | comma-separated IdP groups mapped to `editor` |
| `OIDC_DEFAULT_ROLE` | `viewer` | fallback role for SSO users (`viewer` \| `editor` \| `admin`) |
| `OIDC_AUTO_PROVISION` | `true` | create user records automatically on first SSO login |
| `ALLOW_LOCAL_INGEST` | `false` | allow admin imports from server-local filesystem paths |
| `PUBLIC_SKILL_ACCESS` | `false` | allow unauthenticated reads of published skills |
| `AI_BASE_URL` | — | OpenAI-compatible endpoint (e.g. `http://localhost:11434/v1` for Ollama) |
| `AI_API_KEY` | — | optional |
| `AI_MODEL` | — | model name for the configured endpoint |
| `AI_THINKING_LEVEL` | `medium` | `low` \| `medium` \| `high` — sent to the endpoint as `reasoning_effort` unless medium |
| `GITHUB_TOKEN` | — | raises GitHub API limits and enables private repos |

The Display / Time zone, AI, and SSO/OIDC settings can also be edited (and AI/OIDC
live-tested) in the UI under **Settings** — values saved there override the env vars
without a restart. The break-glass admin token can be rotated from the same page
unless it was fixed via `ADMIN_TOKEN`.

## Multi-user & Pocket ID SSO

Skills Hub supports **local email/password accounts** alongside **OIDC SSO**
(designed for [Pocket ID](https://pocket-id.org/) and compatible with any OIDC
provider), plus the break-glass `ADMIN_TOKEN` for automation/CI.

- **Roles:**
  - `admin` — full access (users, settings, audit, approvals, sources, all tokens)
  - `editor` — publish/edit skills and versions directly, import URLs, private AI chat, own tokens
  - `viewer` — browse published skills and manage own read-only client tokens
- **Pocket ID setup:**
  1. In Pocket ID → **Administration → OIDC Clients → Add OIDC Client**.
  2. Set **Callback URL** to `https://your-hub.example.com/auth/oidc/callback`.
  3. Enable **PKCE** (Public Client is supported — no secret required).
  4. Ensure user groups exist in Pocket ID and configure `OIDC_ADMIN_GROUPS` / `OIDC_EDITOR_GROUPS` (the hub requests the `groups` scope automatically and syncs roles on each login).
  5. Optional: under **Users → SSO group default assignments**, map groups to default categories/collections so new personal tokens inherit them automatically.
- **CLI SSO login:** run `skills-hub login --hub https://your-hub.example.com` to sign in via browser and store a personal `ct_…` token in `~/.agents/auth.json` (`0600`). Use `skills-hub whoami` / `skills-hub logout` to inspect or clear it.

## Security notes

- Everything requires a bearer token by default; the only public endpoint is
  `/healthz`.
- Client tokens are shown **once** at creation and stored hashed; revoke or
  purge them anytime.
- Skill bundle files are served as text only — scripts are never executed
  server-side.
- The server speaks plain HTTP. Put a TLS reverse proxy (Caddy/nginx) in front
  before exposing it beyond a trusted network, or bearer tokens travel in
  clear text.

## Develop

```bash
npm run dev     # tsx, no build step
npm test        # 15 end-to-end tests against a live server
```

Design system: [`DESIGN.md`](DESIGN.md). Research notes and the reasoning
behind each trust boundary: [`docs/research.md`](docs/research.md).
