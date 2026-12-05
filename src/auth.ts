import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "./db/database.js";
import { parseBody, toIso, userId } from "./http.js";
import { provisionUser } from "./services/progression.js";
import { config } from "./config.js";

type UserRow = { id: number; username: string; email: string; account_status: string; created_at: string };
type GoogleProfile = { id?: string; email?: string; verified_email?: boolean; name?: string };

class GoogleAuthError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const username = z.string().min(3).max(30).regex(/^[a-zA-Z0-9_-]+$/);
const displayName = z.string().trim().min(1).max(25);
const password = z.string().min(8).max(200);
const registerSchema = z.object({ email: z.email(), password, username: username.optional(), displayName: displayName.optional() });
const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });
const guestSchema = z.object({ displayName: displayName.optional() });
const upgradeSchema = z.object({ email: z.email(), password, username: username.optional() });
const googlePasswordIntentSchema = z.object({ state: z.uuid(), password });
const setPasswordSchema = z.object({ password });
const accountUpdateSchema = z.object({ currentPassword: z.string().min(1), email: z.email().optional(), newPassword: password.optional() })
  .refine((body) => body.email || body.newPassword, "email or newPassword is required");

const selectUser = "SELECT id, username, email, account_status, created_at FROM users WHERE id = ?";

function publicUser(user: UserRow) {
  const isGuest = user.account_status === "guest";
  return { id: user.id, username: user.username, email: isGuest ? null : user.email, accountStatus: user.account_status, isGuest, createdAt: toIso(user.created_at) };
}

function issueToken(app: FastifyInstance, user: { id: number; email: string }) {
  return app.jwt.sign({ userId: user.id, email: user.email });
}

async function availableUsername(base: string) {
  const cleaned = base.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "operator";
  const padded = cleaned.length >= 3 ? cleaned : `${cleaned}_op`;
  if (!await db.get("SELECT 1 FROM users WHERE username = ?", padded)) return padded;
  return `${padded}_${crypto.randomBytes(3).toString("hex")}`;
}

// Remove restrictive child rows before the user's LifeOS owner cascades away.
// This must run inside the same transaction as deleting the public user row.
export async function deleteUserOwnedData(userId: number) {
  const owner = await db.get("SELECT id FROM lifeos.owners WHERE legacy_user_id = ?", userId) as { id: string } | undefined;
  if (owner) {
    await db.run("DELETE FROM lifeos.sparks_transactions WHERE owner_id = ?", owner.id);
    await db.run("DELETE FROM lifeos.mission_completions WHERE mission_id IN (SELECT id FROM lifeos.missions WHERE owner_id = ?)", owner.id);
    await db.run("DELETE FROM lifeos.main_quest_completions WHERE main_quest_id IN (SELECT q.id FROM lifeos.main_quests q JOIN lifeos.goals g ON g.id = q.goal_id WHERE g.owner_id = ?)", owner.id);
    await db.run("DELETE FROM lifeos.missions WHERE owner_id = ?", owner.id);
    await db.run("DELETE FROM lifeos.measurements WHERE owner_id = ?", owner.id);
    await db.run("DELETE FROM lifeos.measurement_categories WHERE owner_id = ?", owner.id);
    await db.run("DELETE FROM lifeos.evidence_links WHERE evidence_file_id IN (SELECT id FROM lifeos.evidence_files WHERE owner_id = ?)", owner.id);
    await db.run("DELETE FROM lifeos.owners WHERE id = ?", owner.id);
  }
  await db.run("DELETE FROM ai_analyses WHERE user_id = ?", userId);
  await db.run("DELETE FROM measurements WHERE user_id = ?", userId);
  await db.run("DELETE FROM stories WHERE user_id = ?", userId);
  await db.run("DELETE FROM advisor_blueprints WHERE user_id = ?", userId);
}

async function discardGuestUser(userId: number) {
  return db.transaction(async () => {
    const guest = await db.get("SELECT id FROM users WHERE id = ? AND account_status = 'guest' FOR UPDATE", userId);
    if (!guest) return false;
    await deleteUserOwnedData(userId);
    return Boolean(await db.run("DELETE FROM users WHERE id = ? AND account_status = 'guest'", userId));
  });
}

