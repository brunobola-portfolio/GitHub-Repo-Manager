# Documentation Map

Navigation hub for GitHub Repo Manager documentation. Start here; each section
below links to the canonical page for that topic.

## Start here

| I want to... | Read |
| ------------ | ---- |
| See the product in a minute | [Tour](tour.md) — the film, its storyboard, and the guide behind each scene |
| Go from sign-in to a migration dry run | [First five minutes](guides/first-five-minutes.md) |
| Understand the system at a glance | [Architecture overview](architecture/overview.md) |
| Run a production instance | [Operations runbook](operations.md) |
| Call the API | [API reference](api/API.md) (364 route handlers — recounted via `grep`, see API.md header) |
| Configure an AI provider | [AI Providers (BYOK)](ai-providers.md) |
| Run on Windows without Docker or Node.js | [Windows guide](windows.md) |
| Publish on a public domain behind IIS | [IIS deployment guide](guides/deploy-iis-windows.md) |
| Use the AI Deep Review experience | [AI Deep Review feature guide](features/ai-deep-review.md) |
| Register a GitHub App for bot identity (roadmap) | [GitHub App setup](setup/github-app.md) |
| Wire a GitHub webhook | [Webhook setup guide](guides/github-webhook-setup.md) |
| Set up Stripe billing | [Stripe setup guide](guides/stripe-setup.md) |
| Use the logo, colours or media kit | [Brand spec](BRAND.md) · [visual guide](../brand/index.html) — also served at `/brand` |
| Ship this to production as SaaS | [Launch alignment plan](plans/2026-08-14-saas-launch-alignment.html) — the cross-repo state, the licence decision, and the order |
| Brief the platform session | [Platform handoff](plans/2026-08-15-platform-handoff.md) — what the site must change now that the app is Apache-2.0 |
| Harden a deployment | [Security hardening (G1–G9)](security-hardening.md) |
| Know what a deployment stores and where it goes | [Privacy & data](privacy-and-data.md) — facts from the code, with the file each one is enforced in |
| Replay a failed email / webhook | [Admin DLQ guide](guides/admin-dlq.md) |
| Read release notes | [`CHANGELOG.md`](../CHANGELOG.md) |
| See every view before installing | [Screenshot gallery](screenshots.md) — real captures, both themes |
| Plan the brand, search and launch work | [Brand, docs and launch guide, second pass](reports/2026-09-06-brand-docs-launch-guide-v2.md) — the promo film, the brand and documentation plan around it, the four-week outreach roadmap; the [morning guide](reports/2026-09-06-brand-seo-social-guide.md) records what shipped that day |
| Check DORA, Sentry, the VPS and e-mail | [Review 2026-09-11](reports/2026-09-11-dora-sentry-site-vps-review.md) — what DORA measures here, Sentry for SaaS, the site's screens, the VPS audit, Resend in both products, and the artifact inventory |
| Post the launch | [Launch kit](reports/2026-09-11-launch-kit.md) — posts for weeks 1–4 in English and Portuguese, Show HN and Product Hunt copy, the asset map, UTM links, and the Resend and Sentry steps to do first |
| Understand the film, and what launch day would have hit | [Film v4 and launch blockers](reports/2026-09-12-film-v4-and-launch-blockers.md) — the score, narration and cut rebuilt with the measurements that justify each change, plus the product and site blockers found and fixed |
| See what's planned but not shipped | [`ROADMAP.md`](../ROADMAP.md) |

## Recent releases

The latest releases, in brief. Full detail and older releases: [`CHANGELOG.md`](../CHANGELOG.md).

- **v4.28.14 (2026-12-25) — Payments that arrive late, and dialogs that fit
  a phone.** See the changelog.
- **v4.28.13 (2026-12-24) — Accounts, sessions and API keys.** See the
  changelog.
- **v4.28.12 (2026-12-14) — Terms consent at checkout.** See the changelog.
- **v4.28.11 (2026-12-13) — Helmet 9 and dependency updates.** See the
  changelog.
- **v4.28.10 (2026-12-10) — Silent failures reach Sentry, Stripe crash
  window closed.** See the changelog.
- **v4.28.9 (2026-12-09) — Legal copy matches billing.** See the changelog.
- **v4.28.8 (2026-12-08) — Launch hardening: security, billing, ops and UI
  polish.** A rollback can undo a migration; Desktop updates always snapshot
  the database first; Docker backups work; A licence key is never lost to a
  busy mail provider; Billing follows Stripe's events in any order; No more
  dead ends after a refund or a deleted customer; Checkout is safe to
  double-click; The plan updates on its own after paying.
