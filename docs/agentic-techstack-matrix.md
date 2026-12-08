# Agentic Tech Stack Matrix: Frontend, Backend & Gateway

Companion architecture reference to [cloudflare-workers-marimo-plan.md](./cloudflare-workers-marimo-plan.md).

This document maps the chosen stack across **Frontend**, **Backend**, and **Gateway** from seven operational perspectives required for modern multi-user agentic web applications:
1. **Modern Agentic Workflow**
2. **Multi-User Simultaneous Login in Separated Sessions**
3. **Session Restoration**
4. **Performance Monitoring & Logging**
5. **Traceability**
6. **Auditability**
7. **Versioning**

---

## 1. Stack Summary by Tier (Frontend / Backend / Gateway)

| Tier | Chosen Tech Stack | Runtime / Protocol | Core Responsibilities | Free Tier vs. Paid Scaling Path |
| :--- | :--- | :--- | :--- | :--- |
| **Frontend** | **Marimo (`html-wasm` / Pyodide)**, **`uv` + `pyproject.toml`**, **`pypdf`**, **`pyodide.http.pyfetch`** | Browser WebAssembly (Pyodide), Python 3.12+, Same-Origin `fetch` | Reactive Python UI (`--mode run`), client-side file upload parsing (`.txt`, `.md`, `.csv`, `.pdf`), chunking & top-K passage scoring, local timing telemetry, `X-Request-Id` generation | **Free:** Unlimited static asset bandwidth on Cloudflare; compute scales linearly across users' browsers (**$0** server CPU for parsing). **Maturity & Upgrade Path:** Marimo `0.26.x` WASM is ideal for portfolios & internal technical tools (pin in `uv.lock`); for consumer SaaS (`<0.5s` loads), swap only the frontend to Astro/React + `pdf.js` while keeping 100% of the Worker + D1 API backend unchanged. |
| **Backend** | **Cloudflare Workers (TypeScript + Hono)**, **Cloudflare D1 (SQLite)**, **Web Crypto API (`PBKDF2-SHA256`, `SHA-256`)** | V8 Isolates (0 ms cold start), SQLite over D1 binding, `HttpOnly` cookie auth | User auth & concurrent session management, strict `user_id` row isolation (`/api/docs`, `/api/state`, `/api/chat`), atomic 3-layer rate limiting, server-side prompt grounding, audit logging | **Free:** 100k req/day, 10 ms CPU/req, 5 GB D1, 5M reads/day, 100k writes/day. **Paid ($5/mo):** 10M req/mo, 25B D1 reads/mo, 50M D1 writes/mo, 30-day D1 Time Travel; optional **R2** (10 GB free) & **Durable Objects** for strict sub-second rate limits / stateful agents. |
| **Gateway** | **Cloudflare Edge (Workers Static Assets, DNS/TLS, WAF/Turnstile)**, **Cloudflare AI Gateway**, **OpenRouter API** | HTTPS / TLS 1.3 edge proxy, OpenAI-compatible REST / SSE | Same-origin static asset + `/api/*` routing, bot protection (Turnstile), secret injection (`OPENROUTER_API_KEY`), LLM caching, model fallbacks, token/latency analytics | **Free:** Unlimited static CDN, TLS, Cloudflare AI Gateway core logging/caching, OpenRouter `:free` models (strict RPM caps). **Paid:** OpenRouter pay-as-you-go (~$5–$15/mo for 100 active users) + optional WAF/Logpush on Cloudflare Pro. |

---

## 2. 7-Dimension Architecture Matrix (Frontend × Backend × Gateway)