// Two requests can pass the "already exists" checks at once; the unique index then rejects the second one.
async function uniqueAccount<T>(reply: FastifyReply, work: () => Promise<T>) {
  try {
    return await db.transaction(work);
  } catch (error) {
    if ((error as { code?: string }).code !== "23505") throw error;
    const field = (error as { constraint?: string }).constraint?.includes("username") ? "username" : "email";
    reply.code(409).send({ error: field === "username" ? "That username is taken" : "An account with that email already exists" });
    return undefined;
  }
}

export async function registerAuthRoutes(app: FastifyInstance) {
  app.post("/api/auth/google/password-intent", { preHandler: authenticate }, async (request, reply) => {
    const body = parseBody(googlePasswordIntentSchema, request, reply);
    if (!body) return;
    const id = userId(request);
    const passwordHash = await bcrypt.hash(body.password, 12);
    await db.run("DELETE FROM google_password_intents WHERE created_at < NOW() - INTERVAL '15 minutes'");
    const saved = await db.get(
      "INSERT INTO google_password_intents (state, user_id, password_hash) VALUES (?, ?, ?) ON CONFLICT (state) DO UPDATE SET password_hash = EXCLUDED.password_hash, created_at = CURRENT_TIMESTAMP WHERE google_password_intents.user_id = EXCLUDED.user_id RETURNING state",
      body.state,
      id,
      passwordHash,
    );
    if (!saved) return reply.code(409).send({ error: "This sign-in attempt could not be prepared. Please start again." });
    return { ready: true };
  });

  app.post("/api/auth/google", async (request, reply) => {
    if (!config.googleClientId || !config.googleClientSecret || !config.googleRedirectUri) {
      return reply.code(503).send({ error: "Google sign-in is not configured on the LifeOS backend." });
    }
    const body = parseBody(z.object({ code: z.string().min(1), state: z.string().min(1), redirectUri: z.url().optional() }), request, reply);
    if (!body) return;

    let redirectUri = config.googleRedirectUri;
    if (body.redirectUri && body.redirectUri !== config.googleRedirectUri) {
      const requestOrigin = typeof request.headers.origin === "string" ? request.headers.origin.replace(/\/$/, "") : "";
      const allowedOrigins = Array.isArray(config.corsOrigin) ? config.corsOrigin : [];
      const expectedRedirectUri = requestOrigin ? `${requestOrigin}/auth/google/callback` : "";
      if (!allowedOrigins.includes(requestOrigin) || body.redirectUri !== expectedRedirectUri) {
        return reply.code(400).send({ error: "Google sign-in callback does not match this app origin." });
      }
      redirectUri = body.redirectUri;
    }

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: body.code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    }).catch(() => null);
    const googleTokens = tokenResponse
      ? await tokenResponse.json().catch(() => ({})) as { access_token?: string; error?: string; error_description?: string }
      : {};
    if (!tokenResponse?.ok) {
      const googleError = googleTokens.error || "unknown_error";
      request.log.warn({ googleError, googleErrorDescription: googleTokens.error_description }, "Google rejected the OAuth code exchange");
      const message = googleError === "invalid_client"
        ? "Google rejected the backend OAuth credentials. Make sure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are from the same Web OAuth client."
        : googleError === "invalid_grant"
          ? "Google rejected this authorization code. It may have expired or already been used; confirm the backend callback URI exactly matches Google Cloud and try a fresh sign-in."
          : `Google's code exchange failed (${googleError}). Please check the OAuth client setup and try again.`;
      return reply.code(401).send({ error: message });
    }
    if (!googleTokens.access_token) return reply.code(401).send({ error: "Google did not return an access token." });

    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${googleTokens.access_token}` },
    }).catch(() => null);
    if (!profileResponse?.ok) return reply.code(401).send({ error: "LifeOS could not retrieve your verified Google profile." });
    const profile = await profileResponse.json() as GoogleProfile;
    const email = profile.email?.trim().toLowerCase();
    if (!profile.id || !email || profile.verified_email !== true) {
      return reply.code(403).send({ error: "Google must provide a verified email address to create your LifeOS account." });
    }

    let currentUser: UserRow | undefined;
    const authorization = request.headers.authorization;
    if (authorization) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      if (!match) return reply.code(401).send({ error: "Invalid LifeOS session." });
      try {
        const claims = app.jwt.verify(match[1]) as { userId?: number };
        if (!claims.userId) return reply.code(401).send({ error: "Invalid LifeOS session." });
        currentUser = await db.get(selectUser, claims.userId) as UserRow | undefined;
        if (!currentUser) return reply.code(401).send({ error: "Your current LifeOS guest session has expired. Refresh and try again." });
      } catch {
        return reply.code(401).send({ error: "Your current LifeOS session has expired. Refresh and try again." });
      }
    }
    if (!currentUser) return reply.code(401).send({ error: "Start Google sign-in from LifeOS so your password can be saved securely." });

    try {
      const result = await db.transaction(async () => {
        const passwordIntent = await db.get(
          "SELECT password_hash FROM google_password_intents WHERE state = ? AND user_id = ? AND created_at >= NOW() - INTERVAL '15 minutes' FOR UPDATE",
          body.state,
          currentUser!.id,
        ) as { password_hash: string } | undefined;

        const linked = await db.get(`${selectUser.replace(" WHERE id = ?", " WHERE google_sub = ?")} FOR UPDATE`, profile.id) as UserRow | undefined;
        if (linked) {
          if (passwordIntent) {
            await db.run("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", passwordIntent.password_hash, linked.id);
            await db.run("DELETE FROM google_password_intents WHERE state = ?", body.state);
          }
          let guestDataDiscarded = false;
          if (currentUser && currentUser.id !== linked.id) {
            if (currentUser.account_status === "guest") {
              if (!await discardGuestUser(currentUser.id)) {
                throw new GoogleAuthError(409, "Your guest session changed during sign-in. No account data was deleted; please try again.");
              }
              guestDataDiscarded = true;
            }
          }
          return { user: linked, guestDataDiscarded };
        }

        const emailUser = await db.get("SELECT id, username, email, account_status, created_at FROM users WHERE lower(email) = ? FOR UPDATE", email) as UserRow | undefined;
        if (emailUser) {
          let guestDataDiscarded = false;
          if (currentUser && currentUser.id !== emailUser.id) {
            if (currentUser.account_status === "guest") {
              if (!await discardGuestUser(currentUser.id)) {
                throw new GoogleAuthError(409, "Your guest session changed during sign-in. No account data was deleted; please try again.");
              }
              guestDataDiscarded = true;
            }
          }
          await db.run("UPDATE users SET google_sub = ?, account_status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ?", profile.id, emailUser.id);
          if (passwordIntent) {
            await db.run("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", passwordIntent.password_hash, emailUser.id);
            await db.run("DELETE FROM google_password_intents WHERE state = ?", body.state);
          }
          await db.run("UPDATE lifeos.owners SET is_guest = false, updated_at = CURRENT_TIMESTAMP WHERE legacy_user_id = ?", emailUser.id);
          return { user: await db.get(selectUser, emailUser.id) as UserRow, guestDataDiscarded };
        }

        if (currentUser) {
          if (currentUser.account_status !== "guest") {
            throw new GoogleAuthError(409, "Sign out of LifeOS before linking a different Google account. Your current account is unchanged.");
          }
          const username = await availableUsername(profile.name || email.split("@")[0]);
          await db.run("UPDATE users SET username = ?, email = ?, google_sub = ?, account_status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ?", username, email, profile.id, currentUser.id);
          if (passwordIntent) {
            await db.run("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", passwordIntent.password_hash, currentUser.id);
            await db.run("DELETE FROM google_password_intents WHERE state = ?", body.state);
          }
          await db.run("UPDATE lifeos.owners SET is_guest = false, display_name = CASE WHEN display_name = 'Guest user' THEN ? ELSE display_name END, updated_at = CURRENT_TIMESTAMP WHERE legacy_user_id = ?", (profile.name || username).slice(0, 25), currentUser.id);
          return { user: await db.get(selectUser, currentUser.id) as UserRow, guestDataDiscarded: false };
        }

        const username = await availableUsername(profile.name || email.split("@")[0]);
        const passwordHash = passwordIntent?.password_hash ?? await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);
        const id = await db.insert("INSERT INTO users (username, email, password_hash, google_sub) VALUES (?, ?, ?, ?)", username, email, passwordHash, profile.id);
        if (passwordIntent) await db.run("DELETE FROM google_password_intents WHERE state = ?", body.state);
        await provisionUser(id, (profile.name || username).slice(0, 25));
        return { user: await db.get(selectUser, id) as UserRow, guestDataDiscarded: false };
      });
      return {
        user: publicUser(result.user),
        token: issueToken(app, result.user),
        guestDataDiscarded: result.guestDataDiscarded,
        accountSwitched: Boolean(currentUser && currentUser.id !== result.user.id),
      };
    } catch (error) {
      if (error instanceof GoogleAuthError) return reply.code(error.statusCode).send({ error: error.message });
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: "This Google account is already linked. Please try signing in again." });
      request.log.error({ err: error }, "Google sign-in failed while linking the LifeOS account");
      return reply.code(500).send({ error: "Google verified your account, but LifeOS could not save it. Your existing progress is unchanged. Check the backend terminal for the database error." });
    }
  });

  app.post("/api/auth/register", async (request, reply) => {
    const body = parseBody(registerSchema, request, reply);
    if (!body) return;
    const email = body.email.toLowerCase();
    if (await db.get("SELECT id FROM users WHERE email = ?", email)) return reply.code(409).send({ error: "An account with that email already exists" });
    if (body.username && await db.get("SELECT id FROM users WHERE username = ?", body.username)) return reply.code(409).send({ error: "That username is taken" });
    const passwordHash = await bcrypt.hash(body.password, 12);
    const user = await uniqueAccount(reply, async () => {
      const handle = body.username ?? await availableUsername(email.split("@")[0]);
      const id = await db.insert("INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)", handle, email, passwordHash);
      await provisionUser(id, body.displayName ?? handle);
      return await db.get(selectUser, id) as UserRow;
    });
    if (!user) return;
    return reply.code(201).send({ user: publicUser(user), token: issueToken(app, user) });
  });

  // Guests can use the whole app immediately, then keep their progress by upgrading to a full account.
  app.post("/api/auth/guest", async (request, reply) => {
    const body = parseBody(guestSchema, request, reply);
    if (!body) return;
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 4);
    const user = await db.transaction(async () => {
      const handle = await availableUsername(`guest_${crypto.randomBytes(4).toString("hex")}`);
      const placeholderEmail = `${crypto.randomUUID()}@guest.lifeos.local`;
      const id = await db.insert("INSERT INTO users (username, email, password_hash, account_status) VALUES (?, ?, ?, 'guest')", handle, placeholderEmail, passwordHash);
      await provisionUser(id, body.displayName ?? "Guest user");
      return await db.get(selectUser, id) as UserRow;
    });
    return reply.code(201).send({ user: publicUser(user), token: issueToken(app, user) });
  });

  app.post("/api/auth/login", async (request, reply) => {
    const body = parseBody(loginSchema, request, reply);
    if (!body) return;
    const user = await db.get("SELECT id, username, email, password_hash, account_status, created_at FROM users WHERE email = ? AND account_status <> 'guest'", body.email.toLowerCase()) as (UserRow & { password_hash: string }) | undefined;
    if (!user || !await bcrypt.compare(body.password, user.password_hash)) return reply.code(401).send({ error: "invalid email or password" });

    let currentUser: UserRow | undefined;
    const authorization = request.headers.authorization;
    const match = authorization && /^Bearer\s+(.+)$/i.exec(authorization);
    if (match) {
      try {
        const claims = app.jwt.verify(match[1]) as { userId?: number };
        if (claims.userId) currentUser = await db.get(selectUser, claims.userId) as UserRow | undefined;
      } catch {
        // Allow a valid email/password login even if the previous browser token expired.
      }
    }

    let guestDataDiscarded = false;
    if (currentUser?.id !== user.id && currentUser?.account_status === "guest") {
      guestDataDiscarded = await discardGuestUser(currentUser.id);
    }
    return {
      user: publicUser(user),
      token: issueToken(app, user),
      guestDataDiscarded,
      accountSwitched: Boolean(currentUser && currentUser.id !== user.id),
    };
  });

  app.get("/api/auth/me", { preHandler: authenticate }, async (request) => {
    return { user: publicUser(await db.get(selectUser, userId(request)) as UserRow) };
  });

  app.put("/api/auth/password", { preHandler: authenticate }, async (request, reply) => {
    const body = parseBody(setPasswordSchema, request, reply);
    if (!body) return;
    const id = userId(request);
    const current = await db.get("SELECT account_status FROM users WHERE id = ?", id) as { account_status: string } | undefined;
    if (!current || current.account_status === "guest") return reply.code(409).send({ error: "Create an account before setting a password." });
    const passwordHash = await bcrypt.hash(body.password, 12);
    await db.run("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", passwordHash, id);
    return { saved: true };
  });

  app.post("/api/auth/upgrade", { preHandler: authenticate }, async (request, reply) => {
    const body = parseBody(upgradeSchema, request, reply);
    if (!body) return;
    const id = userId(request);
    const current = await db.get(selectUser, id) as UserRow;
    if (current.account_status !== "guest") return reply.code(409).send({ error: "only guest accounts can be upgraded" });
    const email = body.email.toLowerCase();
    if (await db.get("SELECT id FROM users WHERE email = ? AND id <> ?", email, id)) return reply.code(409).send({ error: "An account with that email already exists" });
    if (body.username && await db.get("SELECT id FROM users WHERE username = ? AND id <> ?", body.username, id)) return reply.code(409).send({ error: "That username is taken" });
    const handle = body.username ?? await availableUsername(email.split("@")[0]);
    const passwordHash = await bcrypt.hash(body.password, 12);
    const user = await uniqueAccount(reply, async () => {
      await db.run("UPDATE users SET username = ?, email = ?, password_hash = ?, account_status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ?", handle, email, passwordHash, id);
      await db.run("UPDATE lifeos.owners SET is_guest=false,updated_at=now() WHERE legacy_user_id=?",id);
      return await db.get(selectUser, id) as UserRow;
    });
    if (!user) return;
    return { user: publicUser(user), token: issueToken(app, user) };
  });

  app.patch("/api/auth/account", { preHandler: authenticate }, async (request, reply) => {
    const body = parseBody(accountUpdateSchema, request, reply);
    if (!body) return;
    const id = userId(request);
    const current = await db.get("SELECT password_hash, account_status FROM users WHERE id = ?", id) as { password_hash: string; account_status: string };
    if (current.account_status === "guest") return reply.code(409).send({ error: "create an account first with /api/auth/upgrade" });
    if (!await bcrypt.compare(body.currentPassword, current.password_hash)) return reply.code(403).send({ error: "current password is incorrect" });
    if (body.email) {
      const email = body.email.toLowerCase();
      if (await db.get("SELECT id FROM users WHERE email = ? AND id <> ?", email, id)) return reply.code(409).send({ error: "An account with that email already exists" });
      const updated = await uniqueAccount(reply, () => db.run("UPDATE users SET email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", email, id));
      if (updated === undefined) return;
    }
    if (body.newPassword) await db.run("UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", await bcrypt.hash(body.newPassword, 12), id);
    const user = await db.get(selectUser, id) as UserRow;
    return { user: publicUser(user), token: issueToken(app, user) };
  });
}

export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify();
  } catch {
    return reply.code(401).send({ error: "authentication required" });
  }
  if (!await db.get("SELECT 1 FROM users WHERE id = ?", request.user.userId)) return reply.code(401).send({ error: "account no longer exists" });
}
