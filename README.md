# Growthfy

Growthfy is an operating system for marketing and growth agencies. It brings clients, retainers and projects, tasks, hours, invoicing, expenses, and profitability together in one place.
It is a multi-agency SaaS: each agency is a tenant, isolated by RLS in Supabase. It uses Basecoat 1.1.0 and Alpine 3.17.5 via CDN, with no build step or dependencies, and includes a demo mode (`?demo`) that works without a backend.

- Research and scope: [docs/RESEARCH.md](docs/RESEARCH.md)
- Data model, RPCs, metrics, and alerts (the contract): [docs/DATA-MODEL.md](docs/DATA-MODEL.md)
- How to write a module: [docs/MODULES.md](docs/MODULES.md)
- Database (migrations, permissions, SQL tests): [supabase/README.md](supabase/README.md)
- AI Assistant (MCP server for Grok, Claude, or ChatGPT): [docs/ASSISTANT.md](docs/ASSISTANT.md) and [supabase/functions/mcp/README.md](supabase/functions/mcp/README.md)
- Product backoffice (agencies, users, visits, reports; Growthfy team only): [docs/BACKOFFICE.md](docs/BACKOFFICE.md)
- Google and Meta data connectors: [docs/CONNECTORS.md](docs/CONNECTORS.md)
- Email and WhatsApp notifications (deployment, secrets, cron, and Meta templates): [supabase/functions/README.md](supabase/functions/README.md)
- ARCA electronic invoicing (issue with CAE, credit notes, QR): [docs/ARCA.md](docs/ARCA.md)
- Style guide: [docs/STYLE-GUIDE.md](docs/STYLE-GUIDE.md)

## Screenshots

### Executive Dashboard & Retainer Pacing
MRR, revenue, margin, team utilization, overdue collections, and monthly retainer burn rate at a glance.

![Executive Dashboard](docs/screenshots/dashboard.png)

### External Connections (MCP Servers, Google Ads, GA4, Search Console & Meta Ads)
Connect remote MCP servers (Meta Ads official, Windsor.ai, Porter Metrics, Supermetrics, or custom) and read-only OAuth integrations for Google Ads, GA4, Search Console, and Meta Ads.

![External Connections](docs/screenshots/connections.png)