- **v4.28.7 (2026-12-05) — Security patches and dependency updates.**
  Dependency advisories closed; Dependencies updated.
- **v4.28.6 (2026-12-05) — Billing acts only on payments it sold.** Billing
  ignores payments it did not sell.
- **v4.28.5 (2026-11-17) — Promotion codes at checkout.** Promotion codes at
  checkout.
- **v4.28.4 (2026-11-17) — Complaints book on the start page, and safer
  backups.** The start page links the Livro de Reclamações too.
- **v4.28.3 (2026-11-17) — Sign out that really signs out, and the
  complaints book.** Livro de Reclamações; Signing out now really signs you
  out, and signing back in works first
  time; After signing out, GitHub
  asks which account to use; Sign-out clears its cookie over plain http too.
- **v4.28.2 (2026-10-29) — Signed-in users keep browsing; an honest
  rate-limit screen.** Signed-in users no longer hit "Rate limit exceeded"
  after a few clicks.
- **v4.28.1 (2026-10-26) — Kept access while a card is retried, seller by
  brand only, safer monitoring.** Error monitoring stays restrictive on the
  next Sentry SDK; A declined renewal no longer drops you to Free while the
  card is being
  retried; The Terms and Privacy pages identify the seller
  as "BolaLabs, Portugal,
  Europe"; Accessible names now contain the
  visible text.
- **v4.28.0 (2026-10-25) — Licences per machine, leak control, premium
  e-mail.** Licence check-in: renewals arrive by themselves, and
  installations are
  counted; Licences are counted by machine, and a shared
  key can be stopped without
  touching the customer; Every e-mail the app
  sends has one designed layout; A full refund now cancels the Stripe
  subscription.
- **v4.27.2 (2026-10-25) — simple-git 4.0.2: the last critical advisory
  closed.** See the changelog.
- **v4.27.1 (2026-10-25) — simple-git 4: the critical clone advisory
  closed.** See the changelog.
- **v4.27.0 (2026-10-25) — Licences that last the paid period, help that
  reaches a person.** Browsing the landing page no longer locks visitors
  out; Licence keys run to the end of the paid period, plus 7 days; A full
  refund or a lost chargeback revokes the keys it paid for; Help goes where
  it can be answered; Compare plans reads by what changes.
- **v4.26.2 (2026-09-24) — Deploys in seconds; lodash-es advisory closed.**
  Deploys no longer take the site down for ten minutes.
- **v4.26.1 (2026-09-24) — Current majors, ai scope on every generation
  route, resumable work items.** See the changelog.
- **v4.26.0 (2026-09-23) — Review panel closed: atomic AI quotas, lighter
  first load, honest docs.** Repositories that use Git LFS now migrate their
  LFS files; On-prem TFS works end to end; PR Chat answers about the PR
  again; Bring-your-own-key users are no longer capped by the operator's
  budget; AI quotas can no longer be overspent by parallel requests; Docker
  images publish again.
- **v4.25.14 (2026-09-22) — Pro purchase journey: sign-in intent, Stripe
  return, settings tab.** Buying Pro from the landing page now ends at the
  checkout; Coming back from Stripe means something.
- **v4.25.13 (2026-09-22) — Dependency groups and the adm-zip advisory.**
  See the changelog.
- **v4.25.12 (2026-09-22) — Mobile UX pass: PR, issue, review and Work Board
  surfaces usable on phones.** Phones.
- **v4.25.11 (2026-09-20) — VAT at checkout: Portugal and OSS registered,
  address and VAT id collected.** VAT at checkout.
- **v4.25.10 (2026-09-20) — the Customer portal is wired, and the live
  Stripe account is configured.** See the changelog.
- **v4.25.9 (2026-09-14) — Stripe payloads in both shapes, and legal pages
  that name themselves to crawlers.** Stripe webhooks read both payload
  shapes.
- **v4.25.8 (2026-09-14) — CI green again: drained responses and a gate that
  reads the right file.** CI is green again.
- **v4.25.7 (2026-09-12) — terms of service, honest transfers, and the
  findings that put money at risk.** Terms of service for the hosted
  instance; The TFVC import can no longer be used to exhaust the server's
  memory; A retention warning is only recorded once it is actually accepted;
  Erasure is blocked by a live subscription, not by a status string; The Pro
  button on the landing page does what its label says; One definition of
  "billing is configured", not two.
- **v4.25.6 (2026-09-12) — untrusted archives extracted safely, and public
  pages that name themselves.** The TFVC snapshot import no longer hands an
  untrusted archive to
  `adm-zip`.
