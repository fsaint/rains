# Reins Development Guide

## Project Overview

Reins is the trust layer for AI agents - an MCP-native proxy gateway providing granular permission control, guided provisioning, credential health monitoring, and programmable spend authorization.

## Project Structure

```
reins/
├── frontend/          # React/TypeScript dashboard
├── backend/           # Node.js/TypeScript MCP proxy & API
├── shared/            # Shared types, schemas, utilities
├── templates/         # Platform skill templates (templates/skills) and the skill version manifest
├── docs/
│   ├── architecture/  # System architecture, component designs
│   ├── adr/           # Architecture Decision Records
│   ├── branding/      # Brand guidelines, visual assets
│   └── api/           # OpenAPI specs
└── scripts/           # Build, test, deployment scripts
```

## ⛔ Production Deployment — Explicit Confirmation Required

**NEVER deploy to production without explicit confirmation from the user.**

Production means any of the following:

- `fly deploy` targeting **agenthelm-core**
- `fly secrets set` on `agenthelm-core`

**Before running any of the above**, stop and ask:

> "This will deploy to production (`<app name>`). Confirm?"

Wait for an explicit "yes", "go ahead", or equivalent. A general "build the images" or "run the script" is **not** confirmation to deploy to production — treat it as confirmation only for local build steps.

If you are unsure whether a command touches production, assume it does and ask.

---

## ⛔ Production Testing — Explicit Confirmation Required

**NEVER run live tests against production without explicit confirmation from the user.**

The following are forbidden without an explicit "yes, run against prod":

- Calling `setWebhook` on the prod bot token (`REINS_TELEGRAM_BOT_TOKEN`) — this breaks the webhook for all active users
- Pointing Playwright or any E2E test at `app.helm.mom`

**Development testing rules (always enforced, no confirmation needed):**

- Telegram tests use the dev bot only: `@reins_dev_bot`
- Unit (Vitest) and E2E (Playwright) tests run against `localhost` only

**CI/CD (`.github/workflows/deploy.yml`):**

- Deploys `agenthelm-core` automatically on every push to `main`
- Uses `FLY_API_TOKEN` from GitHub Actions secrets (scoped to `core-191` org only — not `personal`)
- Never run `fly deploy` manually for this app — let CI handle it

See `TESTING.md` → **Environment Rules** for the full matrix.

---

## Development Workflow

### Planning First

All non-trivial tasks MUST use plan mode before implementation:

1. Enter plan mode to explore the codebase and design approach
2. Write implementation plan with clear steps
3. Get user approval before writing code
4. Execute plan, updating tasks as you go

### Task Management

Use the task system for all work:

- Create tasks before starting work
- Mark tasks `in_progress` when starting
- Mark tasks `completed` only when fully done (tests pass, no errors)
- Never mark incomplete work as done

## Agent Teams

This project uses Claude Code's experimental agent teams feature for parallel development with specialized agents.

### Enabling Agent Teams

Agent teams are enabled via `.claude/settings.local.json`:

```json
{
  "env": {
    "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1"
  },
  "teammateMode": "in-process"
}
```

### Spawning the Team

To start work with the full team:

```
Create an agent team with these specialized teammates:

1. **Frontend Agent** - Focus on frontend/ directory. React components, dashboard UI,
   state management. Run `npm test --workspace=frontend` before completing tasks.

2. **Backend Agent** - Focus on backend/ directory. MCP proxy, policy engine, API
   endpoints. Run `npm test --workspace=backend` before completing tasks.

3. **Architecture Agent** - Focus on docs/ and cross-cutting concerns. API contracts,
   ADRs, database schemas, system design decisions.

4. **Security Agent** - Review all changes for security issues. Credential encryption,
   OAuth flows, input validation, OWASP compliance.

5. **Branding Agent** - Focus on docs/branding/ directory. Brand identity, visual design,
   messaging, marketing materials. Use the /branding skill for brand-related tasks.

Use the shared task list to coordinate. Each agent should claim tasks in their domain.
```

### Team Coordination Rules

