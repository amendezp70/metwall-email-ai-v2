# Metwall AI Email — App Overview

An AI-powered **email + calendar + contacts cockpit** built for Alfonso Mendez (President & CEO,
Metwall). It connects to **Zoho Mail / Zoho Calendar** and **Google Contacts**, uses **Claude
(Anthropic)** for triage and drafting, and runs on **Zoho Catalyst** serverless.

- **Live app:** https://emailassistantversiontwo-919781692.development.catalystserverless.com/app/
- **Hosting:** Zoho Catalyst (Development environment) — project "email assistant version two"
  (project id `35344000000028006`, org `919781692`).

---

## What the app does (features)

### Email
- Sign in with **Zoho** (OAuth); optional **Google** sign-in for contacts.
- Loads the **inbox** plus all configured folders.
- **"Swimming lanes":** auto-categorizes mail into lanes — Inbox, Important & Customers, Internal Team,
  CC'd to Me, Quotes, Banks & Expenses, Home, WE/Engineering, Loans, Informative, AI, Suppliers,
  Newsletters, Spam — using keyword rules + learned rules.
- Read full emails (HTML body, inline images proxied, **attachments** with download/preview).
- **Compose, Reply, Reply-All, Forward** (re-uploads attachments on forward), with signature.
- Drafts; mark read/unread; delete; mark spam; move between lanes/folders.
- Create/rename Zoho folders; map lanes to folders.

### AI (Claude / Anthropic)
- **Triage:** detects language (English/Spanish), classifies priority, and writes a draft reply signed
  as Alfonso.
- **AI Agent:** natural-language commands ("move all newsletters", "delete X") → plans and executes
  bulk actions on your mail.
- **Refine draft:** rewrites a draft per your instruction.
- **Auto-sort + auto-learn:** moves inbox mail into lanes and learns sorting rules from your manual moves.

### Calendar
- Zoho Calendar in **day / week / month** views; create/edit/delete events; **RSVP** to invites.

### Contacts
- Merged **Zoho + Google** contacts.

### Personalization & platform
- Signature (text + image, image hosted via Imgur); AI personality; lane rules; preferences;
  dark/light theme; keyboard shortcuts.
- Settings persisted server-side (Catalyst DataStore).
- Installable as a **PWA** (web app manifest + service worker).

---

## Architecture
- **Frontend:** a single-file React app (`client/index.html`, ~2,800 lines) — React 18 + Babel
  Standalone loaded from a CDN and **compiled in the browser**. ⚠️ CDN versions MUST be pinned: an
  unpinned `@babel/standalone` once auto-upgraded to v8 and blanked the whole app (now pinned to 7.27.4,
  with production React 18.3.1).
- **Backend:** a Zoho Catalyst **Advanced I/O function** (`functions/email_assistantversiontwo_function/index.js`,
  ~1,770 lines) — Express on Node 20. Integrates Zoho Mail, Zoho Calendar, Google People (Contacts),
  and Anthropic.
- **Storage:** Catalyst **DataStore** tables `UserConfig` and `AppData` (sessions, signatures, config,
  Google tokens). The client also uses `localStorage`.
- **Auth:** Zoho OAuth (mail + calendar scopes) and Google OAuth (contacts.readonly). The session token
  is held client-side and sent as an `x-auth` header; the backend transparently refreshes tokens.

## Backend API (≈30 routes)
- **Auth:** `/auth/zoho`, `/auth/zoho/callback`, `/auth/status`, `/auth/logout`, `/auth/google`,
  `/auth/google/callback`, `/auth/google/debug`, `/auth` (password), `/google/status`.
- **Mail:** `/inbox`, `/emails?folderIds=`, `/message/:folderId/:messageId`,
  `/attachment/:folderId/:messageId/:attachmentId`, `/zoho-image`, `/create-draft`, `/reply`, `/forward`,
  `/drafts`, `/mark-read`, `POST /message/:f/:id/spam`, `DELETE /message/:f/:id`, `POST /message/:f/:id/move`.
- **Folders/Lanes:** `GET/POST /folders`, `PUT /folders/:id`, `/setup-folders`.
- **AI:** `/triage`, `/agent`, `/refine-draft`.
- **Calendar:** `GET/POST /calendar/events`, `PUT/DELETE /calendar/events/:id`, `/rsvp`.
- **Contacts:** `/contacts`, `/google/contacts`.
- **Config/Signature:** `GET/POST /config`, `POST /signature`, `GET /signature.png`.
- **Health:** `/health`.

---

## Where the code is
- **Frontend (on GitHub):** `github.com/amendezp70/metwall-email-ai-v2` (origin) and `…-v3`. Contains
  `client/index.html`.
- **Backend (NOT on GitHub — git-ignored):** `functions/email_assistantversiontwo_function/index.js`
  exists only locally.
- **Full project locally:** `~/Documents/new_email_ai_assistant-main/`.
- **This shareable package** (`docs/shareable/`):
  - `client-index.html` — the UI, with temporary debug instrumentation removed.
  - `server-index.js` — the backend, with live secrets replaced by placeholders.

## How to run / deploy
- Zoho Catalyst CLI. From the project root: `catalyst deploy --only client,functions`.
- The function's dependencies are bundled in its `node_modules` (Catalyst does not run `npm install`
  server-side — node_modules must be uploaded).

---

## Known issue — hard freeze ("Page Unresponsive") — UNRESOLVED
The app loads and draws the inbox, then the browser tab **hard-freezes** (~7 seconds in) and Chrome
shows the "Page Unresponsive" dialog.

Investigation so far (evidence-based, via an on-screen heartbeat probe):
- A heartbeat counter **freezes completely** → a genuine infinite loop / never-returning synchronous
  operation on the main thread (not mere slowness).
- **Identical freeze with 3,600 vs 400 emails** held in state → it is **NOT** a data-volume / rendering
  problem.
- The freeze happens **right after the first render commits** → it's in post-render code (a post-commit
  effect, the background auto-sort's synchronous classify pass, or a re-render that never completes).
- Static review found **no** unbounded `while`/date loop; the exact line is not yet identified.
- **Already applied** (these did NOT fix the freeze but are correct improvements worth keeping): pinned
  Babel to 7.27.4 + production React; made auto-sort run in the background; capped emails-in-state to
  400; trimmed inbox/lane fetch to 2 pages (~400/folder).
- **Next diagnostic step:** a render-counter + `window.onerror` probe was added to determine whether
  it's an infinite re-render loop vs. a single hanging render vs. a hanging effect.

## Security note (IMPORTANT)
The backend originally **hardcoded live API keys** (Anthropic, Zoho client secret, Google client
secret) as env fallbacks. They are replaced with placeholders in this shared copy. The real keys should
be **rotated** and set in the Catalyst console → Environment Variables (never committed to source).