- **v4.25.5 (2026-09-12) — the hosted instance's privacy policy, and headers
  that agree with each other.** A privacy policy for this hosted instance;
  `X-Frame-Options: DENY`; `Cache-Control: no-store` on every `/api/`
  response.
- **v4.25.4 (2026-09-12) — Euros, because euros are what the checkout
  charges.** See the changelog.
- **v4.25.3 (2026-09-12) — A public box is not a private one: the boot audit
  knows.** See the changelog.
- **v4.25.2 (2026-09-12) — Sign-in asks for less; nothing is sold that
  cannot be bought.** See the changelog.
- **v4.25.1 (2026-09-11) — Inbox contrast, IIS hardening, faster cold
  load.** See the changelog.
- **v4.25.0 (2026-09-11) — DORA measured and explained; Sentry ready for
  SaaS.** Handled server errors reach Sentry; Browser errors could never
  have arrived; The DORA tab measured PR cycle time and called it lead time;
  An unknown path answered 200; DORA is explained where it is used;
  Environment picker on the DORA tab; Sentry, SaaS-grade.
- **v4.24.9 (2026-09-06) — the tour, the first five minutes, and the film's
  arrival on the landing.** Tour; Landing hero arrives the way the film
  does; Screenshot policy.
- **v4.24.8 (2026-09-06) — the exploratory walk, tidied.** Demo-mode copy on
  a tab that is not simulated.
- **v4.24.7 (2026-09-06) — the exploratory walk.** `npm run smoke:prod`; The
  "Sign in" button on an expired-session state pointed at a route that
  does not exist; A README's own section links and the table of contents no
  longer rewrite the route; An app route nobody defined goes home;
  Repository names are validated before the request leaves the browser;
  Dismissing the Work Board AI summary sticks for the day; The repository
  header's stats row wraps on phones.
- **v4.24.6 (2026-09-06) — the hero shots ship.** The landing hero shots
  ship.
- **v4.24.5 (2026-09-06) — the landing shows the product.** The landing page
  shows the product.
- **v4.24.4 (2026-09-06) — search and social surfaces.** Search and social
  surfaces for the app shell.
- **v4.24.3 (2026-09-06) — sign-in behind ARR.** Sign-in behind a proxy that
  drops the Host header; No licence probe before sign-in.
- **v4.24.2 (2026-09-06) — the anonymous-visitor loop.** An anonymous
  visitor can no longer be sent into a reload loop.
- **v4.24.1 (2026-09-05) — the boot hotfix.** A server that does not answer
  at boot is "unreachable", not "uninitialised": the shell shows a retrying
  state instead of the first-run wizard, and only a real JSON answer decides
  between the app and the wizard.
- **v4.24.0 (2026-09-05) — the polish release.** The audit log is a full
  page with chain verification; saved views and URL sync reach the
  Repositories filter bar; an opt-in digest e-mail; `g`-chord and `j`/`k`
  navigation everywhere; one colour per meaning across the app; Mermaid
  diagrams in the brand palette; the monthly AI spend cap is atomic across
  parallel calls; `npm run release` cuts a release in one command; and a
  screenshot gallery (`docs/screenshots.md`).
- **v4.23.2 (2026-08-31) — the tooling survives PowerShell 5.1.** The
  Windows `.ps1` scripts shipped without a BOM, so real Windows PowerShell
  read them as ANSI and choked on the em dashes before running a single
  line — the exact way the first automatic deploy failed. All five carry
  the BOM now, and the deploy job runs under `pwsh` as well.
- **v4.23.1 (2026-08-31) — releases deploy themselves.** The release
  workflow gained an opt-in `deploy` job on a self-hosted runner on the
  production VPS, gated by the `AUTO_DEPLOY` repository variable: the same
  `deploy.ps1` an operator would run — backup, health check against the
  freshly installed version, automatic rollback — now runs itself the
  moment a tag is cut.
- **v4.23.0 (2026-08-28) — what a screen reader hears.** The panel's
  remaining accessibility findings, closed: toasts announce (persistent live
  regions instead of per-toast ones), the context menu returns focus and
  exposes its current item, modals with an inline `onClose` return focus to
  their trigger, the command palette no longer presents an empty listbox,
  and Settings tabs stop rendering a second banner. Plus an invalid easing
  on two dashboard panels, a dead skip link, and three docs that described
  gates or components that no longer exist.