1. **Task ownership** - Each agent claims tasks in their scope before starting
2. **No file conflicts** - Agents work on separate directories to avoid edit collisions
3. **Blocking tasks** - Use task dependencies when one agent's work blocks another
4. **Testing gates** - Run tests before marking any task complete
5. **Security review** - Security agent reviews PRs touching credentials, auth, or encryption

### When to Use Teams vs Single Agent

**Use agent teams for:**
- Parallel feature development across frontend/backend
- Code reviews (multiple perspectives)
- Large refactoring efforts
- Initial project scaffolding

**Use single agent for:**
- Bug fixes in a single file
- Small, focused changes
- Sequential tasks with tight dependencies

## Specialized Agents

### Frontend Agent

**Scope:** `frontend/` directory

**Responsibilities:**
- React components and hooks
- State management (Zustand/Redux)
- UI/UX implementation
- Dashboard views: agent registry, connection status, activity feed, approval queue, spend overview
- Responsive design and accessibility

**Stack:**
- React 18+ with TypeScript
- Vite for bundling
- TailwindCSS for styling
- React Query for server state
- Vitest + React Testing Library for tests

**Testing requirements:**
- Component tests for all UI components
- Hook tests for custom hooks
- Integration tests for page flows
- Minimum 80% coverage

### Backend Agent

**Scope:** `backend/` directory

**Responsibilities:**
- MCP proxy server implementation
- Policy engine (YAML parsing, tool filtering)
- Credential storage and token refresh
- REST API for dashboard
- WebSocket for real-time updates
- Audit logging
- Native MCP servers (use `/new-mcp-server` skill to scaffold new servers)

**Stack:**
- Node.js 20+ with TypeScript
- Express or Fastify for HTTP
- MCP SDK for protocol handling
- YAML for policy files
- SQLite/PostgreSQL for persistence
- Vitest for tests

**Testing requirements:**
- Unit tests for policy engine
- Unit tests for tool filtering logic
- Integration tests for MCP proxy flow
- API endpoint tests
- Minimum 85% coverage

### Architecture Agent

**Scope:** Project-wide, `docs/architecture/`, `docs/adr/`

**Responsibilities:**
- System design decisions
- API contract definitions
- Database schema design
- Architecture Decision Records (ADRs)
- Cross-cutting concerns (logging, error handling, configuration)
- Performance optimization
- Integration patterns
- Vendor-agnostic technology selection

**Key Documents:**
- `docs/architecture/ARCHITECTURE.md` - System architecture overview
- `docs/adr/ADR-*.md` - Architecture decisions

**Artifacts:**
- OpenAPI specs in `docs/api/`
- ADRs in `docs/adr/`
- Sequence diagrams for key flows
- Data models and schemas

### Security Agent

**Scope:** Project-wide

**Responsibilities:**
- Credential encryption and storage
- OAuth flow security
- Input validation and sanitization
- OWASP compliance review
- Dependency vulnerability scanning
- Security-sensitive code review
- Rate limiting and abuse prevention

**Requirements:**
- All credentials encrypted at rest (AES-256-GCM)
- No secrets in logs or error messages
- CSP headers on frontend
- HTTPS only in production
- Regular dependency audits

### Branding Agent

**Scope:** `docs/branding/` directory, marketing materials

**Responsibilities:**
- Brand identity and visual design system
- Logo, color palette, and typography guidelines
- Voice and tone documentation
- Marketing copy and messaging
- README and documentation styling
- Social media and promotional assets
- Presentation templates

**Artifacts:**
- Brand guidelines in `docs/branding/BRAND_GUIDELINES.md`
- Logo files and visual assets in `docs/branding/assets/`
- Marketing copy templates
- README badges and social images

**Skills:**
- Use `/branding` skill for brand identity work
- Coordinate with Frontend Agent on UI implementation of brand
- Review all user-facing copy for brand consistency

**Deliverables:**
- [ ] Primary logo and variations
- [ ] Color palette with accessibility compliance
- [ ] Typography system
- [ ] Iconography guidelines
- [ ] Voice and tone guide
- [ ] Marketing website copy
- [ ] Social media assets