| Perspective | Frontend (`Marimo WASM / Pyodide + uv`) | Backend (`Cloudflare Workers + Hono + D1`) | Gateway (`Cloudflare Edge + AI Gateway + OpenRouter`) |
| :--- | :--- | :--- | :--- |
| **1. Modern Agentic Workflow** | Offloads heavy document ingestion (`.pdf` extraction via `pypdf`, text chunking, TF-IDF / token-overlap top-K retrieval) into the browser WASM runtime. Renders retrieved source citations and quota status reactively via Marimo UI components. | Orchestrates the grounded agent step (`POST /api/chat`): validates auth + rate limits, injects retrieved chunks + `system_prompt` + bounded `history`, holds `OPENROUTER_API_KEY` server-side. Upgradable to **Cloudflare Agents SDK / Durable Objects + MCP** for multi-step tools and streaming WebSockets. | **Cloudflare AI Gateway** sits in front of **OpenRouter** to provide uniform OpenAI-compatible routing, response caching for repeated document queries, automatic fallback models if a provider rate-limits, and spend/request guardrails. |
| **2. Multi-User Simultaneous Login in Separated Sessions** | Each browser/profile maintains an isolated cookie jar and independent in-memory Pyodide state (no shared client state across users). Login/Register UI never handles raw secrets or other users' IDs. | `users` + `sessions` tables in D1 store `PBKDF2-SHA256` (100k iterations + 16-byte salt) password hashes and `SHA-256(token)` hashes of 32-byte random tokens. Multiple devices/users can log in simultaneously with distinct sessions; Hono `requireAuth` derives `userId` strictly from the validated session and scopes every query with `WHERE user_id = ?` across `/api/docs`, `/api/state`, and `/api/chat`. | Same-origin deployment (`*.workers.dev` or custom domain) ensures `HttpOnly; Secure; SameSite=Lax` cookies work natively with `pyfetch(..., credentials="same-origin")`. Edge **Turnstile** blocks automated credential stuffing, and D1 rate-limit buckets isolate each user (`u:<userId>:w:...`, `u:<userId>:d:...`) alongside a global circuit breaker. |
| **3. Session Restoration** | On startup, `app/notebook.py` calls `GET /api/auth/me`, `GET /api/docs`, and `GET /api/state` to rehydrate the user's active document, chat history, `system_prompt`, and `top_k` into Marimo reactive state. Optional `localStorage` draft buffer protects unsent prompt text on accidental tab refresh. | `user_states` table in D1 persists a versioned JSON state snapshot per `user_id` (`{ active_doc_id, chat_history, system_prompt, top_k, schema_version, version }`) updated via `PUT /api/state` and restored via `GET /api/state`. | Cloudflare Edge caches the static `dist/` Marimo WASM shell at 300+ PoPs so page reloads are fast, while `run_worker_first: ["/api/*"]` ensures `/api/auth/me` and `/api/state` always bypass static cache and hit the live Worker + D1. |
| **4. Performance Monitoring & Logging** | Measures browser-side timings (`wasm_boot_ms`, `doc_parse_ms`, `chunk_retrieve_ms`, `api_roundtrip_ms`) and surfaces latency/quota feedback in the UI or attaches client timings as non-trusted telemetry headers. | Uses **Cloudflare Workers Observability / Logs** + `wrangler tail` with structured JSON logs per request (`trace_id`, `route`, `user_id`, `status`, `d1_ms`, `upstream_ms`, `total_ms`) plus `Server-Timing` response headers. | **Cloudflare AI Gateway** tracks Time-To-First-Token (TTFT), total LLM latency, input/output token counts, cache hit ratio, cost estimation, and 4xx/5xx error rates across OpenRouter models without custom backend metrics pipelines. |
| **5. Traceability** | Generates a UUID `X-Request-Id` (and optional W3C `traceparent`) for every `pyfetch` request; displays the `request_id` in UI error banners so a user can report an exact failing call. | Hono request middleware extracts or mints `trace_id`, passes it into all structured logs, persists `trace_id` into D1 `audit_logs`, returns `X-Request-Id` to the browser, and forwards metadata headers upstream. | Sends `cf-aig-metadata` (`trace_id`, `user_id`, `app_version`, `prompt_version`) through **Cloudflare AI Gateway** and correlates with **OpenRouter**'s response `id`, linking Browser Action -> Worker Invocation -> D1 Row -> AI Gateway Log -> OpenRouter Completion. |
| **6. Auditability** | Computes and displays client-side file metadata (`filename`, `size_bytes`, `content_sha256`) before upload; client records are treated strictly as input, never authoritative audit proof. | Append-only D1 `audit_logs` table records security- and cost-sensitive events (`auth.login`, `auth.register`, `auth.fail`, `doc.upload`, `doc.delete`, `state.save`, `chat.ask`, `ratelimit.429`) with `user_id`, `trace_id`, `model_id`, `token_usage`, `content_sha256`, and `created_at`. | **Cloudflare AI Gateway** retains immutable prompt/response logs (configurable retention/PII scrubbing) and **D1 Time Travel** (30-day point-in-time recovery on Paid) enables forensic state inspection and recovery. |
| **7. Versioning** | Python runtime & wheels pinned via `uv.lock` + `pyproject.toml`; `scripts/build.sh` embeds build metadata (`APP_VERSION` / Git SHA) into the exported `dist/` bundle so cached browser tabs can detect stale UI versions. | Application code versioned in Git + `package-lock.json`; DB schema versioned via sequential D1 migrations (`migrations/0001_init.sql`, `0002_*.sql`); Worker deployments use **Cloudflare Workers Versions & Gradual Rollouts** (instant rollback); `user_states` carries `schema_version` + optimistic concurrency `version` integer. | AI calls pin an explicit OpenRouter `model_id` (avoiding floating aliases) and `prompt_version` string logged on every turn; **Cloudflare AI Gateway** tracks named gateway configs/routes so prompt or model swaps can be A/B tested and rolled back without redeploying WASM. |

