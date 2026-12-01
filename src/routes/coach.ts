import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { parseBody, toIso, userId } from "../http.js";

export const COACH_WELCOME = "What's on your mind?\n\nYour advisor can help you understand your goals, work through obstacles, and decide what to do next.";
export const COACH_STARTERS = ["Help me clarify a goal", "I'm feeling stuck", "Help me make a plan", "Review my progress", "I have an idea"];

const messageSchema = z.object({ text: z.string().trim().min(1).max(2000) });

// Rule-based advisor, the same responses as the frontend's offline preview.
// Swap this function for a call to an AI service to enable live responses.
function coachReply(message: string, goal: string) {
  const text = message.toLowerCase();
  if (text.includes("stuck") || text.includes("obstacle")) return "Let's make the friction visible. What is the smallest part of this situation that feels blocked right now?";
  if (text.includes("plan") || text.includes("next")) return `Let's turn ${goal.toLowerCase()} into a next move. What result would you like to have by the end of this week?`;
  if (text.includes("progress") || text.includes("review")) return "A useful review looks for evidence, not judgment. What did you try, what changed, and where did momentum slow down?";
  if (text.includes("idea")) return "Good ideas become useful when they meet a real need. Who would this help, and what is the smallest version you could test?";
  return "I hear you. To understand this properly, what outcome matters most to you, and what is making it difficult today?";
}

async function conversationId(user: number, create: boolean) {
  const existing = await db.get("SELECT id FROM conversations WHERE user_id = ? AND conversation_type = 'coach' ORDER BY id DESC LIMIT 1", user) as { id: number } | undefined;
  if (existing || !create) return existing?.id ?? null;
  return db.insert("INSERT INTO conversations (user_id, conversation_type) VALUES (?, 'coach')", user);
}

async function listMessages(conversation: number | null) {
  if (!conversation) return [{ id: null, role: "coach", text: COACH_WELCOME, createdAt: null }];
  const rows = await db.all("SELECT id, role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id", conversation) as { id: number; role: string; content: string; created_at: string }[];
  return rows.map((row) => ({ id: row.id, role: row.role, text: row.content, createdAt: toIso(row.created_at) }));
}

export async function coachRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/coach/messages", async (request) => {
    return { messages: await listMessages(await conversationId(userId(request), false)), starters: COACH_STARTERS };
  });

  app.post("/api/coach/messages", async (request, reply) => {
    const body = parseBody(messageSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const goal = await db.get("SELECT title FROM goals WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC LIMIT 1", user) as { title: string } | undefined;
    const answer = coachReply(body.text, goal?.title ?? "your current direction");
    const conversation = await db.transaction(async () => {
      const id = (await conversationId(user, true))!;
      const insert = "INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)";
      if (!await db.get("SELECT 1 FROM messages WHERE conversation_id = ?", id)) await db.run(insert, id, "coach", COACH_WELCOME);
      await db.run(insert, id, "user", body.text);
      await db.run(insert, id, "coach", answer);
      await db.run("UPDATE conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", id);
      return id;
    });
    return reply.code(201).send({ messages: (await listMessages(conversation)).slice(-2) });
  });

  app.delete("/api/coach/messages", async (request, reply) => {
    await db.run("DELETE FROM conversations WHERE user_id = ? AND conversation_type = 'coach'", userId(request));
    return reply.code(204).send();
  });
}
