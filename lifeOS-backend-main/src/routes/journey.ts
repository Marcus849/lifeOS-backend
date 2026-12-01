import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { idParam, parseBody, toIso, userId } from "../http.js";
import { CHAPTER_CHALLENGE_REWARD, QUEST_REWARD, awardRewards, recordActivity } from "../services/progression.js";
import { CHAPTER_CHALLENGE, buildQuestPlan, goalStatement } from "../services/questPlan.js";

export const MAX_ACTIVE_GOALS = 5;

const onboardingSchema = z.object({
  goal: z.string().trim().min(1).max(300),
  startingPoint: z.string().trim().min(1).max(1000),
  obstacle: z.string().trim().min(1).max(1000),
  constraints: z.string().trim().max(1000).optional(),
});
const goalUpdateSchema = z.object({ status: z.enum(["active", "completed", "abandoned"]) });

const onboardingQuestions = [
  ["What is your goal?", "goal"],
  ["Where are you currently?", "startingPoint"],
  ["What is stopping you?", "obstacle"],
] as const;

type QuestRow = { id: number; title: string; focus_label: string; focus: string; reason: string; sequence: number; is_boss: number; status: string; xp_reward: number; gold_reward: number; completed_at: string | null };

function questState(status: string) { return status === "completed" ? "done" : status === "available" ? "current" : "locked"; }

export async function buildJourney(user: number, goalId?: number) {
  const goal = (goalId
    ? await db.get("SELECT id, title, description, status, created_at FROM goals WHERE id = ? AND user_id = ?", goalId, user)
    : await db.get("SELECT id, title, description, status, created_at FROM goals WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC LIMIT 1", user)
  ) as { id: number; title: string; description: string | null; status: string; created_at: string } | undefined;
  if (!goal) return null;
  const chapter = await db.get("SELECT c.id, c.title, c.chapter_order AS number, c.status, c.completed_at FROM chapters c JOIN stories s ON s.id = c.story_id WHERE s.goal_id = ? AND s.user_id = ? ORDER BY CASE c.status WHEN 'active' THEN 0 ELSE 1 END, c.chapter_order DESC LIMIT 1", goal.id, user) as { id: number; title: string; number: number; status: string; completed_at: string | null } | undefined;
  if (!chapter) return null;
  const rows = await db.all("SELECT id, title, focus_label, focus, reason, sequence, is_boss, status, xp_reward, gold_reward, completed_at FROM objectives WHERE chapter_id = ? AND user_id = ? AND type = 'quest' ORDER BY sequence", chapter.id, user) as QuestRow[];
  const quests = rows.map((row) => ({
    id: row.id,
    title: row.title,
    focusLabel: row.focus_label,
    focus: row.focus,
    reason: row.reason,
    isBoss: Boolean(row.is_boss),
    state: questState(row.status),
    xpReward: row.xp_reward,
    goldReward: row.gold_reward,
    completedAt: toIso(row.completed_at),
  }));
  const completed = quests.filter((quest) => quest.state === "done").length;
  return {
    goal: { id: goal.id, title: goal.title, statement: goal.description, status: goal.status, createdAt: toIso(goal.created_at) },
    chapter: { id: chapter.id, number: chapter.number, title: chapter.title, status: chapter.status, completedAt: toIso(chapter.completed_at) },
    progressPercent: quests.length ? Math.round((completed / quests.length) * 100) : 0,
    currentQuestId: quests.find((quest) => quest.state === "current")?.id ?? null,
    quests,
    completionHistory: quests
      .filter((quest) => quest.completedAt)
      .map((quest) => ({ title: quest.title, completedAt: quest.completedAt, kind: quest.isBoss ? "chapter" : "quest" })),
  };
}