---

## 3. End-to-End Traceability, Audit & Versioning Flow

```mermaid
flowchart LR
    subgraph FE["Frontend: Marimo WASM (Pyodide)"]
        Build["uv.lock + APP_VERSION (dist/)"]
        Req["pyfetch + X-Request-Id + Client Timings"]
        Build --> Req
    end

    subgraph GW["Gateway: Cloudflare Edge & AI Gateway"]
        Edge["Edge TLS + Turnstile + Cache Bypass (/api/*)"]
        AIGW["Cloudflare AI Gateway (cf-aig-metadata, Cache, Fallback)"]
        OR["OpenRouter API (Pinned model_id + Completion ID)"]
        Edge --> AIGW --> OR
    end

    subgraph BE["Backend: Cloudflare Worker (Hono) + D1"]
        MW["Auth + Trace Middleware (user_id, trace_id)"]
        RL["Atomic Rate Limiter (user window / user day / global day)"]
        Chat["Prompt Builder (prompt_version + top-K chunks)"]
        D1["Cloudflare D1 (sessions, user_documents, user_states version, audit_logs)"]
        MW --> RL --> Chat
        MW <--> D1
        RL <--> D1
        Chat --> D1
    end

    Req -- "Same-Origin HTTPS + HttpOnly Cookie" --> Edge
    Edge -- "/api/*" --> MW
    Chat -- "HTTPS + OPENROUTER_API_KEY" --> AIGW
```

---

## 4. Recommended Schema Extension (`migrations/0002_observability_audit.sql`)

To support full **traceability**, **auditability**, and **optimistic state versioning** on top of `0001_init.sql`, add a second migration:

```sql
-- Track document integrity & versioned state snapshots
ALTER TABLE user_documents ADD COLUMN content_sha256 TEXT NOT NULL DEFAULT '';

ALTER TABLE user_states ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE user_states ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

-- Append-only audit & traceability trail
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  user_id TEXT,
  event_type TEXT NOT NULL,      -- e.g. auth.login, doc.upload, state.save, chat.ask, ratelimit.429
  resource_id TEXT,
  model_id TEXT,
  prompt_version TEXT,
  app_version TEXT,
  status_code INTEGER NOT NULL,
  latency_ms INTEGER,
  metadata_json TEXT,            -- token counts, chunk counts, error code, content_sha256
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_user_time ON audit_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_trace ON audit_logs(trace_id);
```

---

## 5. Free Tier vs. Production Hardening Checklist

| Capability | $0 Portfolio / Demo Baseline | Paid / 100+ User Hardening Upgrade |
| :--- | :--- | :--- |
| **Auth & Session Isolation** | D1 `sessions` + PBKDF2 + `HttpOnly` cookie + optional `INVITE_CODE` | Add **Cloudflare Turnstile** on `/api/auth/*` + periodic cleanup Cron Trigger for expired `sessions` and old `rate_limits` |
| **Agentic Processing** | Browser-side `pypdf` + top-K chunking + single-turn/short-history OpenRouter proxy | Add **Cloudflare Agents SDK / Durable Objects** for streaming WebSockets, multi-step tool calls, and long-running state |
| **Monitoring & Tracing** | Structured Worker JSON logs (`wrangler tail`) + `X-Request-Id` + AI Gateway free analytics | Enable **Workers Logs** retention + **AI Gateway** persistent logs + custom error alerting |
| **Audit & Backup** | D1 `audit_logs` table + `wrangler d1 export` manual snapshots | **Workers Paid ($5/mo)** unlocks **30-day D1 Time Travel** point-in-time recovery + higher D1 write quotas (50M/mo) |
| **Versioning & Rollback** | `uv.lock` + `migrations/*.sql` + pinned `model_id` / `prompt_version` | **Workers Gradual Rollouts** (canary % splits) + AI Gateway route-level model version switching |
| **Frontend Production Readiness** | Marimo `0.26.x` `html-wasm` (pinned via `uv.lock`) for portfolios & internal technical demos | Keep 100% of Worker + D1 backend; swap only the frontend to Astro/React + `pdf.js` for `<0.5s` consumer SaaS loads |