## Testing Standards

### Running Tests

```bash
# Run all tests
npm test

# Run with coverage
npm run test:coverage

# Run specific agent's tests
npm test --workspace=frontend
npm test --workspace=backend

# Watch mode during development
npm run test:watch
```

### Coverage Requirements

| Component | Minimum Coverage |
|-----------|------------------|
| Backend - Policy Engine | 90% |
| Backend - MCP Proxy | 85% |
| Backend - API | 80% |
| Frontend - Components | 80% |
| Frontend - Hooks | 85% |
| Shared - Utilities | 90% |

### Test Categories

1. **Unit Tests** - Run on every change
   - Fast, isolated, no external dependencies
   - Mock all I/O operations

2. **Integration Tests** - Run before commits
   - Test component interactions
   - Use test databases/fixtures

3. **E2E Tests** - Run in CI
   - Full flow testing
   - Real MCP server connections (sandbox)

### When to Run Tests

- **Before starting work:** Run relevant test suite to ensure clean baseline
- **After each significant change:** Run affected unit tests
- **Before marking task complete:** Run full test suite with coverage
- **Before committing:** All tests must pass

## Code Quality

### Before Committing

1. All tests pass
2. Coverage thresholds met
3. No TypeScript errors
4. Linting passes
5. Security agent review for sensitive changes

### Commit Messages

Follow conventional commits:
```
feat(backend): add policy engine with tool filtering
fix(frontend): resolve approval queue refresh issue
docs(arch): add ADR for credential storage approach
test(backend): add integration tests for MCP proxy
```

## Key Flows to Understand

### MCP Proxy Request Flow

```
1. Agent connects to Reins (MCP client)
2. Reins loads policy YAML for agent
3. Reins fetches tool schema from downstream MCP
4. Policy engine filters tools based on allow/block lists
5. Filtered schema returned to agent
6. Agent calls tool → Reins validates against policy
7. If approval required → queue for human review
8. If allowed → forward to downstream MCP
9. Log everything to audit trail
```

### Policy Evaluation

```yaml
# Policy structure
service: gmail
tools:
  allow: [list_messages, read_message, create_draft]
  block: [send_message, delete_message]
constraints:
  search_messages:
    max_results: 50
approval_required:
  - create_draft
```

---

## ⛔ Privileged Services — Invariants That Are Easy to Break

Two of the eighteen native services differ in kind from the rest. Gmail lets an agent read
mail; these change what agents *are allowed to do*. The rules below are enforced in code, and
each exists because without it the capability is unsafe to delegate at all.

| Service | What it can do |
|---|---|
| `skill-authoring` | Write the instructions other agents follow, and assign them — and, for an admin owner, the Helm platform skills every account loads |
| `helm-admin` | Create and destroy agents; grant, revoke, and tune what each can reach |

**1. `helm-admin` may not coexist with anything except `memory`.** Enforced in both directions
by `assertServiceCombinationAllowed` (`backend/src/services/permissions.ts`), called from
`createServiceInstance` *and* `setServiceAccess`. An agent holding it plus Gmail is not an
agent with two services — it is an agent with every service, two steps away. Memory is the one
exception because a scope belongs to a single agent and holds no outside credential.

**2. Enabling `helm-admin` requires every agent on the account to be closed to unauthenticated
MCP.** An agent id *is* a credential while `allow_unauthenticated` is true — and
`allow_unauthenticated` lives on `agents` and defaults to false. Without this the
first rule is decorative: an admin agent grants a peer access, then drives the peer by id.
Re-opening an endpoint is latched shut while an admin agent exists, or the precondition is a
one-time formality.

**3. Neither service may be granted by an agent.** `helm-admin` cannot grant or revoke itself
(that would mint peers, and revoking is how the latch comes off), and neither belongs in
`enableDefaultServices()` — which turns memory and skills on for every new agent — or every new
agent becomes privileged.

