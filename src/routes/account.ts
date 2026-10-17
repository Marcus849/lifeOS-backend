import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { parseBody, userId } from "../http.js";
import { buildProfile } from "./profile.js";

const deleteSchema = z.object({ password: z.string().optional() });

// Tables holding per-user rows that belong in a "download my data" export.
const exportTables = ["goals", "assessments", "advisor_blueprints", "stories", "objectives", "missions", "records", "reflections", "user_settings", "user_inventory", "user_abilities", "user_side_quests", "streaks", "xp_transactions", "gold_transactions", "stat_transactions", "notifications"];

export async function accountRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/account/export", async (request, reply) => {
    const user = userId(request);
    const data: Record<string, unknown> = { exportedAt: new Date().toISOString(), profile: await buildProfile(user) };
    for (const table of exportTables) data[table] = await db.all(`SELECT * FROM ${table} WHERE user_id = ?`, user);
    data.missionChecklistItems = await db.all("SELECT c.* FROM mission_checklist_items c JOIN missions m ON m.id = c.mission_id WHERE m.user_id = ?", user);
    data.coachMessages = await db.all("SELECT m.role, m.content, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = ? ORDER BY m.id", user);
    return reply.header("Content-Disposition", 'attachment; filename="lifeos-export.json"').send(data);
  });

  // Permanently deletes the account and everything attached to it. Registered accounts must confirm their password.
  app.delete("/api/account", async (request, reply) => {
    const body = parseBody(deleteSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const account = await db.get("SELECT password_hash, account_status FROM users WHERE id = ?", user) as { password_hash: string; account_status: string };
    if (account.account_status !== "guest" && !(body.password && await bcrypt.compare(body.password, account.password_hash))) {
      return reply.code(403).send({ error: "confirm your password to delete this account" });
    }
    await db.transaction(async () => {
      // Rows that reference other user-owned rows without ON DELETE CASCADE must go first.
      await db.run("DELETE FROM ai_analyses WHERE user_id = ?", user);
      await db.run("DELETE FROM measurements WHERE user_id = ?", user);
      await db.run("DELETE FROM stories WHERE user_id = ?", user);
      await db.run("DELETE FROM advisor_blueprints WHERE user_id = ?", user);
      await db.run("DELETE FROM users WHERE id = ?", user);
    });
    return reply.code(204).send();
  });
}
