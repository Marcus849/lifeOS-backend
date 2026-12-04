# LifeOS Backend

Fastify + TypeScript + PostgreSQL API. It retains the existing local account and JWT authentication while adding the approved LifeOS domain in a separate PostgreSQL `lifeos` schema. Legacy `public` tables are kept for migration and export; new endpoints read and write the UUID-based schema.

## Requirements and startup

- Node.js 20 or newer
- npm 10 or newer
- PostgreSQL 15 or newer

```powershell
Copy-Item .env.example .env
# Set DATABASE_URL and JWT_SECRET in .env
npm ci
npm run db:init
npm run dev
```

The API listens on `http://localhost:4000` by default. `GET /health` is unauthenticated. `npm run build` creates `dist` and copies the schema and migration assets; `npm start` runs the compiled server.

Configuration: `DATABASE_URL` (required), `JWT_SECRET` (at least 32 random characters in production), optional `HOST`, `PORT`, `DATABASE_POOL_SIZE`, `CORS_ORIGIN` (comma-separated origins), and `BODY_LIMIT_MB`.

### Google sign-in

For local development, register `http://localhost:8443` as an authorized JavaScript origin and `http://localhost:8443/auth/google/callback` as an authorized redirect URI in Google Cloud. The frontend public client ID and redirect URI belong in the frontend `.env.local`. Put `GOOGLE_CLIENT_ID`, `GOOGLE_REDIRECT_URI`, and the private `GOOGLE_CLIENT_SECRET` in this backend folder's `.env`; never put the secret in a `VITE_` variable. Restart both dev servers after changing environment files.

### Deploy the API on Netlify

The Vite frontend is static; it cannot run this Fastify API or safely exchange Google authorization codes on its own. This repository includes a Netlify Function wrapper around the existing Fastify app, so the API can run in Netlify without copying the auth route or choosing a separate API host. The wrapper serves the existing API routes under `/api/*` and `/health`.

Create a second Netlify site from this backend repository. Keep the repository root as the site's root; the root `netlify.toml` sets the build base to `lifeOS-backend-main`. Add these variables to the new API site's Netlify environment settings, scoped to **All scopes** and the contexts you will deploy:

- `DATABASE_URL` — the existing Neon PostgreSQL connection string
- `JWT_SECRET` — a random secret of at least 32 characters
- `GOOGLE_CLIENT_ID` — the same Web OAuth client ID used by the frontend
- `GOOGLE_CLIENT_SECRET` — the matching private secret; never add a `VITE_` prefix
- `GOOGLE_REDIRECT_URI` — `https://lifeos5123.netlify.app/auth/google/callback` for the production frontend
- `CORS_ORIGIN` — `https://lifeos5123.netlify.app`
- `DATABASE_POOL_SIZE` — `2`

After the API site deploys, verify `https://<api-site>.netlify.app/health` returns `{"status":"ok","service":"lifeos-backend"}`. Then set `VITE_API_BASE_URL` on the frontend Netlify site to `https://<api-site>.netlify.app` and redeploy the frontend. Keep `VITE_GOOGLE_CLIENT_ID` and `VITE_GOOGLE_REDIRECT_URI` on the frontend site; use the callback URL above. The callback URL must also be listed as an authorized redirect URI on the same Google Web OAuth client.

Each account can have any number of goals.

Initialization applies the existing additive legacy schema, then the versioned migration in `src/db/migrations/001_lifeos_architecture.sql`. The migration uses a ledger and advisory lock, maps current accounts and goals, and imports missions and reflections without awarding duplicate Sparks. It does not drop or reset tables. Back up the database before production rollout.

## Authentication

The service continues to use the existing local email/password and guest account flows. Pass `Authorization: Bearer <token>` to authenticated routes.

- `POST /api/auth/guest` — `{ displayName? }`
- `POST /api/auth/register` — `{ email, password, username?, displayName? }`
- `POST /api/auth/login` — `{ email, password }`
- `POST /api/auth/upgrade` — upgrade the signed-in guest while preserving its data
- `GET /api/auth/me`
- `PATCH /api/auth/account`
- `GET /api/account/export` — exports legacy and LifeOS data
- `DELETE /api/account` — deletes the signed-in account and its data (registered accounts must provide their password)

Existing accounts are associated with a UUID owner in `lifeos.owners`; clients continue to authenticate with their existing token. New accounts receive an owner record during provisioning.

## LifeOS API

All routes below require authentication. UUIDs are returned as strings.