**4. Every write on both requires approval.** Do not set `defaultWritePermission: 'allow'` on
either definition; it defaults to `require_approval` and must stay there. Approvals for
`helm-admin` resolve the target id to the agent's *name*
(`backend/src/notifications/approval-format.ts`), because approving the destruction of an agent
you cannot identify is not consent.

**5. `skill-authoring` does not confer platform authorship.** Writing a system skill
(`user_id IS NULL`) needs two independent things that enabling the service does not give:
an explicit `scope: "system"` argument, and the calling agent's *owner* holding
`users.role = 'admin'` and an active account. The role is checked by `isAdminUser` in
`backend/src/api/routes.ts`, deliberately **not** `requireAdmin()` — that one reads a session
a gateway token does not have, and it also accepts `REINS_ADMIN_API_KEY`, a human operator
credential an agent must never be able to launder into platform-wide authorship. Keep the
scope an explicit argument rather than inferring it from the target row: an inferred
escalation reaches the owner's phone looking like an ordinary skill edit.

Related: `skills.source` (`'template' | 'admin'`) is what stops `seedSystemSkills()` reverting
an admin's edit on the next deploy. Only a *content* change flips it, so toggling `enabled`
does not silently detach a stock skill from upstream fixes. Never add the column as
`NOT NULL DEFAULT 'admin'` in one statement — that stamps every template row admin-edited and
freezes the whole fleet against template updates, silently.

One structural caveat: approval is decided from the permission level *before* the handler runs,
so a call the route will refuse still raises an approval and fails after it is granted. Safe,
but do not claim a route-level check happens "before the approval is raised". This applies to
`scope: "system"` from a non-admin owner as much as to a blocked `helm-admin` call — the owner
is prompted, approves, and the route then returns `ADMIN_REQUIRED`.

Approvals for `skill_authoring_*` render through `formatSkillApprovalMessage`
(`backend/src/notifications/approval-format.ts`), which leads with a **PLATFORM-WIDE** banner on
a system-scoped write. Do not let these fall back to the generic formatter: it truncates the
argument JSON at 200 characters, and a real skill body pushes `scope` off the end — the owner
would approve a platform-wide change without seeing that it was one.

**6. Three thread tools are locked to approval: `thread_propose`, `thread_close`,
`thread_add_watcher`.** They create or end the user's focus objects and start background scans
of their mail, so no per-agent setting may run them unattended. `ALWAYS_APPROVE_TOOLS` in
`backend/src/mcp/agent-endpoint.ts`, built from each definition's `permissions.alwaysApprove`,
raises an `allow` override to approval after permission resolution in `resolveToolPolicy`;
`block` stays `block`. Once approved they run in-process through `runApprovedThreadTool`
(`backend/src/services/thread-approved.ts`), which re-reads the agent's owner, scopes and watcher
access at execution, because the approval can land long after the call. The threads MCP
handlers for these tools only refuse, and no route accepts agent auth for mint, close, or watcher
creation: `POST /api/threads`, `/:id/close` and `/:id/watchers` take a dashboard session only. Do
not add an agent-auth path to any of them, or route the executor back through REST with the
agent's gateway token — either is a mint without consent. Unlike the caveat above, the watcher
source check runs *before* the approval is raised (`refuseUngrantedWatchers`) as well as in the
executor.

## Phase 1 Priorities

1. **P0 - MCP proxy core** - Transparent proxy with tool filtering
2. **P0 - Policy engine** - YAML parsing, allow/block evaluation
3. **P0 - Gmail template** - Draft-only policy with OAuth guide
4. **P0 - Credential storage** - Encrypted token vault
5. **P1 - Basic dashboard** - Connection status, activity log

## Commands Reference

```bash
# Development (no Docker required)
npm run dev              # Start all services in dev mode
npm run dev:backend      # Backend only
npm run dev:frontend     # Frontend only

# Testing
npm test                 # Run all tests
npm run test:coverage    # With coverage report
npm run test:watch       # Watch mode

# Building
npm run build            # Production build
npm run typecheck        # TypeScript validation

# Linting
npm run lint             # Run ESLint
npm run lint:fix         # Auto-fix issues

# Security
npm audit                # Check dependencies
npm run security:scan    # Run security checks
```

