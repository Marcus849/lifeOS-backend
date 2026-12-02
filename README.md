# LifeOS Backend

A standalone Fastify + PostgreSQL API for LifeOS (the hosted database is on Neon).

## Requirements

- Node.js 20+
- npm 10+ (pnpm also works)
- A PostgreSQL database, e.g. a free [Neon](https://neon.tech) project

## Start independently

```bash
cp .env.example .env   # then set DATABASE_URL to your Postgres connection string
npm install
npm run db:init
npm run dev
```

The API listens on `http://localhost:4000` by default. The health check is `GET /health`.

For a production-style run:

```bash
npm run build
npm start
```

The API connects to the Postgres database in `DATABASE_URL`. Starting the server or running `npm run db:init` creates any missing tables and seeds the catalog (levels, titles, classes, abilities, shop items, side quests). `npm run db:reset` drops every table in the database's `public` schema, including all user data, and starts fresh. `DATABASE_POOL_SIZE` (default 10) caps the number of connections.

## Deployment

The frontend is a static site on Netlify (`https://lifeos5123.netlify.app`), so the API runs on a separate host that supports a long-running Node server (e.g. Render, Railway or Fly.io). Data lives in Postgres, so the host doesn't need a persistent disk.

On the host, set:

- `JWT_SECRET` – a long random string
- `DATABASE_URL` – the Postgres connection string (for Neon, use the pooled connection string)
- `CORS_ORIGIN=https://lifeos5123.netlify.app` – comma-separate extra origins (e.g. `,http://localhost:8443`) as needed
- `HOST=0.0.0.0`, and `PORT` if the host doesn't set it

Build with `npm install && npm run build`, start with `npm start`. The frontend then calls the API at the host's URL (e.g. via a `VITE_API_URL` environment variable in Netlify).

## Accounts

Send `Authorization: Bearer <token>` to every `/api` route except the auth routes below.

- `POST /api/auth/guest` – start as a guest immediately (`{ displayName? }`)
- `POST /api/auth/upgrade` – turn the current guest into a full account, keeping all progress (`{ email, password, username? }`)
- `POST /api/auth/register` – `{ email, password, username?, displayName? }`
- `POST /api/auth/login` – `{ email, password }`
- `GET /api/auth/me`
- `PATCH /api/auth/account` – change email or password (`{ currentPassword, email?, newPassword? }`)
- `GET /api/account/export` – download all of the user's data as JSON
- `DELETE /api/account` – permanently delete the account (`{ password }`, not needed for guests)

## Goal and quest journey (Home)

- `POST /api/onboarding` – goal setup: `{ goal, startingPoint, obstacle, constraints? }`. Creates the goal, chapter 1 ("Find the Opportunity"), six quests and the chapter challenge, and returns the journey. Accounts can have any number of goals.
- `GET /api/journey?goalId=` – goal, chapter, `progressPercent`, quests (`state`: `done` | `current` | `locked`) and `completionHistory` (`kind`: `quest` | `chapter`). Defaults to the most recent active goal.
- `POST /api/journey/quests/:id/complete` – quests unlock in order; the chapter challenge unlocks after the sixth quest.
- `GET /api/goals`, `PATCH /api/goals/:id` – `{ status: "active" | "completed" | "abandoned" }`
- `GET /api/dashboard` – profile summary plus the current journey (`null` before goal setup)

## Missions

- `GET /api/missions`, `POST /api/missions`, `PATCH /api/missions/:id`, `DELETE /api/missions/:id`
  - `{ title, type: "Task" | "Habit" | "Daily", rank: "F" | "D" | "C" | "B" | "A" | "S" | "SSS", notes?, category?, dueDate? (YYYY-MM-DD, Tasks only), checklist?: [{ text, completed? }] }`
- `PUT /api/missions/:id/completion` – `{ completed: boolean }`. Awards XP and coins by rank; undoing reverses them. Dailies reset each UTC day.
- `POST /api/missions/:id/checklist`, `PATCH|DELETE /api/missions/:id/checklist/:itemId`

## Records and reflections

- `GET /api/records` – `{ signupDate, records }`
- `POST /api/records` – `{ date, title, mode: "TEXT" | "IMAGE", description? (required for TEXT), image? (required for IMAGE), icon? }`
- `DELETE /api/records/:id`
- `GET /api/reflections`, `POST /api/reflections`, `PATCH /api/reflections/:id`, `DELETE /api/reflections/:id`
  - `{ kind: "reflection" | "evidence", title, body, prompt?, relatedQuest? }`
- `GET /api/reflections/prompts`

Images are sent as base64 `data:image/...` URLs (or http(s) URLs), up to `BODY_LIMIT_MB` per request.

## Shop

- `GET /api/shop` – coin balance and the `FEATURED`, `ALL`, `ITEMS`, `ARMOR` and `PERSONAL` sections
- `POST /api/shop/items` – create a personal reward item (`{ name, description, price, image? }`)
- `DELETE /api/shop/items/:id` – remove one of your personal items
- `POST /api/shop/items/:id/purchase` – `{ quantity? }`; returns `402` if you don't have enough coins

## Profile and settings

- `GET /api/profile` – name, picture, level/XP/rank, coins, HP/MP, title, class, streak, stats, growth points, ability and inventory slots, favorites
- `PATCH /api/profile` – `{ displayName?, profileImage?, titleId?, classId? }`
- `GET /api/profile/catalog` – titles, classes, abilities, and owned inventory
- `POST /api/profile/stats/:stat` – spend growth points on `mind`, `body`, `will`, `spirit` or `influence` (`{ amount? }`)
- `PUT /api/profile/ability-slots/:slot` (0–2), `PUT /api/profile/inventory-slots/:slot` (0–4) – `{ id | null }`; inventory slots need an owned item
- `PUT /api/profile/favorites` – `{ type: "ability" | "item", id, favorite }`
- `GET /api/settings`, `PATCH /api/settings` – font, language, timeZone, soundEnabled, notificationsEnabled, dailyReminder, reducedMotion

## AI coach and side quests

- `GET /api/coach/messages`, `POST /api/coach/messages` (`{ text }`), `DELETE /api/coach/messages`. Replies are rule-based for now; `coachReply` in `src/routes/coach.ts` is where to plug in an AI service.
- `GET /api/side-quests`, `POST /api/side-quests/:slug/accept`, `POST /api/side-quests/:slug/complete` (`{ response }`)

## Progression

Quests award 100 XP / 40 coins, the chapter challenge 300 XP / 150 coins, side quests their listed XP, and missions scale with rank (F: 10 XP / 5 coins up to SSS: 150 XP / 60 coins). Level thresholds live in the `levels` table, and each level-up grants growth points. Any completion counts toward the daily streak.

## Code layout

- `src/server.ts` – Fastify setup
- `src/auth.ts` – accounts and the `authenticate` hook
- `src/routes/` – one module per screen (journey, missions, records, shop, profile, coach, side quests, account)
- `src/services/progression.ts` – XP, coins, level-ups, streaks, new-user setup
- `src/services/questPlan.ts` – builds the quest path from the goal-setup answers (mirrors the frontend's `getQuestData`)
- `src/db/` – schema, column migrations and catalog seed data
