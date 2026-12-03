import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { idParam, parseBody, toIso, todayUtc, userId } from "../http.js";
import { MISSION_REWARDS } from "../services/progression.js";
import { MISSION_RANKS, MISSION_TYPES, type MissionType } from "../types.js";

const DEFAULT_CATEGORY: Record<MissionType, string> = { Task: "ACADEMIC", Habit: "LIFE", Daily: "HEALTH" };
const STARTER_MISSIONS: Array<{ title: string; type: MissionType; rank: keyof typeof MISSION_REWARDS }> = [
  { title: "MATH HOMEWORK", type: "Task", rank: "B" },
  { title: "TAKE OUT TRASH", type: "Habit", rank: "F" },
  { title: "COLD SHOWER", type: "Daily", rank: "A" },
  { title: "RETURN LIBRARY BOOK", type: "Task", rank: "A" },
  { title: "GET A+ ON TEST", type: "Task", rank: "SSS" },
];

const checklistItem = z.object({ text: z.string().trim().min(1).max(200), completed: z.boolean().optional() });
const missionFields = {
  title: z.string().trim().min(1).max(120),
  notes: z.string().max(2000).optional(),
  type: z.enum(MISSION_TYPES),
  category: z.string().trim().min(1).max(40).optional(),
  rank: z.enum(MISSION_RANKS),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").nullable().optional(),
  checklist: z.array(checklistItem).max(50).optional(),
};
const createSchema = z.object({ ...missionFields, rank: missionFields.rank.default("B") });
const updateSchema = z.object(missionFields).partial();
const completionSchema = z.object({ completed: z.boolean() });
const checklistUpdateSchema = z.object({ text: checklistItem.shape.text.optional(), completed: z.boolean().optional() });

type MissionRow = { id: number; title: string; notes: string | null; mission_type: MissionType; category: string; rank: keyof typeof MISSION_REWARDS; due_date: string | null; completed_at: string | null; rewarded_xp: number; rewarded_gold: number; created_at: string; updated_at: string };

// Dailies count as done only on the UTC day they were completed; Tasks and Habits stay done until undone.
function isCompleted(row: MissionRow) {
  if (!row.completed_at) return false;
  return row.mission_type !== "Daily" || row.completed_at.slice(0, 10) === todayUtc();
}

