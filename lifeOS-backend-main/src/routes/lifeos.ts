import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate } from "../auth.js";
import { db } from "../db/database.js";
import { parseBody, userId } from "../http.js";

const goalInput = z.object({ title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), startingPoint: z.string().max(10000).optional(), obstacle: z.string().max(10000).optional(), targetDate: z.iso.date().optional() });
const journeyInput = z.object({ provider: z.string().max(100).optional(), model: z.string().max(100).optional(), promptVersion: z.string().max(50).optional(), changeSummary: z.string().max(4000).optional(), mainQuest: z.object({ title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), instructions: z.string().max(20000).optional() }), chapters: z.array(z.object({ key: z.string().trim().min(1).max(100), title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), instructions: z.string().max(20000).optional(), weight: z.number().min(0).max(100000).optional(), milestones: z.array(z.object({ key: z.string().trim().min(1).max(100), title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), instructions: z.string().max(20000).optional(), weight: z.number().min(0).max(100000).optional() })).max(50).default([]) })).min(1).max(100) });
const missionInput = z.object({ goalId: z.uuid(), chapterId: z.uuid().optional(), milestoneId: z.uuid().optional(), title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), instructions: z.string().max(20000).optional(), type: z.enum(["task", "habit"]), difficulty: z.enum(["easy", "medium", "hard", "very_hard"]).default("medium"), frequency: z.string().max(50).optional(), dueDate: z.iso.date().optional() }).refine((mission) => !mission.milestoneId || mission.chapterId, { message: "a milestone requires its chapter", path: ["chapterId"] });
const missionUpdate = z.object({ title: z.string().trim().min(1).max(255).optional(), description: z.string().max(10000).nullable().optional(), instructions: z.string().max(20000).nullable().optional(), difficulty: z.enum(["easy", "medium", "hard", "very_hard"]).optional(), status: z.enum(["active","paused","archived"]).optional(), frequency: z.string().max(50).nullable().optional(), dueDate: z.iso.date().nullable().optional() });
const completeInput = z.object({ note: z.string().max(4000).optional(), idempotencyKey: z.string().trim().min(1).max(255) });
const categoryInput = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(4000).optional() });
const measurementInput = z.object({ categoryId: z.uuid(), goalId: z.uuid().optional(), name: z.string().trim().min(1).max(150), description: z.string().max(4000).optional(), unit: z.string().max(50).optional(), startingValue: z.number().finite().optional(), targetValue: z.number().finite().optional() });
const readingInput = z.object({ value: z.number().finite(), note: z.string().max(4000).optional(), recordedAt: z.iso.datetime().optional() });
const reflectionInput = z.object({ goalId: z.uuid().optional(), title: z.string().max(255).optional(), content: z.string().trim().min(1).max(50000), recordedAt: z.iso.datetime().optional() });
const memoryInput = z.object({ goalId: z.uuid().optional(), title: z.string().trim().min(1).max(255), description: z.string().max(10000).optional(), recordedAt: z.iso.datetime().optional() });
const evidenceInput = z.object({ fileName: z.string().trim().min(1).max(255), storagePath: z.string().trim().min(1).max(2000), fileType: z.string().max(100).optional(), fileSize: z.number().int().min(0).max(50_000_000).optional(), mimeType: z.string().max(100).refine((v)=>v.startsWith("image/"),"evidence must be an image").optional() });
const evidenceLinkInput = z.object({ targetType: z.enum(["achievement","memory","reflection","mission_completion"]), targetId: z.uuid() });
const onboardingInput = z.object({ goal: z.string().trim().min(1).max(10000), startingPoint: z.string().max(10000).optional(), obstacle: z.string().max(10000).optional(), motivation: z.string().max(10000).optional(), constraints: z.string().max(10000).optional() });

async function ownerFor(legacyUserId: number) {
  const owner = await db.get("SELECT id FROM lifeos.owners WHERE legacy_user_id = ?", legacyUserId) as { id: string } | undefined;
  if (!owner) throw new Error("authenticated account has no LifeOS owner mapping");
  await db.run("UPDATE lifeos.owners SET last_active_at = now() WHERE id = ?", owner.id);
  return owner.id;
}

async function rewardFor(ownerId: string, type: "mission" | "main_quest" | "achievement", difficulty: string | null) {
  const rule=await db.get("SELECT amount,is_active FROM lifeos.spark_reward_rules WHERE reward_type=? AND (owner_id=? OR owner_id IS NULL) AND (difficulty IS NOT DISTINCT FROM ?::lifeos.mission_difficulty OR difficulty IS NULL) ORDER BY (owner_id IS NOT NULL) DESC, (difficulty IS NOT NULL) DESC LIMIT 1", type, ownerId, difficulty) as { amount:number;is_active:boolean }|undefined;
  return rule?.is_active?rule:undefined;
}

