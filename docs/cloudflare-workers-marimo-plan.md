# Implementation Plan: Marimo WASM Document Query Bot on Cloudflare Workers + D1

## Goal Description
Build a hello-world, multi-user **Document Query Bot** portfolio app at `/portfolios/cloudflare-workers` (host path: `/var/home/vin/workspace/github/VincentChong123/portfolios/cloudflare-workers`) that combines:

1. **Client-Side Python Frontend via WebAssembly:** A **Marimo** notebook managed with `uv` + `pyproject.toml` and exported via `marimo export html-wasm --mode run` into static assets (`dist/`). Document parsing (`.txt`, `.md`, `.csv`, `.pdf` via pure-Python `pypdf`), text chunking, and lightweight keyword/TF-IDF passage retrieval execute inside the **user's browser** instead of on the server.
2. **Cloudflare Workers + Free D1 SQLite Backend:** A lightweight TypeScript **Hono** Worker serving both the static Marimo WASM bundle and same-origin `/api/*` endpoints:
   - Per-user login (`HttpOnly` session cookies + Web Crypto PBKDF2 password hashing) stored in D1.
   - Per-user document upload & retrieval stored in D1 (strictly isolated by `user_id`).
   - Per-user app state store & restore (chat history, active document selection, system prompt, `top_k` JSON) stored in D1.
   - Shared **OpenRouter API** proxy (`env.OPENROUTER_API_KEY` kept strictly server-side) serving all authenticated users.
   - **Per-user + global rate limiting** backed by D1 (returning standard `429 Too Many Requests` + `X-RateLimit-*` and `Retry-After` headers).

---

## Architecture Evaluation & Scalability Analysis

### 1. Is Marimo (WebAssembly) a good choice to distribute processing load to the user's browser?
**Yes — for a Python-first document query demo on Cloudflare's free tier, it is a strong architectural fit, with specific trade-offs:**

| Aspect | Assessment |
| :--- | :--- |
| **Compute Offloading (Big Win)** | Document parsing (`.txt`, `.md`, `.csv`, `.pdf` via `pypdf`), text chunking, and keyword/TF-IDF retrieval run inside the user's browser via Pyodide WASM. This keeps Cloudflare Worker CPU usage near **0 ms** (crucial for the Free plan's 10 ms CPU/request limit). |
| **Same-Origin Auth & API Calls** | Serving `dist/` (Marimo WASM) and `/api/*` from the **same** Cloudflare Worker origin avoids CORS issues and allows `pyodide.http.pyfetch("/api/...", credentials="same-origin")` to send `HttpOnly` session cookies automatically. |
| **First-Load Latency (Trade-off)** | First visit downloads the Pyodide runtime + Python wheels (~15–25 MB, taking ~5–12 seconds before the UI renders; subsequent visits use browser cache). Fine for a portfolio or tool demo; slower than plain HTML/JS for consumer landing pages. |
| **Browser RAM & Package Limits (Trade-off)** | Pyodide uses ~150–300 MB browser RAM and only supports pure-Python or Pyodide-compiled wheels (`pypdf` works; native C++ OCR like Tesseract/PyMuPDF does not). |
| **Security Boundary** | Everything in Marimo WASM runs in the user's browser and is inspectable. **Never** place `OPENROUTER_API_KEY` or auth bypass logic in Python WASM—all secrets, auth checks, and rate limits must remain in the Cloudflare Worker. |

### 2. Is it scalable to 100 users? When & what to upgrade to paid service?
**Yes — 100 users easily fits within Cloudflare's architecture.** Assuming **100 active users × 20 queries/day = 2,000 queries/day (~60,000 queries/month)**:

| Layer | Free Tier Capacity | Estimated 100-User Load | When to Upgrade & Paid Cost |
| :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | 100,000 req/day, unlimited static bandwidth, 10 ms CPU/req | ~6,000 API req/day (~6% of free limit) | Upgrade to **Workers Paid ($5/mo)** if you hit 100k req/day, need >10 ms CPU/req, or want Durable Objects for strict per-second atomic rate limits. Includes 10M req/mo + 30M CPU ms/mo. |
| **Cloudflare D1 (SQLite)** | 5 GB storage, 5M reads/day, 100k writes/day | ~0.5–1 GB (storing extracted text capped per user), ~10k writes/day (~10% of limit) | Included in **$5/mo Workers Paid** (25B reads/mo, 50M writes/mo, 30-day Time Travel backups, $0.75/GB over 5 GB). |
| **Large Binary PDFs (Optional)** | Keep D1 for extracted text (<250–500 KB/doc) | If 100 users upload multi-MB raw PDFs | Add **Cloudflare R2** (**10 GB free**, $0 egress, $0.015/GB/mo after) for raw PDFs and store only metadata + extracted text in D1. |
| **OpenRouter API (Main Bottleneck)** | `:free` models have strict upstream RPM/daily limits | 2,000 queries/day **will exceed** `:free` model limits | **First thing to pay for:** Top up OpenRouter pay-as-you-go (~**$5–$15/mo** for 60k queries on fast low-cost models like Gemini Flash-Lite or GPT-4o-mini) + enable **Cloudflare AI Gateway (free)** for caching and spend/rate controls. |

**Bottom-Line Cost Projection:**
- **Portfolio / Demo (2–20 users):** **$0/month** (Cloudflare Free + D1 Free + OpenRouter `:free` models).
- **Production 100 active users:** **~$10–$20/month total** ($5/mo Cloudflare Workers Paid + ~$5–$15/mo OpenRouter pay-as-you-go).

### 3. Is Marimo Production-Ready? (Maturity & Frontend Swap Path)
**Yes for internal data tools, technical workflows, and portfolio demos — with clear trade-offs when exporting via `html-wasm` for public consumer SaaS.**

- **Ecosystem Maturity (`marimo-team/marimo`, ~24k GitHub stars, `0.26.x` on PyPI):** Actively maintained, stores notebooks as plain Git-friendly `.py` files with deterministic reactive execution, and works cleanly with `uv`, `pytest`, CI/CD, and AI coding agents.
- **Where Marimo is production-ready today:**
  - **Internal data tools & dashboards (`marimo run` on Docker / Cloud Run):** Solid production replacement for Streamlit/Jupyter.
  - **Technical portfolios & interactive Python demos (`html-wasm` on Cloudflare):** Strong differentiator showcasing client-side Python + Cloudflare edge backend at **$0 server CPU**.
- **Real production trade-offs for `html-wasm`:**
  1. **Still `0.x` SemVer (`0.26.x`):** Minor releases can introduce occasional UI/API changes — always pin exact versions in `uv.lock`.
  2. **Slow first-load UX in WASM:** First visit downloads ~15–25 MB of Pyodide + Python wheels (~5–12 seconds) and uses ~150–300 MB browser RAM. Acceptable for technical/internal users, too heavy for mobile/consumer SaaS landing pages.
  3. **No built-in SaaS shell:** Open-source Marimo does not ship multi-tenant auth, complex multi-page routing, or custom SaaS branding — those responsibilities stay on the Cloudflare Worker + D1 backend.
  4. **Pure-Python / Pyodide wheel constraint:** Pure-Python and Pyodide-compiled wheels work (`pypdf`), while native C++/OCR libraries (e.g., PyMuPDF, Tesseract) do not run in browser WASM.
- **Decoupled Frontend Upgrade Path:** Because `/api/auth`, `/api/docs`, `/api/state`, and `/api/chat` are clean HTTP endpoints on Cloudflare Workers + D1, you can **keep 100% of the backend** and swap *only* the frontend from Marimo WASM to **Astro / React / plain JS** (using `pdf.js` in-browser for `<0.5s` loads) if the app later evolves into a commercial consumer SaaS.

---

## System Architecture

### Component Overview

```mermaid
flowchart LR
    subgraph Browser["User Browser (Marimo WASM / Pyodide)"]
        UI["Login / Upload / Chat / State UI"]
        Parser["Client-Side Parser (pypdf + Chunker + Top-K Search)"]
        UI --> Parser
    end

    subgraph CF["Cloudflare Worker (Same Origin: *.workers.dev)"]
        Assets["Static Assets (dist/ Marimo WASM)"]
        Auth["Auth Middleware (HttpOnly Session Cookie)"]
        RL["Rate Limiter (Per-User + Global)"]
        API["Hono API (/api/auth, /api/docs, /api/state, /api/chat)"]
        Auth --> RL --> API
    end

    D1["Cloudflare D1 (SQLite): users, sessions, user_documents, user_states, rate_limits"]
    OR["OpenRouter API (Shared OPENROUTER_API_KEY)"]

    Browser -- "GET / (WASM bundle)" --> Assets
    Browser -- "pyfetch /api/* (same-origin)" --> Auth
    API <--> D1
    RL <--> D1
    API -- "HTTPS + Bearer Key" --> OR
```