## Environment Variables

```bash
# Backend
REINS_PORT=3000
REINS_ENCRYPTION_KEY=<32-byte-hex>
REINS_DB_PATH=./data/reins.db
REINS_LOG_LEVEL=info

# Frontend
VITE_API_URL=http://localhost:3000
```

## Project Skills

| Skill | Trigger | Description |
|-------|---------|-------------|
| `/new-mcp-server` | "add a server", "create an MCP server", "scaffold a server" | Scaffold a new native MCP server in the servers package |

## Telegram Accounts

Two Telegram entities are wired: the approvals bot and the admin's account.

### Approvals Bot — `@AgentHelmApprovalsBot` (prod) / `@reins_dev_bot` (dev)

- All agent tool approval requests arrive here as Telegram messages with **Approve / Deny** inline buttons
- Token secret: `REINS_TELEGRAM_BOT_TOKEN` on `agenthelm-core`
- Webhook: `https://app.helm.mom/api/webhooks/telegram`
- The user must `/start` this bot at least once so Telegram allows the bot to message them

### Admin Telegram Account

- This account receives approval notifications from `@AgentHelmApprovalsBot` for their own deployed agent (if they have one)

---

## Deployment Configuration

### How Configuration Enters the System

Parameters flow through **two layers**, with environment variables always winning:

```
NODE_ENV=production → loads config/production.yaml
                        ↓
              env var (Fly secret) overrides YAML value
```

The backend reads `config/${NODE_ENV}.yaml` at startup via `backend/src/config/index.ts`, then overlays any matching env var.

### Config Files (non-secrets)

| File | Used when | Purpose |
|------|-----------|---------|
| `config/development.yaml` | `NODE_ENV=development` (local dev) | Local URLs, dev bot names |
| `config/production.yaml` | `NODE_ENV=production` (Fly deploy) | Production URLs, prod bot names |

**Key differences between environments:**

| Setting | Development | Production |
|---------|------------|------------|
| `urls.dashboard_url` | `https://reins-dev.btv.pw` | `https://app.helm.mom` |
| `oauth.google_redirect_uri` | `http://localhost:5001/...` | `https://app.helm.mom/...` |

### Fly Apps

| App | Config | Org | Purpose |
|-----|--------|-----|---------|
| `agenthelm-core` | `fly.toml` (root) | `core-191` | Backend + frontend SPA |

### `fly.toml` — agenthelm-core (root)

```toml
[http_service]
  auto_stop_machines = false    # keep running 24/7 (approval executors are in-memory)
  min_machines_running = 1      # always 1 machine
  max_machines_running = 1      # CRITICAL: never scale beyond 1
                                # pendingExecutors map is in-memory per-instance;
                                # multiple machines breaks approval routing
```

`max_machines_running = 1` is load-bearing — removing it allows Fly to auto-scale and will break the approval/email flow.

### Fly Secrets — agenthelm-core

| Secret | Purpose |
|--------|---------|
| `DATABASE_URL` | PostgreSQL connection (auto-set by `fly postgres attach`) |
| `REINS_ENCRYPTION_KEY` | AES-256-GCM key for credential vault |
| `REINS_SESSION_SECRET` | HTTP session signing |
| `REINS_ADMIN_EMAIL` / `REINS_ADMIN_PASSWORD` | Dashboard admin login |
| `REINS_DASHBOARD_URL` / `REINS_PUBLIC_URL` | Public URL (overrides YAML) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Gmail/Calendar OAuth app |
| `GOOGLE_REDIRECT_URI` | `https://app.helm.mom/api/oauth/google/callback` |
| `GOOGLE_LOGIN_REDIRECT_URI` | `https://app.helm.mom/api/auth/google/callback` |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | Outlook OAuth app |
| `MICROSOFT_REDIRECT_URI` | `https://app.helm.mom/api/oauth/microsoft/callback` |
| `REINS_TELEGRAM_BOT_TOKEN` | `@AgentHelmApprovalsBot` token (approval notifications) |
| `ANTHROPIC_API_KEY` | Claude API for any backend LLM calls |
| `STRIPE_SECRET_KEY` | Stripe API secret key (`sk_test_...` in dev, `sk_live_...` in prod) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret from the Stripe dashboard (`whsec_...`) |
| `STRIPE_BYOK_PRICE_ID` | Stripe Price ID for the $19/mo BYOK plan (`price_...`) |
| `STRIPE_MANAGED_PRICE_ID` | Stripe Price ID for the $119/mo Managed MiniMax plan (`price_...`) |