- **v4.22.0 (2026-08-24) — the tenant keys.** The two findings the launch
  review left open, closed. Diffs bound for AI providers get value-shaped
  redaction: the line survives, only the credential-shaped value goes, so a
  PR touching auth code stays reviewable while a committed `ghp_…` does not
  leave the server. And each user gets a personal webhook URL with its own
  secret — the instance-wide `WEBHOOK_SECRET` was one key for every tenant;
  on `DEPLOYMENT_MODE=saas` the shared endpoint now answers 410.
- **v4.21.0 (2026-08-22) — the first ten minutes.** A nine-lens review panel
  walked both the product and the site as strangers. The Quick Start did not
  start the demo (`npm run demo` now does, on a clone with no `.env`); a
  copied `.env.example` booted in production with the template's own secrets
  and with backups off; team cards were unreachable by keyboard; status text
  was short of AA in light mode across 99 files; the mobile FAB looked
  clipped; and the demo's numbers moved between renders. All closed, each
  with the measurement that found it.
- **v4.20.0 (2026-08-17) — the four launch blockers.** Work Board aggregations
  crossed the tenant boundary: the webhook event tables carry no `user_id`, and
  the filter that was meant to scope them took a client-supplied list that
  defaulted to nothing, so any authenticated user read every tenant's private
  repo names, PR titles and reviewer logins. An API key could permanently
  rewrite the browser session to another identity. Encoded path traversal
  (`%252e%252e`) reached the Contents routes carrying the caller's OAuth token.
  An instance licence upgraded every tenant on a billed deployment. Each has a
  regression test named after the mechanism, not the symptom.
- [Overview](architecture/overview.md) — system shape, routes, hardening
  summary, component diagram.
- [Backend](architecture/backend.md) — Express routes, middleware stack,
  DB adapter seam.
- [Teams](architecture/teams.md) — teams feature data model.
- [Work Board tracking](architecture/work-board-tracking.md) — tracked-repo set,
  five-signal discovery, KPI snapshots, and the sweeper job.
- [AI client contracts (ADR)](architecture/ai-client-contracts.md) — why
  `aiApi` (placeholders) and `aiFetch` (typed throws) coexist, which to use,
  and the deferred unification plan.

## Feature guides

- [AI Deep Review](features/ai-deep-review.md) — walkthrough, line
  comments with `suggestion` blocks, Prompt Studio, PR slash commands,
  streaming PR Chat (all Free with monthly caps, unlimited on Pro),
  org-shared prompts, BYOK provider matrix, mock-mode behaviour,
  privacy & data handling.
- [Premium Dashboard — Live Inbox](features/dashboard-live-inbox.md) — sectioned inbox, archive/snooze, j/k row navigation, AI narrative, Phase 1 scope and stubs.
- [Community WOW — README Studio, AI Diagrams, Agent Rules, Security Posture](features/community-wow.md) — four AI-grounded repo tools with deterministic zero-AI-cost fallbacks, metered on Free.
- [AI Providers (BYOK)](ai-providers.md) — Anthropic, OpenAI, Gemini,
  OpenRouter, Ollama, LMStudio. Per-feature overrides + cost hints.
- [Windows](windows.md) — installer + portable ZIP, first-run bootstrap,
  data locations, one-click update (installer + portable) with automatic
  rollback on the portable build, repair/uninstall maintenance, and honest
  limits (unsigned binaries, winget pending).
- [Cross-Repo Work Board](work-board.md) — review load, stale PRs, DORA
  metrics, presets, snooze, cache.
- [GitHub Event Ingestion](event-ingestion.md) — webhook pipeline, event
  routing, DLQ fallback.
- [GitHub Webhook Setup](guides/github-webhook-setup.md) — step-by-step
  webhook configuration + troubleshooting.
- [Billing & Licensing](billing-and-licensing.md) — Stripe + Ed25519 JWT
  license keys, self-hosted Pro/Enterprise.
- [Stripe Setup](guides/stripe-setup.md) — Stripe product + webhook
  configuration.
- [Licence keys & the portal](guides/license-keys-and-portal.md) — how keys are
  signed and delivered, the three issuance paths (Stripe self-service, GitHub
  `repository_dispatch`, and why not to sign in the portal), and the claims a
  marketing site must not make.

## Setup guides