### Multi-User Request & State Flow

```mermaid
sequenceDiagram
    actor U1 as "User (Browser / Marimo WASM)"
    participant W as "Cloudflare Worker (Hono)"
    participant D1 as "Cloudflare D1 (SQLite)"
    participant OR as "OpenRouter API"

    U1->>W: "GET /"
    W-->>U1: "Static Marimo WASM bundle (dist/)"
    U1->>W: "POST /api/auth/login (username, password)"
    W->>D1: "Verify PBKDF2 hash & insert session token_hash"
    W-->>U1: "Set-Cookie HttpOnly session + 200 OK"
    U1->>W: "GET /api/docs & GET /api/state (same-origin)"
    W->>D1: "Select rows WHERE user_id = ?"
    W-->>U1: "Restore user documents & saved workspace state"

    Note over U1: "User uploads PDF/TXT -> pypdf extracts & chunks locally in WASM"
    U1->>W: "POST /api/docs (filename, extracted text)"
    W->>D1: "Insert into user_documents (scoped to user_id)"
    W-->>U1: "201 Created"

    U1->>W: "POST /api/chat (question, top-K chunks, history)"
    W->>D1: "Atomic increment rate_limits (user window, user day, global day)"
    alt "Limit exceeded"
        W-->>U1: "429 Too Many Requests + Retry-After"
    else "Allowed"
        W->>OR: "POST /v1/chat/completions (shared OPENROUTER_API_KEY)"
        OR-->>W: "Assistant answer"
        W-->>U1: "200 OK + X-RateLimit-Remaining / X-RateLimit-Reset"
    end

    U1->>W: "PUT /api/state (active_doc_id, chat_history, settings)"
    W->>D1: "Upsert user_states for user_id"
    W-->>U1: "200 OK"
```

---

## Proposed Repository Tree

```text
cloudflare-workers/
├── .gitignore
├── .dev.vars.example           # Template for local secrets (OPENROUTER_API_KEY, INVITE_CODE)
├── README.md                   # Local dev, uv build, D1 migration & deploy guide
├── pyproject.toml              # uv-managed Python dependencies (marimo, pypdf)
├── package.json                # wrangler, hono, typescript, helper npm scripts
├── wrangler.jsonc              # Worker + Static Assets (dist/) + D1 binding + rate-limit vars
├── scripts/
│   └── build.sh                # Exports app/notebook.py -> dist/ via uv + marimo html-wasm
├── migrations/
│   └── 0001_init.sql           # D1 schema (users, sessions, user_documents, user_states, rate_limits)
├── app/
│   └── notebook.py             # Marimo WASM Document Query Bot (login, upload, chunk, state, chat)
└── worker/
    ├── tsconfig.json
    └── src/
        ├── types.ts            # Env bindings & shared TypeScript interfaces
        ├── auth.ts             # Web Crypto PBKDF2 password hashing, session cookies, middleware
        ├── ratelimit.ts        # D1 fixed-window per-user & global rate limiter
        ├── openrouter.ts       # Shared OpenRouter API caller (supports optional AI Gateway)
        ├── index.ts            # Hono app mounting /api/* routes + Static Assets fallback
        └── routes/
            ├── auth.ts         # POST /api/auth/register, /login, /logout, GET /api/auth/me
            ├── docs.ts         # GET/POST/DELETE /api/docs (per-user document CRUD)
            ├── state.ts        # GET/PUT /api/state (per-user state store/restore)
            └── chat.ts         # POST /api/chat (rate-limited OpenRouter doc Q&A)
```

---

## Component Specifications

### 1. Python / Marimo WASM App (`uv` + `pyproject.toml`)

#### `pyproject.toml`
Defines the `uv`-managed Python project with `marimo` and pure-Python `pypdf` (Pyodide-compatible) so both local notebook editing (`uv run marimo edit app/notebook.py`) and WASM export (`uv run marimo export html-wasm app/notebook.py -o dist --mode run`) are reproducible.