### Deploying

```bash
# Backend + frontend
fly deploy --app agenthelm-core --dockerfile Dockerfile

# Update a single secret without redeploying
fly secrets set --app agenthelm-core KEY=value
```

### Adding a New Config Parameter

1. **Non-secret value** (URL, feature flag, limit): add to both `config/development.yaml` and `config/production.yaml`, then read it in `backend/src/config/index.ts` as `process.env.MY_VAR ?? yaml.section?.key`.
2. **Secret value** (token, key, password): add only as a Fly secret via `fly secrets set`, never commit to YAML. Read it in config as `process.env.MY_SECRET` (no YAML fallback).

## Getting Help

- Architecture questions → Architecture agent
- Security concerns → Security agent
- Frontend implementation → Frontend agent
- Backend/proxy logic → Backend agent
- Brand, marketing, visuals → Branding agent
- All significant changes → Plan mode first

---

## Documentation Index

**Rule:** Any new `.md` documentation file added to the project MUST be linked in this index with a one-line description.

### Root

| File | Description |
|------|-------------|
| [`README.md`](README.md) | Project overview and quick-start |
| [`CONTEXT.md`](CONTEXT.md) | Business and product domain context — the *what* and *why* of AgentHelm/Reins |
| [`LANGUAGE.md`](LANGUAGE.md) | Canonical terminology; use these exact terms in code, docs, and prompts |
| [`CLAUDE.md`](CLAUDE.md) | This file — development guide, agent roles, deployment config, doc index |

### Architecture

| File | Description |
|------|-------------|
| [`docs/architecture/ARCHITECTURE.md`](docs/architecture/ARCHITECTURE.md) | System architecture overview: MCP proxy gateway, components, vendor-agnostic design |
| [`docs/architecture/MCP_TOOL_INJECTION.md`](docs/architecture/MCP_TOOL_INJECTION.md) | How remote MCP tools are connected and injected into an agent from client connect to model call |

### Architecture Decision Records

| File | Description |
|------|-------------|
| [`docs/adr/ADR-001-vendor-agnostic-tech-stack.md`](docs/adr/ADR-001-vendor-agnostic-tech-stack.md) | Decision: vendor-agnostic technology stack selection |

### Product & Operations

