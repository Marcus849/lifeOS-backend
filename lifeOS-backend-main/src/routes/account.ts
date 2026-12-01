import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { parseBody, userId } from "../http.js";

const deleteSchema = z.object({ password: z.string().optional() });

// Tables holding per-user rows that belong in a "download my data" export.
const exportTables = ["goals", "assessments", "ai_analyses", "advisor_blueprints", "stories", "objectives", "tasks", "task_completions", "proof_submissions", "task_feedback", "measurements", "missions", "records", "reflections", "player_progress", "player_wallet", "user_stats", "player_resources", "user_settings", "user_inventory", "user_abilities", "ability_slots", "inventory_slots", "favorites", "active_abilities", "active_item_effects", "item_usage", "user_side_quests", "streaks", "xp_transactions", "gold_transactions", "stat_transactions", "hp_transactions", "notifications", "conversations", "boss_battle_attempts"];

export async function accountRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/account/export", async (request, reply) => {
    const user = userId(request);
    const owner = await db.get("SELECT id FROM lifeos.owners WHERE legacy_user_id=?", user) as { id: string } | undefined;
    const data: Record<string, unknown> = { exportedAt: new Date().toISOString(), legacyAccount: await db.get("SELECT id,username,email,account_status,created_at FROM users WHERE id=?", user), legacyProfile: await db.get("SELECT * FROM profiles WHERE user_id=?", user) };
    for (const table of exportTables) data[table] = await db.all(`SELECT * FROM ${table} WHERE user_id = ?`, user);
    data.legacyAssessmentQuestions = await db.all("SELECT q.* FROM assessment_questions q JOIN assessments a ON a.id=q.assessment_id WHERE a.user_id=?", user);
    data.legacyAssessmentAnswers = await db.all("SELECT a.* FROM assessment_answers a JOIN assessments x ON x.id=a.assessment_id WHERE x.user_id=?", user);
    data.legacyPathStages = await db.all("SELECT s.* FROM path_stages s JOIN advisor_blueprints b ON b.id=s.blueprint_id WHERE b.user_id=?", user);
    data.legacyMilestones = await db.all("SELECT m.* FROM milestones m JOIN goals g ON g.id=m.goal_id WHERE g.user_id=?", user);
    data.legacyChapters = await db.all("SELECT c.* FROM chapters c JOIN stories s ON s.id=c.story_id WHERE s.user_id=?", user);
    data.legacyBossBattles = await db.all("SELECT b.* FROM boss_battles b JOIN objectives o ON o.id=b.objective_id WHERE o.user_id=?", user);
    data.legacyMissionChecklistItems = await db.all("SELECT c.* FROM mission_checklist_items c JOIN missions m ON m.id=c.mission_id WHERE m.user_id=?", user);
    data.legacyCoachMessages = await db.all("SELECT m.role,m.content,m.created_at FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.user_id=? ORDER BY m.id", user);
    if (owner) {
      const result: Record<string, unknown> = {};
      for (const table of ["owners","profiles","user_preferences","onboarding_responses","goals","ai_generation_runs","missions","measurement_categories","measurements","reflections","memories","achievements","evidence_files","journey_events","progress_snapshots","sparks_transactions","tutorial_progress","spark_reward_rules"]) result[table] = await db.all(`SELECT * FROM lifeos.${table} WHERE ${table === "owners" ? "id" : "owner_id"}=?`, owner.id);
      result.mainQuests = await db.all("SELECT q.* FROM lifeos.main_quests q JOIN lifeos.goals g ON g.id=q.goal_id WHERE g.owner_id=?", owner.id);
      result.mainQuestCompletions = await db.all("SELECT c.* FROM lifeos.main_quest_completions c JOIN lifeos.main_quests q ON q.id=c.main_quest_id JOIN lifeos.goals g ON g.id=q.goal_id WHERE g.owner_id=?", owner.id);
      result.journeyVersions = await db.all("SELECT v.* FROM lifeos.journey_versions v JOIN lifeos.goals g ON g.id=v.goal_id WHERE g.owner_id=?", owner.id);
      result.journeyChapters = await db.all("SELECT c.* FROM lifeos.journey_chapters c JOIN lifeos.goals g ON g.id=c.goal_id WHERE g.owner_id=?", owner.id);
      result.journeyMilestones = await db.all("SELECT m.* FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id JOIN lifeos.goals g ON g.id=c.goal_id WHERE g.owner_id=?", owner.id);
      result.missionCompletions = await db.all("SELECT c.* FROM lifeos.mission_completions c JOIN lifeos.missions m ON m.id=c.mission_id WHERE m.owner_id=?", owner.id);
      result.measurementReadings = await db.all("SELECT r.* FROM lifeos.measurement_readings r JOIN lifeos.measurements m ON m.id=r.measurement_id WHERE m.owner_id=?", owner.id);
      result.evidenceLinks = await db.all("SELECT l.* FROM lifeos.evidence_links l JOIN lifeos.evidence_files f ON f.id=l.evidence_file_id WHERE f.owner_id=?", owner.id);
      data.lifeos = result;
    }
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
      const owner = await db.get("SELECT id FROM lifeos.owners WHERE legacy_user_id=?", user) as { id: string } | undefined;
      if (owner) {
        // Remove immutable reward rows before their protected completion sources.
        await db.run("DELETE FROM lifeos.sparks_transactions WHERE owner_id=?", owner.id);
        await db.run("DELETE FROM lifeos.mission_completions WHERE mission_id IN (SELECT id FROM lifeos.missions WHERE owner_id=?)", owner.id);
        await db.run("DELETE FROM lifeos.main_quest_completions WHERE main_quest_id IN (SELECT id FROM lifeos.main_quests WHERE goal_id IN (SELECT id FROM lifeos.goals WHERE owner_id=?))", owner.id);
        await db.run("DELETE FROM lifeos.missions WHERE owner_id=?", owner.id);
        await db.run("DELETE FROM lifeos.measurements WHERE owner_id=?", owner.id);
        await db.run("DELETE FROM lifeos.measurement_categories WHERE owner_id=?", owner.id);
        await db.run("DELETE FROM lifeos.evidence_links WHERE evidence_file_id IN (SELECT id FROM lifeos.evidence_files WHERE owner_id=?)", owner.id);
        await db.run("DELETE FROM lifeos.owners WHERE id=?", owner.id);
      }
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
