import type { FastifyInstance } from "fastify";
import { authenticate } from "../auth.js";
import { userId } from "../http.js";
import { db } from "../db/database.js";
import { accountRoutes } from "./account.js";
import { lifeosRoutes } from "./lifeos.js";
import { missionRoutes } from "./missions.js";

export async function registerRoutes(app: FastifyInstance) {
  app.get("/health", async () => ({ status: "ok", service: "lifeos-backend" }));

  // Compact home payload for the UUID-based LifeOS model.
  app.get("/api/dashboard", { preHandler: authenticate }, async (request) => {
    const owner = await db.get("SELECT o.id,o.display_name,p.avatar_url,p.timezone FROM lifeos.owners o LEFT JOIN lifeos.profiles p ON p.owner_id=o.id WHERE o.legacy_user_id=?", userId(request)) as { id: string; display_name: string | null; avatar_url: string | null; timezone: string | null };
    const [goal, sparks, level] = await Promise.all([
      db.get("SELECT id,title,status,current_journey_version_id FROM lifeos.goals WHERE owner_id=? AND status='active' ORDER BY created_at DESC LIMIT 1", owner.id),
      db.get("SELECT COALESCE(SUM(amount),0)::int AS total FROM lifeos.sparks_transactions WHERE owner_id=?", owner.id) as Promise<{ total: number }>,
      db.get("SELECT level,title FROM lifeos.level_definitions WHERE required_sparks <= (SELECT COALESCE(SUM(amount),0) FROM lifeos.sparks_transactions WHERE owner_id=?) ORDER BY level DESC LIMIT 1", owner.id),
    ]);
    return { owner: { id: owner.id, displayName: owner.display_name, avatarUrl: owner.avatar_url, timezone: owner.timezone }, goal, sparks: sparks.total, level: level ?? { level: 1, title: "Beginner" } };
  });

  await app.register(lifeosRoutes);
  await app.register(missionRoutes);
  await app.register(accountRoutes);
}