| File | Description |
|------|-------------|
| [`docs/MULTI_AGENT_SETUP.md`](docs/MULTI_AGENT_SETUP.md) | User guide: one agent per context (home/work/project) connected to Claude, Claude Code, or Cowork — scope grants, out-of-agent credentials, approval posture, per-client MCP config |
| [`docs/BETA_RELEASE_PLAN.md`](docs/BETA_RELEASE_PLAN.md) | Beta launch plan targeting May 5 2026 — cohort size, cost gates, milestones |
| [`docs/ops/LOCAL_DEV_SETUP.md`](docs/ops/LOCAL_DEV_SETUP.md) | Local development setup: .env variables, Google OAuth redirect URIs, dev bots |
| [`docs/ops/PROD_SETUP.md`](docs/ops/PROD_SETUP.md) | Production setup checklist: Google OAuth, Fly secrets, DNS, deployment steps |
| [`docs/ops/GOOGLE_OAUTH_VERIFICATION.md`](docs/ops/GOOGLE_OAUTH_VERIFICATION.md) | Getting the Google app verified: scope tiers, per-scope justifications to paste into the console, demo video script, CASA, and the fallback if Google refuses full Drive |
| [`docs/ops/COMMON_ERRORS.md`](docs/ops/COMMON_ERRORS.md) | Known traps and their fixes. The hosted-runtime sections (bot not responding, MiniMax startup, webhook relay) are history — that runtime was removed in September 2026. The platform-codebase sections (env-file handling, migration ordering, two-table service enablement, adding a native MCP server, skill token rendering) still apply. Read before debugging anything odd |
| [`docs/ops/ADDING_SKILLS_VIA_MCP.md`](docs/ops/ADDING_SKILLS_VIA_MCP.md) | Authoring, reading, updating, deleting, and assigning skills through the skill-authoring MCP, including admin-only Helm platform skills |
| [`docs/ops/DNS.md`](docs/ops/DNS.md) | DNS configuration: Vercel records, Fly app hostnames, common mistakes, fix runbook |
| [`TESTING.md`](TESTING.md) | All test tiers: unit (Vitest), E2E (Playwright) |
| [`docs/TESTING_GUIDE.md`](docs/TESTING_GUIDE.md) | Guide for validating the first operational version of Reins end-to-end |
| [`docs/MEMORY.md`](docs/MEMORY.md) | Memory system: scopes and per-agent scope grants, architecture, DB schema, MCP tools, REST API, auth, dream process, local dev setup |

### API Reference

| File | Description |
|------|-------------|
| [`docs/api/HERMENEUTIX_MCP_SERVER.md`](docs/api/HERMENEUTIX_MCP_SERVER.md) | MCP server spec for Hermeneutix meeting transcription platform |
| [`docs/api/MOBILE_AUTHORIZATION_API.md`](docs/api/MOBILE_AUTHORIZATION_API.md) | API endpoints for mobile apps to authorize agent requests |
| [`servers/ADDING_TOOLS.md`](servers/ADDING_TOOLS.md) | Six-step checklist for adding tools to any MCP server — covers handler, definition, permissions, policy template, and OAuth scopes |

### Specs

| File | Description |
|------|-------------|
| [`docs/specs/agent-self-registration.md`](docs/specs/agent-self-registration.md) | Flow for agents to self-register and users to claim them |
| [`docs/superpowers/specs/2026-09-16-mcp-only-enrollment-trials-design.md`](docs/superpowers/specs/2026-09-16-mcp-only-enrollment-trials-design.md) | Design: remove the deployed-agent runtime; add admin enrollment, Google self-enrollment, and trials |
| [`docs/superpowers/specs/2026-10-17-threads-design.md`](docs/superpowers/specs/2026-10-17-threads-design.md) | Design: threads — approval-minted, time-bound focus topics built on memory, with timeline, reminders, watchers, and a Threads nav page |
| [`docs/superpowers/specs/2026-12-14-drive-single-permission-design.md`](docs/superpowers/specs/2026-12-14-drive-single-permission-design.md) | Design: Drive's service level folds into the folder config — one read/write setting, write tools derived from it, and the one-time conversion of Read-level agents |
| [`docs/superpowers/specs/2026-12-17-approval-cancel-replace-design.md`](docs/superpowers/specs/2026-12-17-approval-cancel-replace-design.md) | Design: agents cancel or replace their own pending approvals (Claude chat message edits leave stale duplicate approvals) |
| [`docs/superpowers/plans/2026-10-19-threads.md`](docs/superpowers/plans/2026-10-19-threads.md) | Implementation plan for threads: schema, service, locked approval tools, scheduler, watchers, skill, Threads pages |
| [`docs/superpowers/plans/2026-09-16-phase1-remove-agent-runtime.md`](docs/superpowers/plans/2026-09-16-phase1-remove-agent-runtime.md) | Phase 1 implementation plan: remove the hosted agent runtime (Fly machines, OpenClaw/Hermes containers, Telegram onboarding bot) |

### Branding

| File | Description |
|------|-------------|
| [`docs/branding/BRAND_GUIDELINES.md`](docs/branding/BRAND_GUIDELINES.md) | Brand essence, visual identity, color palette, typography, voice |