- [GitHub App identity](setup/github-app.md) **(roadmap)** — register a
  GitHub App so AI Deep Review publishes under `github-repo-manager[bot]`
  instead of the OAuth user. Documents the planned env vars
  (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`,
  `GITHUB_APP_PRIVATE_KEY_PEM`, optional `GITHUB_APP_INSTALLATION_ID`)
  so operators can pre-register their App today.

## Operations

- [**Operations runbook**](operations.md) — release flow, DLQ, status page,
  bundle budget, audit trail, admin access, common incidents.
- [IIS deployment (Windows Server)](guides/deploy-iis-windows.md) — public
  domain behind an ARR reverse proxy: build, secrets, OAuth App, Windows
  service, the two things ARR gets wrong by default, and a seven-point
  post-deploy verification.
- [Admin DLQ guide](guides/admin-dlq.md) — CLI + UI walkthrough.
- [Security hardening](security-hardening.md) — G1–G9 (audit chain, data
  erasure, retention, CSRF, SSRF, rolling session, auth rate-limit,
  encryption-key-mandatory).

## API reference

- [API Reference](api/API.md) — 364 route handlers across 79 route
  modules (recounted via `grep`; see the API.md header for the exact
  command). Every endpoint documented with auth requirements,
  request/response shape, and error codes.
- [Work Board API](api/WORK-BOARD-API.md) — the `/api/v1/work-board/*` surface:
  tabs, KPI snapshots, discovery, presets, and DORA metrics (free on all tiers).

## Specs & plans

Design specs live in [`specs/`](specs/) (what to build) and implementation
plans in [`plans/`](plans/) (how to build it). The spec→plan→execute flow is
part of the superpowers workflow; a plan that references an implemented spec
will call it out explicitly.

Recent specs — full list under each directory:

- [Platform Transformation](specs/2026-04-01-platform-transformation-spec.md) — open-core + SaaS master spec.
- [Open-Core License Key System](specs/2026-04-03-agpl-open-core-license-key-system.md) — Ed25519-signed JWT subscription keys. Written while the project was AGPL; the key mechanism is unchanged, what a key *means* is not (see [`TRADEMARKS.md`](../TRADEMARKS.md) and [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md)).
- [PR Review Experience](specs/2026-04-09-pr-review-experience-design.md) — file tree, diff viewer, AI insights, conversation threads.
- [Modal System Redesign](specs/2026-04-11-modal-system-redesign.md) — shared Modal primitive + scrollbar fix + InsightCard/StatBar.
- [License Mint Automation](specs/2026-04-11-license-mint-automation-design.md) — GitHub Actions–based Ed25519 minting with Resend delivery.
- [Free Tier Expansion](specs/2026-04-15-free-tier-expansion.md) — move Repo Advisor, Semantic Search, Migration Risk Analysis, and PR Review (read-only) to Free.
- [Migration Repo Select Redesign](specs/2026-04-16-migration-repo-select-redesign.md) — 10-rule risk engine + 5 batched Azure endpoints + virtualized detail panel.
- [BYOK and Remaining Phase 0](specs/2026-04-19-byok-and-remaining-phase-0.md) — BYOK multi-provider AI, event ingestion, Work Board, SOC 2 hardening.
- [Premium Dashboard Phase 1 — Live Inbox](plans/2026-05-10-premium-dashboard-phase-1-inbox.md) — implementation plan for the inbox aggregator, four endpoints, `dashboard_inbox_state` table, and `InboxPanel` component tree.
- [Production Premium Plan](plans/2026-07-17-production-premium-plan.md) — six-wave implementation plan (hardening, free-first pricing, migration/reading UX, ops readiness, dark-mode/virtualization, Community WOW) following the 2026-07-17 audit.
- [Community WOW — Wave 6](specs/2026-07-18-community-wow-wave6.md) — README Studio, AI Diagram Generator, Agent Rules Generator, and Security Posture Panel design spec.

## Reports

Validation and audit-panel reports live in [`reports/`](reports/). Recent:

- [Premium-readiness panel (2026-09-04)](reports/2026-09-04-premium-panel.md) — eight lenses on v4.23.2; what closed, what was measured, what is still open.
- [Prod/Premium readiness panel (2026-07-05)](reports/2026-07-05-prod-premium-readiness-panel.md) — 8-specialist audit behind the v4.5.0 remediation.
- [Codebase audit panel (2026-06-26)](reports/2026-06-26-codebase-audit-panel.md) — full-codebase multi-specialist review.
- [Validation report](reports/VALIDATION-REPORT.md) — earlier code analysis and validation results (partially outdated).

## Other

- [Commercial License](LICENSE-COMMERCIAL.md) — terms for commercial /
  service and capacity alongside the Apache-2.0 public license.
- [Article](ARTICLE.md) — project article / blog post.
- [Images](images/) — screenshots, named `NN_description_hd.png` (HD
  captures via Playwright MCP at 1920x1080).