### Connect with AI (Personal MCP Server)
Generate scoped personal MCP tokens (inheriting each user's RBAC permissions) so Claude, Grok, or ChatGPT can query and draft agency data with full auditability.

![Connect with AI](docs/screenshots/mcp-assistant.png)

### Projects & Retainers
Track monthly retainers (included hours, rollover, CPI/USD adjustments) alongside agreed deliverables and pacing.

![Projects and Retainers](docs/screenshots/projects.png)

### Invoicing & ARCA
"To invoice" queue for unbilled retainer months and billable expenses, A/B/C/E invoices, overdue balances, and ARCA CAE/QR support.

![Invoicing](docs/screenshots/invoices.png)

### Public Client Portal
Shareable no-login portal (`portal.html`) for clients to approve content, review deliverables, check invoices, and monitor ad performance KPIs.

![Client Portal](docs/screenshots/portal.png)

## Modules

| Module | What it does |
|---|---|
| **Home** | MRR, revenue, margin, collections, utilization, and churn; monthly consumption for each retainer; "My Day" with tasks, hours, and alerts |
| **Clients** | Profile with tax details (optional CUIT, validated if provided, address and tax ID for foreign clients), contacts, account access log (no passwords), onboarding, history, projects, profitability, and invoicing. Owner or management can archive a client (hidden from lists, selectors, and boards; restored from "Archived") or permanently delete it if it has no invoices, hours, or expenses by typing its name |
| **Projects** | Monthly (retainers: fee, included hours, rollover, CPI/USD adjustment) and one-off (fixed price, hourly, or capped), with up to two owners. Consumption with monthly pacing, monthly history, and adjustment history. Agreed deliverables per project (monthly or total) with delivered count and pacing; with the Hours module disabled, projects are tracked solely by fee and deliverables |
| **Tasks** | Board, list, and Gantt views, with an "out of scope" flag to measure over-servicing; comments with @mentions and "How long did it take?" upon completion |
| **Hours** (optional) | Timer, quick entry ("1:30"), weekly timesheet, list with CSV export, and team utilization; submit and approve weeks, auto-lock, calendar events (iCal), and "Suggest my week" |
| **Invoicing** | "To invoice" panel (retainer months and billable expenses), A/B/C/E invoices with internal numbering, issuance via ARCA (CAE, QR, and credit note; Export of Services Invoice E with its own point of sale) or manually entered CAE, idempotent payments with exchange rate, print view |
| **Expenses** | Freelancers, tools, and ad spend, with a *pass-through* flag (excluded from cost and revenue) and re-billing |
| **Team** | People, invitations, hourly cost and billing rate, capacity, roles with permissions matrix, and per-person overrides |
| **Settings** | Agency details, currencies (base and reporting), exchange rates, alert thresholds, onboarding template, and active modules |
| **Deals** (Phase 2) | Sales pipeline with drag-and-drop stages, weighted value, loss reasons, activity log, and conversion to client on win. Archive and delete (owner or management; won deals are archived) |
| **Proposals** (Phase 2) | Monthly and one-off services, link sharing, client view, acceptance that automatically creates the client and its projects, print version. Delete: drafts via "Manage deals", sent only by owner or management, accepted cannot be deleted |
| **Content** (Phase 2) | Calendar, week, board, and list views per client; client review and approval workflow via link, comments |
| **Capacity** (Phase 2) | Planned hours per person and week against capacity, by project, planned vs. actual, over-allocation |
| **Reports** (Phase 2) | MRR movements, profitability and LTV per client, team realization, sales pipeline, and manually entered performance KPIs |
| **Client Portal** (Phase 2) | `portal.html`: public page via private link (no login required) to accept proposals, approve content, and view progress, invoices, and KPIs |
| **Connect with AI** | Each person creates a personal token (read-only, inheriting their permissions) so Grok, Claude, or ChatGPT can query their agency's data via MCP; view and revoke tokens and assistant activity |
| **Connections** | External agency services: today, any remote MCP server with a token (stored encrypted and never shown again), with connection testing, exposed tools, and external accounts assigned per client. Google Search Console connects via sign-in (read-only): each site is assigned to a client and its monthly clicks and impressions are synced to client KPIs, on demand and once daily, without overwriting manual entries. The AI assistant can use tools from enabled MCP servers. Google Analytics 4 connects the same way: each property is assigned to a client to sync sessions, key events, and revenue (Website channel). Google Ads too: each ad account (direct or under a manager account) is assigned to a client to sync spend, impressions, clicks, and conversions (Google Ads channel). Meta Ads connects via Facebook sign-in (read-only): spend, impressions, clicks, leads, and purchases per ad account (Meta Ads channel); access expires every ~60 days and refreshes automatically when Meta allows |
| **Import Data** | Historical clients, projects, hours, and invoices from CSV or pasted from Google Sheets / Excel, with presets for Harvest and ClickUp: column mapping, row-by-row review with localized errors, batched import, and "Undo this import" |
| Alerts (bell) | Grouped by client, with the red badge reserved for critical alerts. Retainer over hours, overdue invoice, unbilled month, expiring contract, fee adjustment, missing hours, delayed onboarding, stale deals, expiring proposals, content awaiting client or ready to publish, over-allocation |

## Structure

```
index.html            shell: login / agency signup, menu, ⌘K, bell
portal.html           public client portal (js/portal/, ui/portal.css)
admin.html            product backoffice, at /admin (js/admin/, ui/admin.css; app_developer accounts only)
js/core.js            config, Supabase client, formatting helpers (cents, hours), LABELS, module registry
js/shell.js           session, current_context, create_agency, navigation, theme, command palette
js/rbac.js            module:action permissions and default roles (matching the database)
js/alerts.js          bell store (rules in js/data/alerts.js)
js/data/agency.js     pure calculations: consumption, rollover, revenue, margin, MRR, utilization, invoices, CUIT
js/demo/              in-memory demo database (seed.js: "Impulso Digital" agency)
js/modules/*.js       one file per module (realApi + demoApi + component)
views/*.html          view for each module
ui/                   tokens.css, base, components, shell, patterns, states, responsive, modules/*.css, motion.css, icons.svg
lib/site.mjs          public config and security headers (CSP) for server.mjs and build.mjs
supabase/             migrations, rollbacks, SQL tests, Edge Function invite-member
tests/                pure tests (node --test), server smoke tests, and browser-check (headless Chrome)
```

## Run Locally

```sh
node server.mjs          # or: npm run dev → http://127.0.0.1:8410  (demo: http://127.0.0.1:8410/?demo)
```

Environment variables (in environment or `.env`; public keys only): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `APP_NAME`, `LOCALE`, `CURRENCY`, `REPORT_CURRENCY`, `TIMEZONE`, `PORT`, `HOST`.
Without Supabase configured, only demo mode runs.

## Tests

```sh
npm test                                   # pure calculation and module tests + server smoke tests
node supabase/tests/local/mcp-e2e.mjs      # end-to-end MCP server against local Postgres (tokens, permissions, isolation)
node supabase/tests/local/run.mjs          # SQL tests on embedded Postgres (first: cd supabase/tests/local && npm install)
node tests/browser-check.mjs '#/clientes'  # opens demo in headless Chrome and prints console errors (--shot for screenshot)
PAGE='/portal.html?demo' node tests/browser-check.mjs '#t=demo-portal-4-k7Qx2pLm9VnR4sTz'   # demo client portal
```

## Deploy (not yet published)

`node build.mjs` builds `dist/`, with `config.js` and `_headers`, for Vercel, Cloudflare Pages, or Netlify. `node build.mjs --demo` builds demo-only.
`vercel.json` already includes the build command and headers; regenerate it with `node build.mjs --write-vercel`. You must regenerate it whenever an inline script changes (the theme script in `index.html`): CSP authorizes it by hash and `tests/csp.test.mjs` fails if it doesn't match.
Vercel skips `pr-assets/*` branches (used only to store PR screenshots): `git.deploymentEnabled` in `vercel.json`.
Before production: apply migrations (see [supabase/README.md](supabase/README.md)), configure Auth (redirect URLs and SMTP), and deploy the `invite-member` Edge Function.