```toml
[project]
name = "cf-marimo-docbot"
version = "0.1.0"
description = "Marimo WebAssembly Document Query Bot backed by Cloudflare Workers + D1 + OpenRouter"
requires-python = ">=3.12"
dependencies = [
    "marimo>=0.11.0",
    "pypdf>=5.0.0",
]
```

#### `scripts/build.sh`
Runs `uv run marimo export html-wasm app/notebook.py -o dist --mode run --force` to produce the static WASM bundle served by Cloudflare Workers Static Assets.

#### `app/notebook.py`
Marimo reactive app designed to run cleanly in Pyodide WASM (`--mode run`):
- **HTTP Helper:** Uses `pyodide.http.pyfetch(..., credentials="same-origin")` when running in WASM (with a clean fallback for local `marimo edit` testing against `http://localhost:8787`).
- **Auth Section:** Checks `GET /api/auth/me` on startup; renders Login / Register controls when logged out, and username + Logout button when authenticated.
- **Document Upload & Browser-Side Processing:**
  - `mo.ui.file(filetypes=[".txt", ".md", ".csv", ".pdf"], kind="area")` lets the logged-in user upload documents.
  - Client-side Python extracts text (plain UTF-8 decode for `.txt`/`.md`/`.csv`; `pypdf.PdfReader(io.BytesIO(raw_bytes))` for `.pdf`), enforces a text-size cap (250 KB/doc), and saves the extracted document to D1 via `POST /api/docs`.
  - Lists the user's saved documents from `GET /api/docs` with a selector and Delete button.
- **State Store & Restore:**
  - **Save State** (`PUT /api/state`) persists `{ active_doc_id, chat_history, system_prompt, top_k }` for the logged-in user in D1.
  - **Restore State** (`GET /api/state`) runs automatically on login (and via a manual Restore button) so each user resumes their own workspace across browsers/sessions.
- **Browser-Side Retrieval + OpenRouter Chat:**
  - Splits the selected document into overlapping chunks (~800 chars) and scores chunks locally in WASM (token overlap / TF-IDF) to pick the top-K relevant passages.
  - Sends `{ doc_id, question, context_chunks, history }` to `POST /api/chat`.
  - Displays the assistant reply, source chunk citations, and remaining rate-limit quota (`remaining / limit`, reset time) or a friendly `429` cooldown notice.

---

### 2. Cloudflare D1 Database Schema (`migrations/0001_init.sql`)

```sql
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS user_documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  content_text TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_docs_user ON user_documents(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_states (
  user_id TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
```

---

### 3. Cloudflare Worker Backend (Hono + TypeScript)

#### `wrangler.jsonc`
Configures Workers Static Assets (`dist/`), `run_worker_first: ["/api/*"]`, D1 binding `DB`, and non-secret defaults (`OPENROUTER_MODEL`, `RATE_LIMIT_WINDOW_SEC`, `RATE_LIMIT_MAX_USER_WINDOW`, `RATE_LIMIT_MAX_USER_DAY`, `RATE_LIMIT_MAX_GLOBAL_DAY`).

#### `package.json`
Installs `hono` (runtime), `wrangler`, `typescript`, and `@cloudflare/workers-types` (dev), with scripts:
- `build:wasm`: `./scripts/build.sh`
- `db:migrate:local`: `wrangler d1 migrations apply docbot-db --local`
- `db:migrate:remote`: `wrangler d1 migrations apply docbot-db --remote`
- `dev`: `wrangler dev`
- `deploy`: `npm run build:wasm && wrangler deploy`

#### `worker/src/auth.ts`
- Password hashing with Web Crypto `PBKDF2` (SHA-256, 100,000 iterations, random 16-byte salt) and constant-time comparison.
- Session creation: 32 random bytes → hex token stored in `HttpOnly; SameSite=Lax; Path=/` cookie (`Secure` when HTTPS); only `SHA-256(token)` is persisted in D1 `sessions`.
- Hono middleware `requireAuth` attaching `{ userId, username }` to context and returning `401` if missing or expired.

#### `worker/src/ratelimit.ts`
Atomic D1 upsert rate limiter enforcing three layers per `/api/chat` call:
1. **Per-user short window:** `u:<userId>:w:<windowId>` (default `10 req / 10 min`).
2. **Per-user daily quota:** `u:<userId>:d:<YYYY-MM-DD>` (default `50 req / day`).
3. **Global daily circuit breaker:** `global:d:<YYYY-MM-DD>` (default `200 req / day`) to protect shared OpenRouter credits.