export async function journeyRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // Goal setup flow: "I will <goal>. Right now I <starting point>, but I <obstacle>."
  app.post("/api/onboarding", async (request, reply) => {
    const body = parseBody(onboardingSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const plan = buildQuestPlan(body);
    const goalId = await db.transaction(async () => {
      // Lock the user row so two simultaneous goal setups can't both pass the limit check.
      await db.run("SELECT 1 FROM users WHERE id = ? FOR UPDATE", user);
      const active = await db.get("SELECT COUNT(*) AS count FROM goals WHERE user_id = ? AND status = 'active'", user) as { count: number };
      if (active.count >= MAX_ACTIVE_GOALS) return null;
      const goalId = await db.insert("INSERT INTO goals (user_id, title, description, category) VALUES (?, ?, ?, 'personal')", user, plan.goalTitle, goalStatement(body.goal, body.startingPoint, body.obstacle));
      const assessmentId = await db.insert("INSERT INTO assessments (user_id, goal_id, assessment_type, status, completed_at) VALUES (?, ?, 'goal_setup', 'completed', CURRENT_TIMESTAMP)", user, goalId);
      for (const [index, [question, key]] of onboardingQuestions.entries()) {
        const questionId = await db.insert("INSERT INTO assessment_questions (assessment_id, question_text, question_order) VALUES (?, ?, ?)", assessmentId, question, index + 1);
        await db.run("INSERT INTO assessment_answers (assessment_id, question_id, answer) VALUES (?, ?, ?)", assessmentId, questionId, body[key]);
      }
      const blueprintId = await db.insert("INSERT INTO advisor_blueprints (user_id, assessment_id, goal_id, destination, baseline, bottleneck, constraints, first_objective, quest_strategy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        user, assessmentId, goalId, plan.goalTitle, body.startingPoint, body.obstacle, body.constraints ?? null, plan.steps[0].title, "Name the friction, take one practical step, then notice what changed.");
      const storyId = await db.insert("INSERT INTO stories (user_id, goal_id, blueprint_id, title, description) VALUES (?, ?, ?, ?, ?)", user, goalId, blueprintId, `The path to ${plan.goalTitle}`, goalStatement(body.goal, body.startingPoint, body.obstacle));
      const chapterId = await db.insert("INSERT INTO chapters (story_id, title, chapter_order) VALUES (?, ?, ?)", storyId, plan.chapterTitle, plan.chapterNumber);
      const insertQuest = "INSERT INTO objectives (user_id, type, chapter_id, title, focus_label, focus, reason, sequence, is_boss, xp_reward, gold_reward, status) VALUES (?, 'quest', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
      for (const [index, step] of plan.steps.entries()) {
        await db.run(insertQuest, user, chapterId, step.title, step.focusLabel, step.focus, step.reason, index + 1, 0, QUEST_REWARD.xp, QUEST_REWARD.gold, index === 0 ? "available" : "locked");
      }
      await db.run(insertQuest, user, chapterId, CHAPTER_CHALLENGE.title, CHAPTER_CHALLENGE.focusLabel, plan.goalTitle, CHAPTER_CHALLENGE.reason, plan.steps.length + 1, 1, CHAPTER_CHALLENGE_REWARD.xp, CHAPTER_CHALLENGE_REWARD.gold, "locked");
      return goalId;
    });
    if (!goalId) return reply.code(409).send({ error: `you can work on at most ${MAX_ACTIVE_GOALS} goals at once; complete or abandon one first` });
    return reply.code(201).send(await buildJourney(user, goalId));
  });

  app.get("/api/journey", async (request, reply) => {
    const goalId = Number((request.query as { goalId?: string }).goalId) || undefined;
    const journey = await buildJourney(userId(request), goalId);
    if (!journey) return reply.code(404).send({ error: "no active goal yet; create one with POST /api/onboarding" });
    return journey;
  });

  // Quests unlock one at a time; the chapter challenge (is_boss) unlocks after the last quest.
  app.post("/api/journey/quests/:id/complete", async (request, reply) => {
    const user = userId(request);
    const questId = idParam(request);
    const quest = questId ? await db.get("SELECT id, chapter_id, title, sequence, is_boss, status, xp_reward, gold_reward FROM objectives WHERE id = ? AND user_id = ? AND type = 'quest'", questId, user) as { id: number; chapter_id: number; title: string; sequence: number; is_boss: number; status: string; xp_reward: number; gold_reward: number } | undefined : undefined;
    if (!quest) return reply.code(404).send({ error: "quest not found" });
    if (quest.status === "completed") return reply.code(409).send({ error: "quest already completed" });
    if (quest.status !== "available") return reply.code(409).send({ error: "complete the earlier quests to unlock this step" });
    const rewards = await db.transaction(async () => {
      // The status guard stops a double submit from awarding the quest twice.
      if (!await db.run("UPDATE objectives SET status = 'completed', current_value = target_value, completed_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'available'", quest.id)) return null;
      await db.run("UPDATE objectives SET status = 'available' WHERE chapter_id = ? AND user_id = ? AND sequence = ? AND status = 'locked'", quest.chapter_id, user, quest.sequence + 1);
      if (quest.is_boss) await db.run("UPDATE chapters SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?", quest.chapter_id);
      await recordActivity(user);
      return awardRewards(user, quest.xp_reward, quest.gold_reward, quest.is_boss ? "chapter_challenge" : "quest", quest.id);
    });
    if (!rewards) return reply.code(409).send({ error: "quest already completed" });
    const goal = await db.get("SELECT s.goal_id FROM chapters c JOIN stories s ON s.id = c.story_id WHERE c.id = ?", quest.chapter_id) as { goal_id: number };
    return { completed: { id: quest.id, title: quest.title, kind: quest.is_boss ? "chapter" : "quest" }, rewards, journey: await buildJourney(user, goal.goal_id) };
  });

  app.get("/api/goals", async (request) => {
    const rows = await db.all("SELECT id, title, description, category, status, deadline, created_at, completed_at FROM goals WHERE user_id = ? ORDER BY created_at DESC, id DESC", userId(request)) as { id: number; title: string; description: string | null; category: string | null; status: string; deadline: string | null; created_at: string; completed_at: string | null }[];
    return rows.map((row) => ({ id: row.id, title: row.title, statement: row.description, category: row.category, status: row.status, deadline: row.deadline, createdAt: toIso(row.created_at), completedAt: toIso(row.completed_at) }));
  });

  // "Have you achieved your goal?" → completed; or step away from it → abandoned.
  app.patch("/api/goals/:id", async (request, reply) => {
    const body = parseBody(goalUpdateSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const goalId = idParam(request);
    const goal = goalId ? await db.get("SELECT id, status FROM goals WHERE id = ? AND user_id = ?", goalId, user) as { id: number; status: string } | undefined : undefined;
    if (!goal) return reply.code(404).send({ error: "goal not found" });
    const updated = await db.transaction(async () => {
      if (body.status === "active" && goal.status !== "active") {
        await db.run("SELECT 1 FROM users WHERE id = ? FOR UPDATE", user);
        const active = await db.get("SELECT COUNT(*) AS count FROM goals WHERE user_id = ? AND status = 'active'", user) as { count: number };
        if (active.count >= MAX_ACTIVE_GOALS) return false;
      }
      await db.run("UPDATE goals SET status = ?, completed_at = CASE WHEN ?::text = 'completed' THEN CURRENT_TIMESTAMP ELSE NULL END WHERE id = ?", body.status, body.status, goal.id);
      return true;
    });
    if (!updated) return reply.code(409).send({ error: `you can work on at most ${MAX_ACTIVE_GOALS} goals at once` });
    return (await buildJourney(user, goal.id)) ?? { id: goal.id, status: body.status };
  });
}