export async function lifeosRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.post("/api/onboarding", async (request,reply)=>{
    const body=parseBody(onboardingInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));
    const result=await db.transaction(async()=>{
      const goal=await db.get("INSERT INTO lifeos.goals(owner_id,title,description,starting_point,obstacle,started_at) VALUES(?,?,?,?,?,now()) RETURNING id,title,status",owner,body.goal,body.goal,body.startingPoint??null,body.obstacle??null) as {id:string;title:string;status:string};
      await db.run("INSERT INTO lifeos.onboarding_responses(owner_id,goal_text,starting_point,obstacle,motivation,constraints,confirmed_goal_statement,completed_at) VALUES(?,?,?,?,?,?,?,now())",owner,body.goal,body.startingPoint??null,body.obstacle??null,body.motivation??null,body.constraints??null,body.goal);
      await db.run("UPDATE lifeos.owners SET onboarding_status='completed',onboarding_step='completed',updated_at=now() WHERE id=?",owner);
      return goal;
    });
    return reply.code(201).send({...result,journey:null,journeyGenerationRequired:true});
  });

  app.get("/api/goals", async (request) => {
    const owner = await ownerFor(userId(request));
    return await db.all("SELECT id,title,description,starting_point AS \"startingPoint\",obstacle,status,target_date AS \"targetDate\",completed_at AS \"completedAt\",current_journey_version_id AS \"currentJourneyVersionId\",created_at AS \"createdAt\" FROM lifeos.goals WHERE owner_id=? ORDER BY created_at DESC", owner);
  });
  app.get("/api/journey",async(request,reply)=>{
    const owner=await ownerFor(userId(request));const query=request.query as {goalId?:string};
    const goal=await db.get("SELECT g.id,g.title,g.description,g.status,g.current_journey_version_id AS version_id,v.version_number,v.journey_content FROM lifeos.goals g LEFT JOIN lifeos.journey_versions v ON v.id=g.current_journey_version_id WHERE g.owner_id=? AND (?::uuid IS NULL OR g.id=?::uuid) ORDER BY g.created_at DESC LIMIT 1",owner,query.goalId??null,query.goalId??null) as {id:string;title:string;description:string|null;status:string;version_id:string|null;version_number:number|null;journey_content:unknown}|undefined;
    if(!goal)return reply.code(404).send({error:"goal not found"});if(!goal.version_id)return {goal,journey:null,progress:null};
    const [chapters,progress]=await Promise.all([db.all("SELECT c.id,c.stable_key AS key,c.title,c.description,c.instructions,c.position,c.progress_weight AS weight,c.status,COALESCE((SELECT json_agg(json_build_object('id',m.id,'key',m.stable_key,'title',m.title,'description',m.description,'instructions',m.instructions,'position',m.position,'weight',m.progress_weight,'status',m.status) ORDER BY m.position) FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false),'[]'::json) AS milestones FROM lifeos.journey_chapters c WHERE c.goal_id=? AND c.journey_version_id=? ORDER BY c.position",goal.id,goal.version_id),db.get("SELECT COALESCE(AVG(completion_percent),0) AS completion_percent FROM lifeos.progress_snapshots WHERE goal_id=?",goal.id)]);
    return {goal,versionNumber:goal.version_number,journey:goal.journey_content,chapters,progress};
  });
  app.post("/api/goals", async (request, reply) => {
    const body = parseBody(goalInput, request, reply); if (!body) return;
    const owner = await ownerFor(userId(request));
    const row = await db.transaction(async () => {
      return db.get("INSERT INTO lifeos.goals(owner_id,title,description,starting_point,obstacle,target_date,started_at) VALUES(?,?,?,?,?,?,now()) RETURNING id,title,status,created_at AS \"createdAt\"", owner, body.title, body.description ?? null, body.startingPoint ?? null, body.obstacle ?? null, body.targetDate ?? null);
    });
    return reply.code(201).send(row);
  });
  app.patch("/api/goals/:id/status", async (request, reply) => {
    const body = parseBody(z.object({ status: z.enum(["active", "paused", "completed", "abandoned", "archived"]) }), request, reply); if (!body) return;
    const owner = await ownerFor(userId(request));
    const goalId = (request.params as { id: string }).id;
    const outcome = await db.transaction(async () => {
      const result = await db.get("UPDATE lifeos.goals SET status=?::lifeos.goal_status, completed_at=CASE WHEN ?='completed' THEN now() ELSE NULL END,updated_at=now() WHERE id=? AND owner_id=? RETURNING id,status,completed_at AS \"completedAt\"", body.status, body.status, goalId, owner);
      return result;
    });
    if (!outcome) return reply.code(404).send({ error: "goal not found" }); return outcome;
  });

  app.post("/api/goals/:id/journey-versions", async (request, reply) => {
    const body = parseBody(journeyInput, request, reply); if (!body) return;
    const owner = await ownerFor(userId(request)); const goalId = (request.params as { id: string }).id;
    const outcome = await db.transaction(async () => {
      if (!await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=? FOR UPDATE", goalId, owner)) return null;
      const run = await db.get("INSERT INTO lifeos.ai_generation_runs(owner_id,goal_id,generation_type,provider,model,prompt_version,status,change_summary,completed_at) VALUES(?,?,'journey',?,?,?,'completed',?,now()) RETURNING id", owner, goalId, body.provider ?? null, body.model ?? null, body.promptVersion ?? null, body.changeSummary ?? null) as { id: string };
      const seq = await db.get("SELECT COALESCE(MAX(version_number),0)+1 AS next FROM lifeos.journey_versions WHERE goal_id=?", goalId) as { next: number };
      const content = { mainQuest: body.mainQuest, chapters: body.chapters };
      const version = await db.get("INSERT INTO lifeos.journey_versions(goal_id,generation_run_id,version_number,status,journey_content,change_summary) VALUES(?,?,?,'proposed',?::jsonb,?) RETURNING id,version_number AS \"versionNumber\",status,created_at AS \"createdAt\"", goalId, run.id, seq.next, JSON.stringify(content), body.changeSummary ?? null);
      return { runId: run.id, version, content };
    });
    if (!outcome) return reply.code(404).send({ error: "goal not found" });
    return reply.code(201).send(outcome);
  });
  app.get("/api/goals/:id/journey-versions", async (request, reply) => {
    const owner = await ownerFor(userId(request)); const goalId = (request.params as { id: string }).id;
    if (!await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=?", goalId, owner)) return reply.code(404).send({ error: "goal not found" });
    return await db.all("SELECT v.id,v.version_number AS \"versionNumber\",v.status,v.journey_content AS content,v.change_summary AS \"changeSummary\",v.approved_at AS \"approvedAt\",v.created_at AS \"createdAt\",r.status AS \"generationStatus\",r.provider,r.model,r.error_message AS \"errorMessage\" FROM lifeos.journey_versions v LEFT JOIN lifeos.ai_generation_runs r ON r.id=v.generation_run_id WHERE v.goal_id=? ORDER BY v.version_number DESC", goalId);
  });
  app.post("/api/goals/:id/journey-versions/:versionId/approve", async (request, reply) => {
    const owner = await ownerFor(userId(request)); const { id: goalId, versionId } = request.params as { id: string; versionId: string };
    const result = await db.transaction(async () => {
      const goal = await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=? FOR UPDATE", goalId, owner);
      const version = await db.get("SELECT id,journey_content,status FROM lifeos.journey_versions WHERE id=? AND goal_id=? FOR UPDATE", versionId, goalId) as { id: string; journey_content: { mainQuest: { title: string; description?: string; instructions?: string }; chapters: Array<{ key: string; title: string; description?: string; instructions?: string; weight?: number; milestones: Array<{ key: string; title: string; description?: string; instructions?: string; weight?: number }> }> }; status: string } | undefined;
      if (!goal || !version) return { missing: true as const };
      if (version.status !== "proposed") return { conflict: true as const };
      await db.run("UPDATE lifeos.journey_versions SET status='superseded' WHERE goal_id=? AND status='active'", goalId);
      await db.run("UPDATE lifeos.journey_versions SET status='active',approved_at=now() WHERE id=?", versionId);
      for (const [i, chapter] of version.journey_content.chapters.entries()) {
        const row = await db.get("INSERT INTO lifeos.journey_chapters(goal_id,journey_version_id,stable_key,title,description,instructions,position,progress_weight,status) VALUES(?,?,?,?,?,?,?,?::numeric,?) ON CONFLICT(goal_id,stable_key) DO UPDATE SET journey_version_id=EXCLUDED.journey_version_id,title=EXCLUDED.title,description=EXCLUDED.description,instructions=EXCLUDED.instructions,position=EXCLUDED.position,progress_weight=EXCLUDED.progress_weight,status=CASE WHEN lifeos.journey_chapters.status='completed' THEN 'completed'::lifeos.milestone_status ELSE EXCLUDED.status END,updated_at=now() RETURNING id", goalId, versionId, chapter.key, chapter.title, chapter.description ?? null, chapter.instructions ?? null, i + 1, chapter.weight ?? 1, i === 0 ? "available" : "locked") as { id: string };
        await db.run("UPDATE lifeos.journey_milestones SET is_retired=true,position=position+100000 WHERE chapter_id=?",row.id);
        for (const [j, milestone] of chapter.milestones.entries()) await db.run("INSERT INTO lifeos.journey_milestones(chapter_id,stable_key,title,description,instructions,position,progress_weight,status) VALUES(?,?,?,?,?,?,?::numeric,?) ON CONFLICT(chapter_id,stable_key) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,instructions=EXCLUDED.instructions,position=EXCLUDED.position,progress_weight=EXCLUDED.progress_weight,is_retired=false,status=CASE WHEN lifeos.journey_milestones.status='completed' THEN 'completed'::lifeos.milestone_status ELSE EXCLUDED.status END,updated_at=now()", row.id, milestone.key, milestone.title, milestone.description ?? null, milestone.instructions ?? null, j + 1, milestone.weight ?? 1, j === 0 && i === 0 ? "available" : "locked");
      }
      await db.run("INSERT INTO lifeos.main_quests(goal_id,title,description,instructions) VALUES(?,?,?,?) ON CONFLICT(goal_id) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,instructions=EXCLUDED.instructions,updated_at=now()", goalId, version.journey_content.mainQuest.title, version.journey_content.mainQuest.description ?? null, version.journey_content.mainQuest.instructions ?? null);
      await db.run("UPDATE lifeos.goals SET current_journey_version_id=?,updated_at=now() WHERE id=?", versionId, goalId);
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?, 'journey_approved','Journey approved','journey_version',?,jsonb_build_object('versionId',?::text))", owner, goalId, versionId, versionId);
      return { approved: true, versionId };
    });
    if ("missing" in result) return reply.code(404).send({ error: "goal or journey version not found" });
    if ("conflict" in result) return reply.code(409).send({ error: "only proposed journey versions can be approved" });
    return result;
  });
  app.post("/api/goals/:id/journey-versions/:versionId/reject", async (request, reply) => {
    const owner = await ownerFor(userId(request)); const { id: goalId, versionId } = request.params as { id: string; versionId: string };
    const result = await db.run("UPDATE lifeos.journey_versions v SET status='rejected' FROM lifeos.goals g WHERE v.id=? AND v.goal_id=g.id AND g.id=? AND g.owner_id=? AND v.status='proposed'", versionId, goalId, owner);
    if (!result) return reply.code(404).send({ error: "proposed journey version not found" }); return { rejected: true, versionId };
  });
  app.post("/api/milestones/:id/complete",async(request,reply)=>{
    const owner=await ownerFor(userId(request));const milestoneId=(request.params as {id:string}).id;
    const result=await db.transaction(async()=>{
      const milestone=await db.get("SELECT m.id,m.chapter_id,c.goal_id FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id JOIN lifeos.goals g ON g.id=c.goal_id AND g.current_journey_version_id=c.journey_version_id WHERE m.id=? AND g.owner_id=? AND m.status='available' AND m.is_retired=false FOR UPDATE OF m",milestoneId,owner) as {id:string;chapter_id:string;goal_id:string}|undefined;
      if(!milestone)return null;
      await db.run("UPDATE lifeos.journey_milestones SET status='completed',completed_at=now(),updated_at=now() WHERE id=?",milestone.id);
      const next=await db.get("UPDATE lifeos.journey_milestones SET status='available',updated_at=now() WHERE id=(SELECT id FROM lifeos.journey_milestones WHERE chapter_id=? AND is_retired=false AND position>(SELECT position FROM lifeos.journey_milestones WHERE id=?) ORDER BY position LIMIT 1) AND status='locked' RETURNING id",milestone.chapter_id,milestone.id);
      if(!next){
        await db.run("UPDATE lifeos.journey_chapters SET status='completed',updated_at=now() WHERE id=?",milestone.chapter_id);
        const nextChapter=await db.get("UPDATE lifeos.journey_chapters SET status='available',updated_at=now() WHERE id=(SELECT id FROM lifeos.journey_chapters WHERE goal_id=? AND position>(SELECT position FROM lifeos.journey_chapters WHERE id=?) AND journey_version_id=(SELECT current_journey_version_id FROM lifeos.goals WHERE id=?) ORDER BY position LIMIT 1) AND status='locked' RETURNING id",milestone.goal_id,milestone.chapter_id,milestone.goal_id);
        if(nextChapter)await db.run("UPDATE lifeos.journey_milestones SET status='available',updated_at=now() WHERE id=(SELECT id FROM lifeos.journey_milestones WHERE chapter_id=? AND is_retired=false ORDER BY position LIMIT 1) AND status='locked'",(nextChapter as {id:string}).id);
      }
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id) VALUES(?,?,'milestone_completed','Milestone completed','milestone',?)",owner,milestone.goal_id,milestone.id);
      return {completed:true,milestoneId};
    });
    if(!result)return reply.code(404).send({error:"available milestone not found"});return result;
  });
  app.post("/api/chapters/:id/complete",async(request,reply)=>{
    const owner=await ownerFor(userId(request));const chapterId=(request.params as {id:string}).id;
    const result=await db.transaction(async()=>{
      const chapter=await db.get("SELECT c.id,c.goal_id FROM lifeos.journey_chapters c JOIN lifeos.goals g ON g.id=c.goal_id AND g.current_journey_version_id=c.journey_version_id WHERE c.id=? AND g.owner_id=? AND c.status='available' AND NOT EXISTS(SELECT 1 FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false) AND EXISTS(SELECT 1 FROM lifeos.missions mi WHERE mi.chapter_id=c.id AND mi.status<>'archived') AND NOT EXISTS(SELECT 1 FROM lifeos.missions mi WHERE mi.chapter_id=c.id AND mi.status<>'archived' AND NOT EXISTS(SELECT 1 FROM lifeos.mission_completions mc WHERE mc.mission_id=mi.id AND mc.status='completed')) FOR UPDATE OF c",chapterId,owner) as {id:string;goal_id:string}|undefined;if(!chapter)return null;
      await db.run("UPDATE lifeos.journey_chapters SET status='completed',updated_at=now() WHERE id=?",chapter.id);
      const next=await db.get("UPDATE lifeos.journey_chapters SET status='available',updated_at=now() WHERE id=(SELECT id FROM lifeos.journey_chapters WHERE goal_id=? AND journey_version_id=(SELECT current_journey_version_id FROM lifeos.goals WHERE id=?) AND position>(SELECT position FROM lifeos.journey_chapters WHERE id=?) ORDER BY position LIMIT 1) AND status='locked' RETURNING id",chapter.goal_id,chapter.goal_id,chapter.id);
      if(next)await db.run("UPDATE lifeos.journey_milestones SET status='available',updated_at=now() WHERE id=(SELECT id FROM lifeos.journey_milestones WHERE chapter_id=? AND is_retired=false ORDER BY position LIMIT 1) AND status='locked'",(next as {id:string}).id);
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id) VALUES(?,?,'chapter_completed','Chapter completed','chapter',?)",owner,chapter.goal_id,chapter.id);
      return {completed:true,chapterId:chapter.id};
    });if(!result)return reply.code(409).send({error:"chapter is unavailable or not all missions are complete"});return result;
  });
  app.post("/api/goals/:id/main-quest/completions",async(request,reply)=>{
    const body=parseBody(completeInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const goalId=(request.params as {id:string}).id;
    const result=await db.transaction(async()=>{
      const prior=await db.get("SELECT id,amount FROM lifeos.sparks_transactions WHERE owner_id=? AND idempotency_key=?",owner,body.idempotencyKey) as {id:string;amount:number}|undefined;if(prior)return {duplicate:true,transactionId:prior.id,amount:prior.amount};
      const quest=await db.get("SELECT id,difficulty FROM lifeos.main_quests WHERE goal_id=? AND status='active' AND EXISTS(SELECT 1 FROM lifeos.goals WHERE id=? AND owner_id=?) FOR UPDATE",goalId,goalId,owner) as {id:string;difficulty:string}|undefined;if(!quest)return null;
      const completion=await db.get("INSERT INTO lifeos.main_quest_completions(main_quest_id,note) VALUES(?,?) RETURNING id",quest.id,body.note??null) as {id:string};
      const rule=await rewardFor(owner,"main_quest",quest.difficulty);if(!rule)throw new Error("No active main quest Sparks reward rule");
      const tx=await db.get("INSERT INTO lifeos.sparks_transactions(owner_id,transaction_type,amount,main_quest_completion_id,description,idempotency_key) VALUES(?,'main_quest_reward',?,?,?,?) RETURNING id",owner,rule.amount,completion.id,"Main quest completed",body.idempotencyKey) as {id:string};
      await db.run("UPDATE lifeos.main_quests SET status='completed',completed_at=now(),updated_at=now() WHERE id=?",quest.id);
      await db.run("UPDATE lifeos.goals SET status='completed',completed_at=now(),updated_at=now() WHERE id=?",goalId);
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?,'main_quest_completed','Main quest completed','main_quest',?,jsonb_build_object('sparks',?::int))",owner,goalId,quest.id,rule.amount);
      return {duplicate:false,completionId:completion.id,transactionId:tx.id,sparks:rule.amount};
    });if(!result)return reply.code(404).send({error:"active main quest not found"});return reply.code("duplicate" in result&&result.duplicate?200:201).send(result);
  });
  app.post("/api/goals/:goalId/main-quest/completions/:completionId/reverse",async(request,reply)=>{
    const body=parseBody(completeInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const {goalId,completionId}=request.params as {goalId:string;completionId:string};
    const result=await db.transaction(async()=>{
      const prior=await db.get("SELECT id FROM lifeos.sparks_transactions WHERE owner_id=? AND idempotency_key=?",owner,body.idempotencyKey) as {id:string}|undefined;if(prior)return {duplicate:true,transactionId:prior.id};
      const completion=await db.get("SELECT c.id,q.id AS quest_id,t.amount FROM lifeos.main_quest_completions c JOIN lifeos.main_quests q ON q.id=c.main_quest_id JOIN lifeos.goals g ON g.id=q.goal_id JOIN lifeos.sparks_transactions t ON t.main_quest_completion_id=c.id AND t.transaction_type='main_quest_reward' WHERE c.id=? AND g.id=? AND g.owner_id=? AND c.status='completed' FOR UPDATE OF c",completionId,goalId,owner) as {id:string;quest_id:string;amount:number}|undefined;if(!completion)return null;
      await db.run("UPDATE lifeos.main_quest_completions SET status='reversed' WHERE id=?",completion.id);
      const tx=await db.get("INSERT INTO lifeos.sparks_transactions(owner_id,transaction_type,amount,main_quest_completion_id,description,idempotency_key) VALUES(?,'reversal',?,?,?,?) RETURNING id",owner,-Math.abs(completion.amount),completion.id,body.note??"Main quest completion reversed",body.idempotencyKey) as {id:string};
      await db.run("UPDATE lifeos.main_quests SET status='active',completed_at=NULL,updated_at=now() WHERE id=?",completion.quest_id);
      await db.run("UPDATE lifeos.goals SET status='active',completed_at=NULL,updated_at=now() WHERE id=? AND status='completed'",goalId);
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?,'main_quest_reversed','Main quest completion reversed','main_quest_completion',?,jsonb_build_object('sparks',?::int))",owner,goalId,completion.id,-Math.abs(completion.amount));
      return {duplicate:false,transactionId:tx.id,reversedSparks:-Math.abs(completion.amount)};
    });if(!result)return reply.code(404).send({error:"main quest completion not found"});return result;
  });
  app.post("/api/achievements",async(request,reply)=>{
    const body=parseBody(z.object({goalId:z.uuid().optional(),title:z.string().trim().min(1).max(255),description:z.string().max(10000).optional(),achievementType:z.string().max(100).optional(),idempotencyKey:z.string().trim().min(1).max(255)}),request,reply);if(!body)return;const owner=await ownerFor(userId(request));
    const result=await db.transaction(async()=>{
      const prior=await db.get("SELECT id,amount FROM lifeos.sparks_transactions WHERE owner_id=? AND idempotency_key=?",owner,body.idempotencyKey) as {id:string;amount:number}|undefined;if(prior)return {duplicate:true,transactionId:prior.id,amount:prior.amount};
      if(body.goalId&&!await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=?",body.goalId,owner))return null;
      const achievement=await db.get("INSERT INTO lifeos.achievements(owner_id,goal_id,title,description,achievement_type) VALUES(?,?,?,?,?) RETURNING id,title,unlocked_at",owner,body.goalId??null,body.title,body.description??null,body.achievementType??null) as {id:string;title:string;unlocked_at:string};
      const rule=await rewardFor(owner,"achievement",null);if(!rule)throw new Error("No active achievement Sparks reward rule");
      const tx=await db.get("INSERT INTO lifeos.sparks_transactions(owner_id,transaction_type,amount,achievement_id,description,idempotency_key) VALUES(?,'achievement_reward',?,?,?,?) RETURNING id",owner,rule.amount,achievement.id,`Achievement unlocked: ${achievement.title}`,body.idempotencyKey) as {id:string};
      if(body.goalId)await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?,'achievement_unlocked',?,'achievement',?,jsonb_build_object('sparks',?::int))",owner,body.goalId,achievement.title,achievement.id,rule.amount);
      return {duplicate:false,achievement,transactionId:tx.id,sparks:rule.amount};
    });if(!result)return reply.code(400).send({error:"goal not found"});return reply.code("duplicate" in result&&result.duplicate?200:201).send(result);
  });

  app.get("/api/missions", async (request) => {
    const owner = await ownerFor(userId(request)); const query = request.query as { goalId?: string };
    return await db.all("SELECT m.*, (SELECT count(*) FROM lifeos.mission_completions c WHERE c.mission_id=m.id AND c.status='completed')::int AS completions FROM lifeos.missions m WHERE m.owner_id=? AND (?::uuid IS NULL OR m.goal_id=?::uuid) ORDER BY m.created_at DESC", owner, query.goalId ?? null, query.goalId ?? null);
  });
  app.post("/api/missions", async (request, reply) => {
    const body = parseBody(missionInput, request, reply); if (!body) return;
    const owner = await ownerFor(userId(request));
    const row = await db.get("INSERT INTO lifeos.missions(owner_id,goal_id,chapter_id,milestone_id,title,description,instructions,type,difficulty,frequency,due_date) SELECT ?::uuid,g.id,?::uuid,?::uuid,?::varchar,?::text,?::text,?::lifeos.mission_type,?::lifeos.mission_difficulty,?::varchar,?::date FROM lifeos.goals g WHERE g.id=? AND g.owner_id=? AND (?::uuid IS NULL OR EXISTS(SELECT 1 FROM lifeos.journey_chapters c WHERE c.id=? AND c.goal_id=g.id)) AND (?::uuid IS NULL OR EXISTS(SELECT 1 FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id WHERE m.id=? AND c.goal_id=g.id AND c.id=?)) RETURNING *", owner, body.chapterId ?? null, body.milestoneId ?? null, body.title, body.description ?? null, body.instructions ?? null, body.type, body.difficulty, body.frequency ?? null, body.dueDate ?? null, body.goalId, owner, body.chapterId ?? null, body.chapterId ?? null, body.milestoneId ?? null, body.milestoneId ?? null, body.chapterId ?? null);
    if (!row) return reply.code(400).send({ error: "goal, chapter, or milestone is invalid for this owner" }); return reply.code(201).send(row);
  });
  app.patch("/api/missions/:id",async(request,reply)=>{const body=parseBody(missionUpdate,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const id=(request.params as {id:string}).id;if(body.status==="active"){const current=await db.get("SELECT type,status FROM lifeos.missions WHERE id=? AND owner_id=?",id,owner) as {type:string;status:string}|undefined;if(!current)return reply.code(404).send({error:"mission not found"});if(current.type==="task"&&current.status==="completed")return reply.code(409).send({error:"reverse the completion before reactivating this task"});}const row=await db.get("UPDATE lifeos.missions SET title=COALESCE(?,title),description=CASE WHEN ?::boolean THEN ?::text ELSE description END,instructions=CASE WHEN ?::boolean THEN ?::text ELSE instructions END,difficulty=COALESCE(?::lifeos.mission_difficulty,difficulty),status=COALESCE(?::lifeos.mission_status,status),frequency=CASE WHEN ?::boolean THEN ?::text ELSE frequency END,due_date=CASE WHEN ?::boolean THEN ?::date ELSE due_date END,archived_at=CASE WHEN ?='archived' THEN COALESCE(archived_at,now()) WHEN ?='active' THEN NULL ELSE archived_at END,updated_at=now() WHERE id=? AND owner_id=? RETURNING *",body.title??null,body.description!==undefined,body.description??null,body.instructions!==undefined,body.instructions??null,body.difficulty??null,body.status??null,body.frequency!==undefined,body.frequency??null,body.dueDate!==undefined,body.dueDate??null,body.status??null,body.status??null,id,owner);if(!row)return reply.code(404).send({error:"mission not found"});return row;});
  app.get("/api/missions/:id/completions",async(request,reply)=>{const owner=await ownerFor(userId(request));const id=(request.params as {id:string}).id;if(!await db.get("SELECT id FROM lifeos.missions WHERE id=? AND owner_id=?",id,owner))return reply.code(404).send({error:"mission not found"});return db.all("SELECT c.id,c.completed_at AS \"completedAt\",c.status,c.note,COALESCE(json_agg(json_build_object('id',t.id,'type',t.transaction_type,'amount',t.amount,'createdAt',t.created_at)) FILTER(WHERE t.id IS NOT NULL),'[]'::json) AS sparks FROM lifeos.mission_completions c LEFT JOIN lifeos.sparks_transactions t ON t.mission_completion_id=c.id WHERE c.mission_id=? GROUP BY c.id ORDER BY c.completed_at DESC",id);});
  app.post("/api/missions/:id/completions", async (request, reply) => {
    const body = parseBody(completeInput, request, reply); if (!body) return;
    const owner = await ownerFor(userId(request)); const missionId = (request.params as { id: string }).id;
    const result = await db.transaction(async () => {
      const prior = await db.get("SELECT id,amount FROM lifeos.sparks_transactions WHERE owner_id=? AND idempotency_key=?", owner, body.idempotencyKey) as { id: string; amount: number } | undefined;
      if (prior) return { duplicate: true as const, transactionId: prior.id, amount: prior.amount };
      const mission = await db.get("SELECT id,goal_id,difficulty FROM lifeos.missions WHERE id=? AND owner_id=? AND status='active' FOR UPDATE", missionId, owner) as { id: string; goal_id: string; difficulty: string } | undefined;
      if (!mission) return { missing: true as const };
      const completion = await db.get("INSERT INTO lifeos.mission_completions(mission_id,note) VALUES(?,?) RETURNING id,completed_at", mission.id, body.note ?? null) as { id: string; completed_at: string };
      const rule = await rewardFor(owner,"mission",mission.difficulty);
      if (!rule) throw new Error(`No active Sparks reward rule for difficulty ${mission.difficulty}`);
      const transaction = await db.get("INSERT INTO lifeos.sparks_transactions(owner_id,transaction_type,amount,mission_completion_id,description,idempotency_key) VALUES(?,'mission_reward',?,?,?,?) RETURNING id,amount", owner, rule.amount, completion.id, `Mission completed`, body.idempotencyKey) as { id: string; amount: number };
      await db.run("UPDATE lifeos.missions SET status=CASE WHEN type='task' THEN 'completed'::lifeos.mission_status ELSE status END,updated_at=now() WHERE id=?",mission.id);
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?,'mission_completed','Mission completed','mission',?,jsonb_build_object('completionId',?::text,'sparks',?::int))", owner, mission.goal_id, mission.id, completion.id, rule.amount);
      return { duplicate: false as const, completionId: completion.id, completedAt: completion.completed_at, sparks: rule.amount, transactionId: transaction.id };
    });
    if ("missing" in result) return reply.code(404).send({ error: "active mission not found" });
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });
  app.post("/api/missions/completions/:id/reverse", async (request, reply) => {
    const body = parseBody(completeInput, request, reply); if (!body) return;
    const owner = await ownerFor(userId(request)); const completionId = (request.params as { id: string }).id;
    const result = await db.transaction(async () => {
      const existing = await db.get("SELECT id FROM lifeos.sparks_transactions WHERE owner_id=? AND idempotency_key=?", owner, body.idempotencyKey) as { id: string } | undefined;
      if (existing) return { duplicate: true as const, transactionId: existing.id };
      const completion = await db.get("SELECT c.id,m.goal_id,t.amount FROM lifeos.mission_completions c JOIN lifeos.missions m ON m.id=c.mission_id JOIN lifeos.sparks_transactions t ON t.mission_completion_id=c.id AND t.transaction_type='mission_reward' WHERE c.id=? AND m.owner_id=? AND c.status='completed' FOR UPDATE OF c", completionId, owner) as { id: string; goal_id: string; amount: number } | undefined;
      if (!completion) return { missing: true as const };
      await db.run("UPDATE lifeos.mission_completions SET status='reversed' WHERE id=?", completion.id);
      await db.run("UPDATE lifeos.missions SET status='active',updated_at=now() WHERE id=(SELECT mission_id FROM lifeos.mission_completions WHERE id=?) AND type='task' AND status='completed'",completion.id);
      const tx = await db.get("INSERT INTO lifeos.sparks_transactions(owner_id,transaction_type,amount,mission_completion_id,description,idempotency_key) VALUES(?,'reversal',?,?,?,?) RETURNING id", owner, -Math.abs(completion.amount), completion.id, body.note ?? 'Mission completion reversed', body.idempotencyKey) as { id: string };
      await db.run("INSERT INTO lifeos.journey_events(owner_id,goal_id,event_type,title,related_entity_type,related_entity_id,event_data) VALUES(?,?,'mission_reversed','Mission completion reversed','mission_completion',?,jsonb_build_object('sparks',?::int))", owner, completion.goal_id, completion.id, -Math.abs(completion.amount));
      return { duplicate: false as const, transactionId: tx.id, reversedSparks: -Math.abs(completion.amount) };
    });
    if ('missing' in result) return reply.code(404).send({ error: "completed mission record not found" }); return result;
  });
  app.get("/api/sparks", async (request) => {
    const owner = await ownerFor(userId(request));
    const [total, level, history] = await Promise.all([
      db.get("SELECT COALESCE(SUM(amount),0)::int AS total FROM lifeos.sparks_transactions WHERE owner_id=?", owner) as Promise<{ total: number }>,
      db.get("SELECT level,title,required_sparks FROM lifeos.level_definitions WHERE required_sparks <= (SELECT COALESCE(SUM(amount),0) FROM lifeos.sparks_transactions WHERE owner_id=?) ORDER BY level DESC LIMIT 1", owner),
      db.all("SELECT id,transaction_type AS type,amount,description,created_at AS \"createdAt\" FROM lifeos.sparks_transactions WHERE owner_id=? ORDER BY created_at DESC LIMIT 100", owner),
    ]);
    return { total: total.total, level: level ?? { level: 1, title: "Beginner", required_sparks: 0 }, history };
  });
  app.get("/api/spark-reward-rules",async(request)=>db.all("SELECT id,reward_type AS \"rewardType\",difficulty,amount,is_active AS \"isActive\",owner_id IS NULL AS \"isDefault\" FROM lifeos.spark_reward_rules WHERE owner_id IS NULL OR owner_id=? ORDER BY reward_type,difficulty NULLS FIRST,owner_id NULLS LAST",await ownerFor(userId(request))));
  app.put("/api/spark-reward-rules",async(request,reply)=>{const body=parseBody(z.object({rewardType:z.enum(["mission","main_quest","achievement"]),difficulty:z.enum(["easy","medium","hard","very_hard","main_quest"]).nullable().optional(),amount:z.number().int().min(0).max(100000),isActive:z.boolean().default(true)}).refine(v=>(v.rewardType==="mission")===(v.difficulty!==undefined&&v.difficulty!==null)||v.rewardType!=="mission",{message:"mission rules require a difficulty",path:["difficulty"]}),request,reply);if(!body)return;const owner=await ownerFor(userId(request));const difficulty=body.rewardType==="achievement"?null:body.difficulty??(body.rewardType==="main_quest"?"main_quest":null);if(body.rewardType==="main_quest"&&difficulty!=="main_quest")return reply.code(400).send({error:"main quest rules use main_quest difficulty"});const row=await db.transaction(async()=>{const existing=await db.get("SELECT id FROM lifeos.spark_reward_rules WHERE owner_id=? AND reward_type=? AND difficulty IS NOT DISTINCT FROM ?::lifeos.mission_difficulty FOR UPDATE",owner,body.rewardType,difficulty) as {id:string}|undefined;if(existing)return db.get("UPDATE lifeos.spark_reward_rules SET amount=?,is_active=?,updated_at=now() WHERE id=? RETURNING id,reward_type AS \"rewardType\",difficulty,amount,is_active AS \"isActive\"",body.amount,body.isActive,existing.id);return db.get("INSERT INTO lifeos.spark_reward_rules(owner_id,reward_type,difficulty,amount,is_active) VALUES(?,?,?::lifeos.mission_difficulty,?,?) RETURNING id,reward_type AS \"rewardType\",difficulty,amount,is_active AS \"isActive\"",owner,body.rewardType,difficulty,body.amount,body.isActive);});return reply.send(row);});

  app.get("/api/measurement-categories", async (request) => db.all("SELECT id,name,description,created_at AS \"createdAt\",archived_at AS \"archivedAt\" FROM lifeos.measurement_categories WHERE owner_id=? ORDER BY archived_at NULLS FIRST,name", await ownerFor(userId(request))));
  app.post("/api/measurement-categories", async (request, reply) => {
    const body = parseBody(categoryInput,request,reply); if(!body)return; const owner=await ownerFor(userId(request));
    try { return reply.code(201).send(await db.get("INSERT INTO lifeos.measurement_categories(owner_id,name,description) VALUES(?,?,?) RETURNING *",owner,body.name,body.description??null)); }
    catch(e){if((e as {code?:string}).code==='23505')return reply.code(409).send({error:"category name already exists"});throw e;}
  });
  app.patch("/api/measurement-categories/:id", async (request,reply)=>{
    const body=parseBody(categoryInput.partial(),request,reply);if(!body)return;const owner=await ownerFor(userId(request));
    const row=await db.get("UPDATE lifeos.measurement_categories SET name=COALESCE(?,name),description=COALESCE(?,description),updated_at=now() WHERE id=? AND owner_id=? RETURNING *",body.name??null,body.description??null,(request.params as {id:string}).id,owner);
    if(!row)return reply.code(404).send({error:"category not found"});return row;
  });
  app.delete("/api/measurement-categories/:id", async(request,reply)=>{const owner=await ownerFor(userId(request));const row=await db.get("UPDATE lifeos.measurement_categories SET archived_at=COALESCE(archived_at,now()),updated_at=now() WHERE id=? AND owner_id=? RETURNING id,archived_at AS \"archivedAt\"",(request.params as {id:string}).id,owner);if(!row)return reply.code(404).send({error:"category not found"});return row;});
  app.get("/api/measurements",async(request)=>db.all("SELECT m.*,c.name AS category_name,m.current_value-m.starting_value AS change,(SELECT json_agg(json_build_object('id',r.id,'value',r.value,'note',r.note,'recordedAt',r.recorded_at) ORDER BY r.recorded_at DESC) FROM lifeos.measurement_readings r WHERE r.measurement_id=m.id) AS readings FROM lifeos.measurements m JOIN lifeos.measurement_categories c ON c.id=m.category_id WHERE m.owner_id=? AND m.archived_at IS NULL ORDER BY m.created_at DESC",await ownerFor(userId(request))));
  app.post("/api/measurements",async(request,reply)=>{const body=parseBody(measurementInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const row=await db.get("INSERT INTO lifeos.measurements(owner_id,goal_id,category_id,name,description,unit,starting_value,current_value,target_value) SELECT ?,?,c.id,?,?,?,?,?,? FROM lifeos.measurement_categories c WHERE c.id=? AND c.owner_id=? AND c.archived_at IS NULL AND (?::uuid IS NULL OR EXISTS(SELECT 1 FROM lifeos.goals g WHERE g.id=? AND g.owner_id=?)) RETURNING *",owner,body.goalId??null,body.name,body.description??null,body.unit??null,body.startingValue??null,body.startingValue??null,body.targetValue??null,body.categoryId,owner,body.goalId??null,body.goalId??null,owner);if(!row)return reply.code(400).send({error:"category or goal is invalid"});return reply.code(201).send(row);});
  app.post("/api/measurements/:id/readings",async(request,reply)=>{const body=parseBody(readingInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const id=(request.params as {id:string}).id;const result=await db.transaction(async()=>{const measurement=await db.get("SELECT id FROM lifeos.measurements WHERE id=? AND owner_id=? AND archived_at IS NULL FOR UPDATE",id,owner);if(!measurement)return null;const reading=await db.get("INSERT INTO lifeos.measurement_readings(measurement_id,value,note,recorded_at) VALUES(?,?,?,COALESCE(?::timestamptz,now())) RETURNING *",id,body.value,body.note??null,body.recordedAt??null);await db.run("UPDATE lifeos.measurements SET current_value=?,updated_at=now() WHERE id=?",body.value,id);return reading;});if(!result)return reply.code(404).send({error:"measurement not found"});return reply.code(201).send(result);});

  app.get("/api/reflections",async(request)=>db.all("SELECT * FROM lifeos.reflections WHERE owner_id=? ORDER BY recorded_at DESC",await ownerFor(userId(request))));
  app.get("/api/reflections/prompts",async()=>["What did I learn?","What challenged me, and how did I respond?","What am I proud of?","What could I do differently next time?","What evidence shows that I've grown?"]);
  app.post("/api/reflections",async(request,reply)=>{const body=parseBody(reflectionInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const row=await db.get("INSERT INTO lifeos.reflections(owner_id,goal_id,title,content,recorded_at) SELECT ?,?, ?,?,COALESCE(?::timestamptz,now()) WHERE ?::uuid IS NULL OR EXISTS(SELECT 1 FROM lifeos.goals WHERE id=? AND owner_id=?) RETURNING *",owner,body.goalId??null,body.title??null,body.content,body.recordedAt??null,body.goalId??null,body.goalId??null,owner);if(!row)return reply.code(400).send({error:"goal not found"});return reply.code(201).send(row);});
  app.get("/api/memories",async(request)=>db.all("SELECT * FROM lifeos.memories WHERE owner_id=? ORDER BY recorded_at DESC",await ownerFor(userId(request))));
  app.post("/api/memories",async(request,reply)=>{const body=parseBody(memoryInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const row=await db.get("INSERT INTO lifeos.memories(owner_id,goal_id,title,description,recorded_at) SELECT ?,?,?,?,COALESCE(?::timestamptz,now()) WHERE ?::uuid IS NULL OR EXISTS(SELECT 1 FROM lifeos.goals WHERE id=? AND owner_id=?) RETURNING *",owner,body.goalId??null,body.title,body.description??null,body.recordedAt??null,body.goalId??null,body.goalId??null,owner);if(!row)return reply.code(400).send({error:"goal not found"});return reply.code(201).send(row);});
  app.post("/api/evidence/files",async(request,reply)=>{const body=parseBody(evidenceInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));if(!body.storagePath.startsWith(`${owner}/`)||body.storagePath.split("/").includes(".."))return reply.code(400).send({error:"storagePath must be inside this owner's private storage prefix"});const row=await db.get("INSERT INTO lifeos.evidence_files(owner_id,file_name,storage_path,file_type,file_size,mime_type) VALUES(?,?,?,?,?,?) RETURNING id,file_name AS \"fileName\",storage_path AS \"storagePath\",file_type AS \"fileType\",file_size AS \"fileSize\",mime_type AS \"mimeType\",uploaded_at AS \"uploadedAt\"",owner,body.fileName,body.storagePath,body.fileType??null,body.fileSize??null,body.mimeType??null);return reply.code(201).send(row);});
  app.post("/api/evidence/files/:id/links",async(request,reply)=>{const body=parseBody(evidenceLinkInput,request,reply);if(!body)return;const owner=await ownerFor(userId(request));const fileId=(request.params as {id:string}).id;const linked=await db.transaction(async()=>{if(!await db.get("SELECT id FROM lifeos.evidence_files WHERE id=? AND owner_id=?",fileId,owner))return "missing_file";const target=body.targetType==="mission_completion"?await db.get("SELECT c.id FROM lifeos.mission_completions c JOIN lifeos.missions m ON m.id=c.mission_id WHERE c.id=? AND m.owner_id=?",body.targetId,owner):await db.get(`SELECT id FROM lifeos.${body.targetType==="achievement"?"achievements":body.targetType==="memory"?"memories":"reflections"} WHERE id=? AND owner_id=?`,body.targetId,owner);if(!target)return "missing_target";await db.run("INSERT INTO lifeos.evidence_links(evidence_file_id,target_type,target_id) VALUES(?,?,?) ON CONFLICT DO NOTHING",fileId,body.targetType,body.targetId);return "ok";});if(linked==="missing_file")return reply.code(404).send({error:"evidence file not found"});if(linked==="missing_target")return reply.code(404).send({error:"record not found"});return {linked:true,fileId,targetType:body.targetType,targetId:body.targetId};});
  app.get("/api/evidence/files/:id",async(request,reply)=>{const owner=await ownerFor(userId(request));const fileId=(request.params as {id:string}).id;const file=await db.get("SELECT id,file_name AS \"fileName\",storage_path AS \"storagePath\",file_type AS \"fileType\",file_size AS \"fileSize\",mime_type AS \"mimeType\",uploaded_at AS \"uploadedAt\" FROM lifeos.evidence_files WHERE id=? AND owner_id=?",fileId,owner);if(!file)return reply.code(404).send({error:"evidence file not found"});return file;});

  app.get("/api/goals/:id/progress",async(request,reply)=>{
    const owner=await ownerFor(userId(request));const goalId=(request.params as {id:string}).id;
    if(!await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=?",goalId,owner))return reply.code(404).send({error:"goal not found"});
    const chapters=await db.all(`SELECT c.id,c.title,c.position,c.progress_weight AS weight,c.status,
      CASE WHEN EXISTS(SELECT 1 FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false) THEN
        COALESCE((SELECT SUM(m.progress_weight * CASE WHEN m.status='completed' THEN 1 ELSE 0 END)/NULLIF(SUM(m.progress_weight),0) FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false),0)
      ELSE COALESCE((SELECT count(*) FILTER(WHERE x.done)::numeric/NULLIF(count(*),0) FROM (SELECT m.id,EXISTS(SELECT 1 FROM lifeos.mission_completions mc WHERE mc.mission_id=m.id AND mc.status='completed') AS done FROM lifeos.missions m WHERE m.chapter_id=c.id AND m.status<>'archived') x),0) END AS progress
      FROM lifeos.journey_chapters c JOIN lifeos.goals g ON g.id=c.goal_id AND g.current_journey_version_id=c.journey_version_id WHERE c.goal_id=? ORDER BY c.position`,goalId) as Array<{id:string;title:string;position:number;weight:number;status:string;progress:number}>;
    const totals=await db.get("SELECT count(*) FILTER(WHERE EXISTS(SELECT 1 FROM lifeos.mission_completions c WHERE c.mission_id=m.id AND c.status='completed'))::int AS completed_missions,count(*)::int AS total_missions FROM lifeos.missions m WHERE goal_id=? AND status<>'archived'",goalId) as {completed_missions:number;total_missions:number};
    const completedChapters=chapters.filter(c=>Number(c.progress)>=1).length;const totalWeight=chapters.reduce((a,c)=>a+Number(c.weight),0);const completionPercent=totalWeight?Math.round(100*chapters.reduce((a,c)=>a+Number(c.weight)*Number(c.progress),0)/totalWeight):0;
    const milestones=await db.get("SELECT count(*) FILTER(WHERE m.status='completed')::int AS completed,count(*)::int AS total FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id WHERE c.goal_id=? AND c.journey_version_id=(SELECT current_journey_version_id FROM lifeos.goals WHERE id=?) AND m.is_retired=false",goalId,goalId) as {completed:number;total:number};
    return {goalId,completionPercent,completedChapters,totalChapters:chapters.length,completedMilestones:milestones.completed,totalMilestones:milestones.total,...totals,chapters:chapters.map(c=>({...c,progressPercent:Math.round(Number(c.progress)*100)}))};
  });
  app.get("/api/goals/:id/progress/history",async(request,reply)=>{const owner=await ownerFor(userId(request));const goalId=(request.params as {id:string}).id;if(!await db.get("SELECT id FROM lifeos.goals WHERE id=? AND owner_id=?",goalId,owner))return reply.code(404).send({error:"goal not found"});return db.all("SELECT * FROM lifeos.progress_snapshots WHERE goal_id=? ORDER BY snapshot_at DESC LIMIT 365",goalId);});
  app.post("/api/goals/:id/progress/snapshots",async(request,reply)=>{const owner=await ownerFor(userId(request));const goalId=(request.params as {id:string}).id;const snapshot=await db.get(`WITH chapter_progress AS (
      SELECT c.id,c.progress_weight,
        CASE WHEN EXISTS(SELECT 1 FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false) THEN COALESCE((SELECT SUM(m.progress_weight*CASE WHEN m.status='completed' THEN 1 ELSE 0 END)/NULLIF(SUM(m.progress_weight),0) FROM lifeos.journey_milestones m WHERE m.chapter_id=c.id AND m.is_retired=false),0)
        ELSE COALESCE((SELECT count(*) FILTER(WHERE x.done)::numeric/NULLIF(count(*),0) FROM (SELECT EXISTS(SELECT 1 FROM lifeos.mission_completions mc WHERE mc.mission_id=mi.id AND mc.status='completed') AS done FROM lifeos.missions mi WHERE mi.chapter_id=c.id AND mi.status<>'archived') x),0) END AS progress
      FROM lifeos.journey_chapters c JOIN lifeos.goals g ON g.id=c.goal_id AND g.current_journey_version_id=c.journey_version_id WHERE c.goal_id=?
    ) INSERT INTO lifeos.progress_snapshots(owner_id,goal_id,completion_percent,completed_chapters,total_chapters,completed_milestones,total_milestones,completed_missions,total_missions,measurement_summary)
      SELECT ?,?,COALESCE(ROUND(100*(SELECT SUM(progress_weight*progress)/NULLIF(SUM(progress_weight),0) FROM chapter_progress),2),0),
      COALESCE((SELECT count(*) FROM chapter_progress WHERE progress>=1),0),(SELECT count(*) FROM chapter_progress),
      COALESCE((SELECT count(*) FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id WHERE c.goal_id=? AND c.journey_version_id=(SELECT current_journey_version_id FROM lifeos.goals WHERE id=?) AND m.is_retired=false AND m.status='completed'),0),
      COALESCE((SELECT count(*) FROM lifeos.journey_milestones m JOIN lifeos.journey_chapters c ON c.id=m.chapter_id WHERE c.goal_id=? AND c.journey_version_id=(SELECT current_journey_version_id FROM lifeos.goals WHERE id=?) AND m.is_retired=false),0),
      COALESCE((SELECT count(DISTINCT m.id) FROM lifeos.missions m JOIN lifeos.mission_completions c ON c.mission_id=m.id AND c.status='completed' WHERE m.goal_id=?),0),
      COALESCE((SELECT count(*) FROM lifeos.missions WHERE goal_id=? AND status<>'archived'),0),
      COALESCE((SELECT jsonb_object_agg(id::text,current_value) FROM lifeos.measurements WHERE goal_id=? AND owner_id=? AND archived_at IS NULL),'{}'::jsonb)
      WHERE EXISTS(SELECT 1 FROM lifeos.goals WHERE id=? AND owner_id=?) RETURNING *`,goalId,owner,goalId,goalId,goalId,goalId,goalId,goalId,goalId,goalId,owner,goalId,owner);
    if(!snapshot)return reply.code(404).send({error:"goal not found"});return reply.code(201).send(snapshot);});

  app.get("/api/profile",async(request)=>{const owner=await ownerFor(userId(request));return await db.get("SELECT o.id,o.display_name AS \"displayName\",o.is_guest AS \"isGuest\",o.onboarding_status AS \"onboardingStatus\",p.bio,p.avatar_url AS \"avatarUrl\",p.timezone,up.theme,up.notification_settings AS \"notificationSettings\",up.display_settings AS \"displaySettings\",up.preferences FROM lifeos.owners o LEFT JOIN lifeos.profiles p ON p.owner_id=o.id LEFT JOIN lifeos.user_preferences up ON up.owner_id=o.id WHERE o.id=?",owner);});
  app.patch("/api/profile",async(request,reply)=>{const body=parseBody(z.object({displayName:z.string().trim().min(1).max(100).optional(),bio:z.string().max(4000).optional(),timezone:z.string().max(100).optional(),theme:z.string().max(20).optional(),preferences:z.record(z.string(),z.unknown()).optional()}),request,reply);if(!body)return;const owner=await ownerFor(userId(request));await db.transaction(async()=>{if(body.displayName!==undefined)await db.run("UPDATE lifeos.owners SET display_name=?,updated_at=now() WHERE id=?",body.displayName,owner);if(body.bio!==undefined||body.timezone!==undefined)await db.run("UPDATE lifeos.profiles SET bio=COALESCE(?,bio),timezone=COALESCE(?,timezone),updated_at=now() WHERE owner_id=?",body.bio??null,body.timezone??null,owner);if(body.theme!==undefined||body.preferences!==undefined)await db.run("UPDATE lifeos.user_preferences SET theme=COALESCE(?,theme),preferences=COALESCE(?::jsonb,preferences),updated_at=now() WHERE owner_id=?",body.theme??null,body.preferences?JSON.stringify(body.preferences):null,owner);});return reply.send(await db.get("SELECT o.id,o.display_name AS \"displayName\",p.bio,p.timezone,up.theme,up.preferences FROM lifeos.owners o JOIN lifeos.profiles p ON p.owner_id=o.id JOIN lifeos.user_preferences up ON up.owner_id=o.id WHERE o.id=?",owner));});
  app.get("/api/records",async(request)=>{const owner=await ownerFor(userId(request));const [reflections,memories,achievements]=await Promise.all([db.all("SELECT id,'reflection' AS type,title,content AS description,recorded_at AS date,created_at FROM lifeos.reflections WHERE owner_id=? AND status='active'",owner),db.all("SELECT id,'memory' AS type,title,description,recorded_at AS date,created_at FROM lifeos.memories WHERE owner_id=? AND status='active'",owner),db.all("SELECT id,'achievement' AS type,title,description,unlocked_at AS date,created_at FROM lifeos.achievements WHERE owner_id=? AND status='unlocked'",owner)]);return {records:[...reflections,...memories,...achievements].sort((a,b)=>String((b as {date:string}).date).localeCompare(String((a as {date:string}).date)))};});
}