async function serialize(row: MissionRow) {
  const checklist = await db.all("SELECT id, text, completed FROM mission_checklist_items WHERE mission_id = ? ORDER BY item_order, id", row.id) as { id: number; text: string; completed: number }[];
  return {
    id: row.id,
    title: row.title,
    notes: row.notes ?? "",
    type: row.mission_type,
    status: row.mission_type,
    category: row.category,
    rank: row.rank,
    dueDate: row.due_date,
    completed: isCompleted(row),
    completedAt: toIso(row.completed_at),
    xpReward: MISSION_REWARDS[row.rank].xp,
    goldReward: MISSION_REWARDS[row.rank].gold,
    checklist: checklist.map((item) => ({ id: item.id, text: item.text, completed: Boolean(item.completed) })),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function findMission(user: number, missionId: number | null, forUpdate = false) {
  return missionId ? await db.get(`SELECT * FROM missions WHERE id = ? AND user_id = ?${forUpdate ? " FOR UPDATE" : ""}`, missionId, user) as MissionRow | undefined : undefined;
}

async function replaceChecklist(missionId: number, items: z.infer<typeof checklistItem>[]) {
  await db.run("DELETE FROM mission_checklist_items WHERE mission_id = ?", missionId);
  for (const [index, item] of items.entries()) {
    await db.run("INSERT INTO mission_checklist_items (mission_id, text, completed, item_order) VALUES (?, ?, ?, ?)", missionId, item.text, item.completed ? 1 : 0, index + 1);
  }
}

export async function missionRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/user-missions", async (request) => {
    const user = userId(request);
    await db.transaction(async () => {
      const initialized = await db.get("INSERT INTO user_mission_state (user_id, defaults_seeded) VALUES (?, TRUE) ON CONFLICT (user_id) DO NOTHING RETURNING user_id", user);
      if (!initialized) return;
      for (const mission of STARTER_MISSIONS) {
        await db.run("INSERT INTO missions (user_id, title, mission_type, category, rank) VALUES (?, ?, ?, ?, ?)", user, mission.title, mission.type, DEFAULT_CATEGORY[mission.type], mission.rank);
      }
    });
    const rows = await db.all("SELECT * FROM missions WHERE user_id = ? ORDER BY id", user) as MissionRow[];
    const missions = await Promise.all(rows.map(serialize));
    // Open missions first, completed ones sink to the bottom (as the missions screen does).
    return [...missions.filter((mission) => !mission.completed), ...missions.filter((mission) => mission.completed)];
  });

  app.post("/api/user-missions", async (request, reply) => {
    const body = parseBody(createSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const id = await db.transaction(async () => {
      const missionId = await db.insert("INSERT INTO missions (user_id, title, notes, mission_type, category, rank, due_date) VALUES (?, ?, ?, ?, ?, ?, ?)",
        user, body.title, body.notes ?? null, body.type, body.category ?? DEFAULT_CATEGORY[body.type], body.rank, body.type === "Task" ? body.dueDate ?? null : null);
      await replaceChecklist(missionId, body.checklist ?? []);
      return missionId;
    });
    return reply.code(201).send(await serialize((await findMission(user, id))!));
  });

  app.patch("/api/user-missions/:id", async (request, reply) => {
    const body = parseBody(updateSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const mission = await findMission(user, idParam(request));
    if (!mission) return reply.code(404).send({ error: "mission not found" });
    const type = body.type ?? mission.mission_type;
    const dueDate = type !== "Task" ? null : body.dueDate !== undefined ? body.dueDate : mission.due_date;
    await db.transaction(async () => {
      await db.run("UPDATE missions SET title = ?, notes = ?, mission_type = ?, category = ?, rank = ?, due_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        body.title ?? mission.title, body.notes ?? mission.notes, type, body.category ?? mission.category, body.rank ?? mission.rank, dueDate, mission.id);
      if (body.checklist) await replaceChecklist(mission.id, body.checklist);
    });
    return serialize((await findMission(user, mission.id))!);
  });

  app.delete("/api/user-missions/:id", async (request, reply) => {
    const mission = await findMission(userId(request), idParam(request));
    if (!mission) return reply.code(404).send({ error: "mission not found" });
    await db.run("DELETE FROM missions WHERE id = ?", mission.id);
    return reply.code(204).send();
  });

  // Persist completion for the missions screen. Its UI owns the Sparks reward,
  // so this endpoint only records the completion state.
  app.put("/api/user-missions/:id/completion", async (request, reply) => {
    const body = parseBody(completionSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const missionId = idParam(request);
    const mission = await findMission(user, missionId, true);
    if (!mission) return reply.code(404).send({ error: "mission not found" });
    if (isCompleted(mission) === body.completed) {
      return { mission: await serialize(mission) };
    }
    await db.run(
      "UPDATE missions SET completed_at = ?, rewarded_xp = 0, rewarded_gold = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
      body.completed ? new Date().toISOString() : null,
      mission.id,
      user,
    );
    return { mission: await serialize((await findMission(user, missionId))!) };
  });

  app.post("/api/user-missions/:id/checklist", async (request, reply) => {
    const body = parseBody(checklistItem, request, reply);
    if (!body) return;
    const user = userId(request);
    const mission = await findMission(user, idParam(request));
    if (!mission) return reply.code(404).send({ error: "mission not found" });
    await db.run("INSERT INTO mission_checklist_items (mission_id, text, completed, item_order) SELECT ?::integer, ?::text, ?::integer, COALESCE(MAX(item_order), 0) + 1 FROM mission_checklist_items WHERE mission_id = ?", mission.id, body.text, body.completed ? 1 : 0, mission.id);
    return reply.code(201).send(await serialize(mission));
  });

  app.patch("/api/user-missions/:id/checklist/:itemId", async (request, reply) => {
    const body = parseBody(checklistUpdateSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const mission = await findMission(user, idParam(request));
    const itemId = idParam(request, "itemId");
    const item = mission && itemId ? await db.get("SELECT id, text, completed FROM mission_checklist_items WHERE id = ? AND mission_id = ?", itemId, mission.id) as { id: number; text: string; completed: number } | undefined : undefined;
    if (!mission || !item) return reply.code(404).send({ error: "checklist item not found" });
    await db.run("UPDATE mission_checklist_items SET text = ?, completed = ? WHERE id = ?", body.text ?? item.text, body.completed === undefined ? item.completed : body.completed ? 1 : 0, item.id);
    return serialize(mission);
  });

  app.delete("/api/user-missions/:id/checklist/:itemId", async (request, reply) => {
    const user = userId(request);
    const mission = await findMission(user, idParam(request));
    const deleted = mission ? await db.run("DELETE FROM mission_checklist_items WHERE id = ? AND mission_id = ?", idParam(request, "itemId"), mission.id) : 0;
    if (!mission || !deleted) return reply.code(404).send({ error: "checklist item not found" });
    return serialize(mission);
  });
}
