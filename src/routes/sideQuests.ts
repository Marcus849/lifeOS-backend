import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { parseBody, toIso, userId } from "../http.js";
import { awardRewards, recordActivity } from "../services/progression.js";

const completeSchema = z.object({ response: z.string().trim().min(1).max(2000) });

type SideQuestRow = { id: number; slug: string; title: string; description: string; purpose: string; objective: string; time_label: string; difficulty: string; xp_reward: number; category: string; prompt: string; user_status: "active" | "completed" | null; response: string | null; accepted_at: string | null; completed_at: string | null };

const selectQuests = `SELECT q.*, uq.status AS user_status, uq.response, uq.accepted_at, uq.completed_at
  FROM side_quests q LEFT JOIN user_side_quests uq ON uq.side_quest_id = q.id AND uq.user_id = ? WHERE q.status = 'active'`;

// `id` is the slug, matching the ids the frontend's side quest board already uses.
function serialize(row: SideQuestRow) {
  return {
    id: row.slug,
    title: row.title,
    description: row.description,
    purpose: row.purpose,
    objective: row.objective,
    time: row.time_label,
    difficulty: row.difficulty,
    reward: row.xp_reward,
    category: row.category,
    prompt: row.prompt,
    status: row.user_status ?? "available",
    response: row.response,
    acceptedAt: toIso(row.accepted_at),
    completedAt: toIso(row.completed_at),
  };
}

async function findQuest(user: number, slug: string) {
  return await db.get(`${selectQuests} AND q.slug = ?`, user, slug) as SideQuestRow | undefined;
}

export async function sideQuestRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/side-quests", async (request) => {
    return (await db.all(`${selectQuests} ORDER BY q.id`, userId(request)) as SideQuestRow[]).map(serialize);
  });

  app.post("/api/side-quests/:slug/accept", async (request, reply) => {
    const user = userId(request);
    const quest = await findQuest(user, (request.params as { slug: string }).slug);
    if (!quest) return reply.code(404).send({ error: "side quest not found" });
    if (quest.user_status) return reply.code(409).send({ error: `side quest already ${quest.user_status}` });
    if (!await db.run("INSERT INTO user_side_quests (user_id, side_quest_id, status) VALUES (?, ?, 'active') ON CONFLICT DO NOTHING", user, quest.id)) return reply.code(409).send({ error: "side quest already accepted" });
    return serialize((await findQuest(user, quest.slug))!);
  });

  app.post("/api/side-quests/:slug/complete", async (request, reply) => {
    const body = parseBody(completeSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const quest = await findQuest(user, (request.params as { slug: string }).slug);
    if (!quest) return reply.code(404).send({ error: "side quest not found" });
    if (quest.user_status !== "active") return reply.code(409).send({ error: quest.user_status === "completed" ? "side quest already completed" : "accept the side quest first" });
    const rewards = await db.transaction(async () => {
      if (!await db.run("UPDATE user_side_quests SET status = 'completed', response = ?, completed_at = CURRENT_TIMESTAMP WHERE user_id = ? AND side_quest_id = ? AND status = 'active'", body.response, user, quest.id)) return null;
      await recordActivity(user);
      return awardRewards(user, quest.xp_reward, 0, "side_quest", quest.id);
    });
    if (!rewards) return reply.code(409).send({ error: "side quest already completed" });
    return { quest: serialize((await findQuest(user, quest.slug))!), rewards };
  });
}
