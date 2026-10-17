import { db } from "../db/database.js";
import { todayUtc } from "../http.js";
import type { MissionRank } from "../types.js";

export const ABILITY_SLOT_COUNT = 3;
export const INVENTORY_SLOT_COUNT = 5;

export const MISSION_REWARDS: Record<MissionRank, { xp: number; gold: number }> = {
  F: { xp: 10, gold: 5 },
  D: { xp: 20, gold: 10 },
  C: { xp: 30, gold: 15 },
  B: { xp: 50, gold: 20 },
  A: { xp: 75, gold: 30 },
  S: { xp: 100, gold: 40 },
  SSS: { xp: 150, gold: 60 },
};

export const QUEST_REWARD = { xp: 100, gold: 40 };
export const CHAPTER_CHALLENGE_REWARD = { xp: 300, gold: 150 };

const RANKS_BY_LEVEL = ["F", "F", "D", "D", "C", "B", "A", "S", "SS", "SSS"];
export function rankForLevel(level: number) { return RANKS_BY_LEVEL[Math.min(Math.max(level, 1), RANKS_BY_LEVEL.length) - 1]; }

export async function nextLevelXp(level: number) {
  const next = await db.get("SELECT xp_required FROM levels WHERE level = ?", level + 1) as { xp_required: number } | undefined;
  return next?.xp_required ?? null;
}

async function applyLevelUps(user: number) {
  const progress = await db.get("SELECT current_xp AS xp, current_level AS level FROM player_progress WHERE user_id = ?", user) as { xp: number; level: number };
  const reached = (await db.get("SELECT MAX(level) AS level FROM levels WHERE xp_required <= ?", progress.xp) as { level: number | null }).level ?? 1;
  if (reached <= progress.level) return { level: progress.level, leveledUp: false, growthPointsAwarded: 0 };
  const growth = (await db.get("SELECT COALESCE(SUM(growth_points_reward), 0) AS total FROM levels WHERE level > ? AND level <= ?", progress.level, reached) as { total: number }).total;
  await db.run("UPDATE player_progress SET current_level = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?", reached, user);
  await db.run("UPDATE user_stats SET growth_points = growth_points + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?", growth, user);
  await db.run("INSERT INTO notifications (user_id, type, title, message) VALUES (?, 'level_up', ?, ?)", user, `Level ${reached} reached`, `You earned ${growth} growth points to spend on your stats.`);
  return { level: reached, leveledUp: true, growthPointsAwarded: growth };
}

// Negative amounts reverse an earlier award (e.g. un-completing a mission). Levels are never taken away.
// Call inside db.transaction(): the progress row is locked so concurrent awards can't skip a level-up.
export async function awardRewards(user: number, xp: number, gold: number, sourceType: string, sourceId: number) {
  await db.run("SELECT 1 FROM player_progress WHERE user_id = ? FOR UPDATE", user);
  if (xp !== 0) {
    await db.run("INSERT INTO xp_transactions (user_id, amount, source_type, source_id) VALUES (?, ?, ?, ?)", user, xp, sourceType, sourceId);
    await db.run("UPDATE player_progress SET current_xp = GREATEST(0, current_xp + ?), updated_at = CURRENT_TIMESTAMP WHERE user_id = ?", xp, user);
  }
  if (gold !== 0) {
    await db.run("INSERT INTO gold_transactions (user_id, amount, transaction_type, source_type, source_id) VALUES (?, ?, ?, ?, ?)", user, gold, gold > 0 ? "earned" : "reversed", sourceType, sourceId);
    await db.run("UPDATE player_wallet SET gold = GREATEST(0, gold + ?), updated_at = CURRENT_TIMESTAMP WHERE user_id = ?", gold, user);
  }
  return { xpAwarded: xp, goldAwarded: gold, ...(await applyLevelUps(user)) };
}

// Daily activity streak, counted in UTC days.
export async function recordActivity(user: number) {
  const today = todayUtc();
  await db.run("INSERT INTO streaks (user_id, streak_type, current_streak, longest_streak) VALUES (?, 'daily', 0, 0) ON CONFLICT (user_id, streak_type) DO NOTHING", user);
  const streak = await db.get("SELECT current_streak AS current, longest_streak AS longest, last_completed_date AS last FROM streaks WHERE user_id = ? AND streak_type = 'daily' FOR UPDATE", user) as { current: number; longest: number; last: string | null };
  if (streak.last === today) return;
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const current = streak.last === yesterday ? streak.current + 1 : 1;
  await db.run("UPDATE streaks SET current_streak = ?, longest_streak = ?, last_completed_date = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND streak_type = 'daily'", current, Math.max(current, streak.longest), today, user);
}

export async function currentStreak(user: number) {
  const streak = await db.get("SELECT current_streak AS current, longest_streak AS longest, last_completed_date AS last FROM streaks WHERE user_id = ? AND streak_type = 'daily'", user) as { current: number; longest: number; last: string | null } | undefined;
  if (!streak?.last) return { current: 0, longest: streak?.longest ?? 0, lastActiveDate: null };
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const alive = streak.last === todayUtc() || streak.last === yesterday;
  return { current: alive ? streak.current : 0, longest: streak.longest, lastActiveDate: streak.last };
}

// Creates every per-user row the app expects, plus the starter loadout the profile screen shows.
export async function provisionUser(user: number, displayName: string) {
  await db.run("INSERT INTO profiles (user_id, display_name, title_id) VALUES (?, ?, (SELECT id FROM titles WHERE name = 'FIRST STEP'))", user, displayName);
  await db.run("INSERT INTO player_progress (user_id) VALUES (?)", user);
  await db.run("INSERT INTO player_wallet (user_id) VALUES (?)", user);
  await db.run("INSERT INTO user_stats (user_id) VALUES (?)", user);
  await db.run("INSERT INTO player_resources (user_id) VALUES (?)", user);
  await db.run("INSERT INTO user_settings (user_id) VALUES (?)", user);
  const starterAbility = await db.get("SELECT id FROM abilities WHERE name = 'BLADE FOCUS'") as { id: number } | undefined;
  if (starterAbility) await db.run("INSERT INTO user_abilities (user_id, ability_id, unlocked, unlocked_at) VALUES (?, ?, 1, CURRENT_TIMESTAMP)", user, starterAbility.id);
  for (let slot = 0; slot < ABILITY_SLOT_COUNT; slot += 1) {
    await db.run("INSERT INTO ability_slots (user_id, slot_index, ability_id) VALUES (?, ?, ?)", user, slot, slot === 0 ? starterAbility?.id ?? null : null);
  }
  const starterItems = await db.all("SELECT id FROM shop_items WHERE name IN ('XP BOOST', 'STREAK SHIELD') AND owner_user_id IS NULL ORDER BY price DESC") as { id: number }[];
  for (const item of starterItems) await db.run("INSERT INTO user_inventory (user_id, item_id, quantity, purchased_at) VALUES (?, ?, 1, CURRENT_TIMESTAMP)", user, item.id);
  for (let slot = 0; slot < INVENTORY_SLOT_COUNT; slot += 1) {
    await db.run("INSERT INTO inventory_slots (user_id, slot_index, item_id) VALUES (?, ?, ?)", user, slot, starterItems[slot]?.id ?? null);
  }
}
