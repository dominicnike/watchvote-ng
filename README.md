# WatchVote NG — Election Observation Platform (Phase 1 prototype)

Citizen and NGO election-observation tool for Nigerian elections. Accredited observers report from polling units (PUs) via a mobile PWA, SMS or USSD. Analysts see everything live on a dashboard.

## Features
- **Observer app (PWA, works offline):** arrival/opening/closing checklists, incidents with photo/video evidence, EC8A results with photo, GPS + timestamps, IndexedDB outbox with automatic sync.
- **Evidence integrity:** SHA-256 hash for every upload, checked against the client hash. Media is served only to dashboard admins.
- **Automatic checks:** over-voting, party sum ≠ valid votes, accredited > registered, register mismatch, turnout > 90%, GPS > 1 km from the PU, missing EC8A photo, conflicting submissions.
- **Dashboard:** live stats (SSE), Leaflet map of PUs, incident triage (verify/escalate/resolve/dismiss), state collation, PVT-style estimates with 95% CI, flagged results, SMS log, CSV export.
- **SMS / USSD** for observers without smartphones (Africa's Talking–style webhooks).

## Run
Requires Node.js ≥ 22.5 (uses the built-in `node:sqlite`). No npm dependencies.

```powershell
node server.js                 # http://localhost:3000
node scripts/seed-demo.js      # optional: simulate an election day
node --test tests/*.test.js    # tests
```

- Observer app: http://localhost:3000/observer.html (demo: `OBS001`–`OBS072`, PIN `1234`)
- Dashboard: http://localhost:3000/dashboard.html (password from `ADMIN_PASSWORD`, default `admin`)

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `ADMIN_PASSWORD` | `admin` | Dashboard login (**change it**) |
| `SMS_SECRET` | – | Required `?secret=` on `/api/sms` and `/api/ussd` |
| `DATA_DIR` | `./data` | SQLite DB and uploads |

## SMS format (sent from a registered observer phone)
```
ARR <PU> <HHMM> [MAT OK|NO]          e.g. ARR 24-10-01-001 0730 MAT OK
OPEN <PU> <HHMM> [BVAS OK|FAIL]      e.g. OPEN 24-10-01-001 0845 BVAS OK
CLOSE <PU> <HHMM>                    e.g. CLOSE 24-10-01-001 1430
INC <PU> <TYPE> <1-3> <description>  TYPE: VIOL, BUY, INTIM, SNATCH, ... (see src/config.js)
RES <PU> REG <n> ACC <n> REJ <n> <PARTY> <n> ...  e.g. RES 24-10-01-001 REG 800 ACC 410 REJ 5 APC 150 LP 200
HELP
```
USSD: menu-driven at `POST /api/ussd` (`sessionId`, `phoneNumber`, `text`).

## Main API
| Method | Path | Role |
|---|---|---|
| GET | `/api/config` | – |
| POST | `/api/login`, `/api/admin/login`, `/api/logout` | – |
| GET | `/api/me` | observer |
| GET | `/api/polling-units` | any logged-in |
| POST | `/api/checklists`, `/api/incidents`, `/api/results` | observer |
| GET | `/api/dashboard/summary`, `/polling-units`, `/incidents`, `/results[?flagged=1]`, `/checklists`, `/collation`, `/pvt`, `/sms` | admin |
| PATCH | `/api/incidents/:id` | admin |
| GET | `/api/export/{incidents,results,checklists,collation}.csv` | admin |
| GET | `/api/media/:id` | admin |
| GET | `/api/stream` | admin (SSE) |
| POST | `/api/sms`, `/api/ussd` | gateway |

## INEC public-page watch (new)
Instead of monitoring INEC's non-public systems — which isn't legal or technically possible from outside — this checks **INEC's own public result portal (IReV) and site**, the same way a browser visit would, and flags outages or content changes for a human to review (e.g. a result page's content changing after it was first published).

```powershell
$env:IREV_WATCH_ENABLED = '1'
node server.js
```
| Env var | Default | Purpose |
|---|---|---|
| `IREV_WATCH_ENABLED` | off | Enables periodic polling of the public pages below |
| `IREV_WATCH_INTERVAL_MS` | 600000 (10 min) | Poll interval |

Watched pages (edit `IREV_WATCH_SOURCES` in `src/config.js`): IReV latest uploads, IReV election types, INEC homepage. Results appear on the dashboard under "INEC public-page watch" (`GET /api/dashboard/irev-watch`, `POST /api/dashboard/irev-watch/check-now`). It never logs in, submits forms, or touches anything not already public.

## Before real use (security and compliance)
- Serve over HTTPS only, set a strong `ADMIN_PASSWORD` and `SMS_SECRET`, and use real per-observer PINs.
- Comply with the Nigeria Data Protection Act 2023: minimise personal data, define a retention policy, and control access to evidence.
- Observers must be INEC-accredited. Do not announce results ahead of INEC; PVT estimates are for internal verification only.
- The demo PVT uses all reporting PUs, not a scientific random sample. Phase 4 adds proper sampling.

## Roadmap
1. ✅ Core prototype (this repo)
2. Native mobile app (React Native/Expo) with secure storage
3. Live SMS/USSD gateway (Africa's Talking), shortcode
4. Scientific PVT sample and IReV comparison
5. Social media / misinformation monitoring
6. Hardening: Postgres, object storage, RBAC, audit log, load testing, pen test