- Goals: `GET|POST /api/goals`; `PATCH /api/goals/:id/status` with `{ status }`.
- Onboarding: `POST /api/onboarding` with `{ goal, startingPoint?, obstacle?, motivation?, constraints? }`. This creates the goal and onboarding response; journey generation is a separate step.
- Journey: `GET /api/journey?goalId=`; `POST /api/goals/:id/journey-versions`; `GET /api/goals/:id/journey-versions`; `POST /api/goals/:id/journey-versions/:versionId/approve|reject`.
- Journey version proposal body: `{ provider?, model?, promptVersion?, changeSummary?, mainQuest: { title, description?, instructions? }, chapters: [{ key, title, description?, instructions?, weight?, milestones: [{ key, title, description?, instructions?, weight? }] }] }`. Proposals remain inactive until approved. Stable chapter keys retain chapter IDs when a new version is approved; journey JSON snapshots remain stored for history.
- Milestones and chapters: `POST /api/milestones/:id/complete`; `POST /api/chapters/:id/complete` (only available milestones or chapters with all missions complete can be completed).
- Missions: `GET /api/missions?goalId=`; `POST /api/missions` with `{ goalId, chapterId?, milestoneId?, title, description?, instructions?, type: "task"|"habit", difficulty?: "easy"|"medium"|"hard"|"very_hard", frequency?, dueDate? }`; `PATCH /api/missions/:id` accepts mission fields and active/paused/archived status; `GET /api/missions/:id/completions` returns completion and reward history.
- Completions: `POST /api/missions/:id/completions` with `{ idempotencyKey, note? }`; `POST /api/missions/completions/:id/reverse` with `{ idempotencyKey, note? }`. Both operations are transactional and write completion/reversal history, Sparks transactions and journey events.
- Main quest: `POST /api/goals/:id/main-quest/completions` with `{ idempotencyKey, note? }`.
- Main quest reversal: `POST /api/goals/:goalId/main-quest/completions/:completionId/reverse` with `{ idempotencyKey, note? }`.
- Main quest reversal: `POST /api/goals/:goalId/main-quest/completions/:completionId/reverse` with `{ idempotencyKey, note? }`.
- Achievements: `POST /api/achievements` with `{ goalId?, title, description?, achievementType?, idempotencyKey }`.
- Sparks and levels: `GET /api/sparks` returns the signed-in owner's ledger total, current level, and recent transactions. Default rewards and level thresholds are seeded by the migration in `lifeos.spark_reward_rules` and `lifeos.level_definitions`.
- Reward configuration: `GET /api/spark-reward-rules`; `PUT /api/spark-reward-rules` with `{ rewardType, difficulty?, amount, isActive? }` stores an owner override.
- Measurements: `GET|POST /api/measurement-categories`; `PATCH|DELETE /api/measurement-categories/:id` (delete archives); `GET|POST /api/measurements`; `POST /api/measurements/:id/readings`. Responses include current minus starting value and chronological readings.
- Records: `GET /api/records` combines reflections, memories, and achievements; `GET|POST /api/reflections`; `GET /api/reflections/prompts`; `GET|POST /api/memories`.
- Progress: `GET /api/goals/:id/progress` returns weighted chapter progress, milestone/mission counts, and chapter summaries. Chapters with milestones use their milestone weights; chapters without milestones use completed mission count. A chapter with no milestones and no missions has zero progress.
- Progress history: `POST /api/goals/:id/progress/snapshots` records a snapshot; `GET /api/goals/:id/progress/history` retrieves the latest 365 snapshots.
- Evidence metadata: `POST /api/evidence/files`, `POST /api/evidence/files/:id/links`, and `GET /api/evidence/files/:id` provide owner-scoped metadata and record links. They do not upload or serve the private file itself.
- Profile/dashboard: `GET|PATCH /api/profile`; `GET /api/dashboard`.

## Data and implementation notes

- New tables and enums live in PostgreSQL schema `lifeos` to avoid colliding with deployed `public.profiles`, `public.goals`, `public.missions`, `public.measurements`, and `public.reflections`.
- Existing shop, side-quest, coach, XP, coin, and inventory routes are no longer registered. Their legacy tables are retained for export and historical data preservation; the old catalog seeder is no longer run.
- `POST /api/goals/:id/journey-versions` stores generated content supplied to this backend. This repository has no configured AI provider or credentials, so a caller must generate the content and pass provider/model metadata; generation itself is not performed here.
- The project does not use Supabase Storage or another object store. Evidence metadata and link tables exist in the schema, but private upload/download or signed URL routes require a storage provider and are not implemented in this checkout. Do not put private files in public URLs or base64 fields.
- The API uses server-side owner checks. It does not use Supabase Auth or database RLS; `owners.auth_user_id` is reserved for a future Supabase migration.
- Legacy goals, missions, and reflections are migrated. Old XP/coin ledgers, images embedded in legacy records, assessments, and old quest story structures remain in legacy tables and account exports; they are not converted into Sparks or silently discarded.

## Frontend changes

The frontend must switch to UUID IDs, new request/response fields, the proposed journey approval flow, mission completion/reversal endpoints, and Sparks/level fields. Remove calls to shop, side quests, coach, inventory, stats, XP, and coin endpoints. The frontend source is not present in this checkout, so its compatibility has not been verified here.
