import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { idParam, imageSource, parseBody, toIso, userId } from "../http.js";

export const REFLECTION_PROMPTS = [
  "What did I learn?",
  "What challenged me, and how did I respond?",
  "What am I proud of?",
  "What could I do differently next time?",
  "What evidence shows that I've grown?",
];

const recordSchema = z.object({
  date: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(4000).optional(),
  icon: z.string().min(1).max(16).default("⭐"),
  mode: z.enum(["TEXT", "IMAGE"]),
  image: imageSource.optional(),
}).refine((record) => record.mode !== "TEXT" || record.description, { message: "text records need a description", path: ["description"] })
  .refine((record) => record.mode !== "IMAGE" || record.image, { message: "image records need an image", path: ["image"] });

const reflectionFields = {
  kind: z.enum(["reflection", "evidence"]),
  title: z.string().trim().min(1).max(90),
  body: z.string().trim().min(1).max(3000),
  prompt: z.string().max(200),
  relatedQuest: z.string().max(300),
};
const reflectionCreateSchema = z.object({ ...reflectionFields, prompt: reflectionFields.prompt.default(""), relatedQuest: reflectionFields.relatedQuest.default("") });
const reflectionUpdateSchema = z.object(reflectionFields).partial();

type RecordRow = { id: number; record_date: string; title: string; description: string; icon: string; mode: "TEXT" | "IMAGE"; image_url: string | null; created_at: string };
type ReflectionRow = { id: number; kind: "reflection" | "evidence"; title: string; body: string; prompt: string; related_quest: string; created_at: string; updated_at: string };

function serializeRecord(row: RecordRow) {
  return { id: row.id, date: row.record_date, createdAt: toIso(row.created_at), title: row.title, description: row.description, icon: row.icon, mode: row.mode, image: row.image_url ?? undefined };
}

function serializeReflection(row: ReflectionRow) {
  return { id: row.id, kind: row.kind, title: row.title, body: row.body, prompt: row.prompt, relatedQuest: row.related_quest, createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at) };
}

export async function recordRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/records", async (request) => {
    const user = userId(request);
    const signup = await db.get("SELECT created_at FROM users WHERE id = ?", user) as { created_at: string };
    const records = await db.all("SELECT * FROM records WHERE user_id = ? ORDER BY created_at, id", user) as RecordRow[];
    return { signupDate: toIso(signup.created_at), records: records.map(serializeRecord) };
  });

  app.post("/api/records", async (request, reply) => {
    const body = parseBody(recordSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const row = await db.get("INSERT INTO records (user_id, record_date, title, description, icon, mode, image_url) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
      user, body.date, body.title, body.description || "Image record added to the archive.", body.icon, body.mode, body.image ?? null);
    return reply.code(201).send(serializeRecord(row as RecordRow));
  });

  app.delete("/api/records/:id", async (request, reply) => {
    if (!await db.run("DELETE FROM records WHERE id = ? AND user_id = ?", idParam(request), userId(request))) return reply.code(404).send({ error: "record not found" });
    return reply.code(204).send();
  });

  app.get("/api/reflections/prompts", async () => REFLECTION_PROMPTS);

  app.get("/api/reflections", async (request) => {
    const rows = await db.all("SELECT * FROM reflections WHERE user_id = ? ORDER BY created_at DESC, id DESC", userId(request)) as ReflectionRow[];
    return rows.map(serializeReflection);
  });

  app.post("/api/reflections", async (request, reply) => {
    const body = parseBody(reflectionCreateSchema, request, reply);
    if (!body) return;
    const row = await db.get("INSERT INTO reflections (user_id, kind, title, body, prompt, related_quest) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
      userId(request), body.kind, body.title, body.body, body.kind === "reflection" ? body.prompt : "", body.relatedQuest);
    return reply.code(201).send(serializeReflection(row as ReflectionRow));
  });

  app.patch("/api/reflections/:id", async (request, reply) => {
    const body = parseBody(reflectionUpdateSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const id = idParam(request);
    const entry = id ? await db.get("SELECT * FROM reflections WHERE id = ? AND user_id = ?", id, user) as ReflectionRow | undefined : undefined;
    if (!entry) return reply.code(404).send({ error: "reflection not found" });
    const kind = body.kind ?? entry.kind;
    const row = await db.get("UPDATE reflections SET kind = ?, title = ?, body = ?, prompt = ?, related_quest = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING *",
      kind, body.title ?? entry.title, body.body ?? entry.body, kind === "reflection" ? body.prompt ?? entry.prompt : "", body.relatedQuest ?? entry.related_quest, entry.id);
    return serializeReflection(row as ReflectionRow);
  });

  app.delete("/api/reflections/:id", async (request, reply) => {
    if (!await db.run("DELETE FROM reflections WHERE id = ? AND user_id = ?", idParam(request), userId(request))) return reply.code(404).send({ error: "reflection not found" });
    return reply.code(204).send();
  });
}
