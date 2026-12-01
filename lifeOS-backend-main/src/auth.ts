import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { z } from "zod";
import { db } from "./db/database.js";
import { parseBody, toIso, userId } from "./http.js";
import { provisionUser } from "./services/progression.js";

type UserRow = { id: number; username: string; email: string; account_status: string; created_at: string };

const username = z.string().min(3).max(30).regex(/^[a-zA-Z0-9_-]+$/);
const displayName = z.string().trim().min(1).max(25);
const password = z.string().min(8).max(200);
const registerSchema = z.object({ email: z.email(), password, username: username.optional(), displayName: displayName.optional() });
const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });
const guestSchema = z.object({ displayName: displayName.optional() });
const upgradeSchema = z.object({ email: z.email(), password, username: username.optional() });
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
    return { user: publicUser(user), token: issueToken(app, user) };
  });

  app.get("/api/auth/me", { preHandler: authenticate }, async (request) => {
    return { user: publicUser(await db.get(selectUser, userId(request)) as UserRow) };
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