Uses atomic `INSERT INTO rate_limits ... ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1 RETURNING count` and returns standard headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on HTTP `429`).

#### `worker/src/openrouter.ts`
Calls `https://openrouter.ai/api/v1/chat/completions` (or optional `env.OPENROUTER_BASE_URL` for Cloudflare AI Gateway) using server-side `env.OPENROUTER_API_KEY`, injecting the retrieved document chunks into a grounded system prompt so answers cite the uploaded document.

#### `worker/src/routes/{auth,docs,state,chat}.ts` & `worker/src/index.ts`
- `/api/auth/*`: register (with optional `INVITE_CODE` check), login, logout, me.
- `/api/docs`: strictly scoped by `WHERE user_id = ?` so User A can never read or delete User B's documents. Enforces max extracted text size (250 KB) and max docs per user (10).
- `/api/state`: strictly scoped by `user_id` to store and restore each user's JSON workspace state.
- `/api/chat`: authenticated + rate-limited endpoint forwarding to the shared OpenRouter API.
- Fallback: serves static Marimo WASM files via `env.ASSETS.fetch(c.req.raw)`.

---

## Verification Plan

### 1. Automated Checks (Build & Typecheck)
- **Python / Marimo WASM Build (via `uv`):**
  ```bash
  uv sync
  uv run python -m py_compile app/notebook.py
  ./scripts/build.sh
  test -f dist/index.html
  ```
- **TypeScript & Local D1 Migration (via Node/Wrangler on host or VM):**
  ```bash
  npm install
  npx tsc --noEmit -p worker/tsconfig.json
  npx wrangler d1 migrations apply docbot-db --local
  ```

### 2. Multi-User Isolation & Rate-Limit Smoke Test (`curl` against `npx wrangler dev`)
1. Register/login **User 1** (`cookie1.txt`) and **User 2** (`cookie2.txt`).
2. User 1 uploads `doc1.txt` and saves state → verify `GET /api/docs` and `GET /api/state` return User 1's data.
3. Verify User 2 **cannot** see or delete User 1's document (`GET /api/docs` returns `[]`; `DELETE /api/docs/<user1_doc_id>` returns `404`).
4. User 2 uploads `doc2.txt`, saves independent state, and queries `/api/chat` → verify both users are served via the shared OpenRouter API key.
5. Exceed User 1's window threshold on `/api/chat` → verify HTTP `429` + `Retry-After` header for User 1, while User 2 can still query independently.

### 3. Manual Browser & Live Deploy Verification
1. Open `http://localhost:8787` in two separate browser profiles (or Normal + Incognito):
   - Profile A logs in as `user1`, uploads a `.txt` or `.pdf` file, asks a document question, clicks **Save State**, refreshes the page, and confirms state + document restore cleanly.
   - Profile B logs in as `user2`, confirms a separate workspace, uploads a different document, and queries it via the same shared OpenRouter backend.
   - Confirm rate-limit remaining counter decrements on each query and shows a cooldown message when exhausted.
2. Deploy to Cloudflare Free Workers (`npx wrangler deploy` + `npx wrangler secret put OPENROUTER_API_KEY` + `npx wrangler d1 migrations apply docbot-db --remote`) and verify live at `https://docbot.<your-subdomain>.workers.dev`.

---

## Pre-Implementation Checklist / Open Decisions
Before scaffolding code in `/portfolios/cloudflare-workers`, confirm these choices:
1. **User Registration Mode:**
   - *(Recommended)* Optional `INVITE_CODE` secret protecting `/api/auth/register` (plus pre-seeded or locally created demo accounts `alice` and `bob`) so random visitors cannot burn OpenRouter quota.
   - Alternatively: open self-registration.
2. **Default Rate-Limit Thresholds:**
   - *(Recommended)* `10 req / 10 min` per user, `50 req / day` per user, `200 req / day` global circuit breaker (configurable in `wrangler.jsonc`).
3. **Node.js / Wrangler Execution Environment:**
   - Inside this VM, `uv` (`0.13.10`), `python3`, and `git` are installed; `node`/`npm` is not currently installed in the VM, so `npm install`, `npx tsc`, and `npx wrangler dev/deploy` run from your host VS Code terminal (unless Node is added to the VM).
