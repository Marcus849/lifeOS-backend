import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { imageSource, parseBody, toIso, userId } from "../http.js";
import { ABILITY_SLOT_COUNT, INVENTORY_SLOT_COUNT, currentStreak, nextLevelXp, rankForLevel } from "../services/progression.js";
import { STAT_TYPES } from "../types.js";

const FONTS = ["ORBITRON / RAJDHANI", "SHARE TECH / RAJDHANI", "CLASSIC / SYSTEM"] as const;
const LANGUAGES = ["ENGLISH", "SPANISH", "FRENCH", "GERMAN"] as const;
const TIME_ZONES = ["SYSTEM DEFAULT", "UTC", "US / EASTERN", "US / PACIFIC", "EUROPE / LONDON"] as const;

const profileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(25).optional(),
  profileImage: imageSource.nullable().optional(),
  titleId: z.number().int().positive().nullable().optional(),
  classId: z.number().int().positive().nullable().optional(),
});
const spendSchema = z.object({ amount: z.number().int().min(1).max(1000).default(1) });
const slotSchema = z.object({ id: z.number().int().positive().nullable() });
const favoriteSchema = z.object({ type: z.enum(["ability", "item"]), id: z.number().int().positive(), favorite: z.boolean() });
const settingsSchema = z.object({
  font: z.enum(FONTS),
  language: z.enum(LANGUAGES),
  timeZone: z.enum(TIME_ZONES),
  soundEnabled: z.boolean(),
  notificationsEnabled: z.boolean(),
  dailyReminder: z.boolean(),
  reducedMotion: z.boolean(),
}).partial();

type AbilityRow = { id: number; name: string; icon: string | null; rarity: string | null; description: string | null; cooldown_label: string | null };
type ShopItemRow = { id: number; name: string; description: string | null; item_type: string; price: number; rarity: string | null; stock: number | null; status: string; icon: string | null; image_url: string | null; effect_label: string | null; is_featured: number; owner_user_id: number | null };

function serializeItem(row: ShopItemRow, owned = 0) {
  return { id: row.id, name: row.name, icon: row.icon ?? (row.image_url ? "" : "◇"), image: row.image_url ?? undefined, rarity: row.rarity ?? "CUSTOM", description: row.description ?? "", price: row.price, itemType: row.item_type, effect: row.effect_label, stock: row.stock, isPersonal: row.owner_user_id !== null, owned };
}

function serializeAbility(row: AbilityRow) {
  return { id: row.id, name: row.name, icon: row.icon, rarity: row.rarity, description: row.description, cooldown: row.cooldown_label };
}

function slotIndex(raw: string, count: number) {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value < count ? value : null;
}

export async function buildProfile(user: number) {
  const account = await db.get("SELECT id, username, email, account_status, created_at FROM users WHERE id = ?", user) as { id: number; username: string; email: string; account_status: string; created_at: string };
  const profile = await db.get(`SELECT p.display_name, p.avatar_image_url, t.id AS title_id, t.name AS title_name, t.bonus AS title_bonus, c.id AS class_id, c.name AS class_name, c.bonus AS class_bonus
    FROM profiles p LEFT JOIN titles t ON t.id = p.title_id LEFT JOIN classes c ON c.id = p.class_id WHERE p.user_id = ?`, user) as { display_name: string; avatar_image_url: string | null; title_id: number | null; title_name: string | null; title_bonus: string | null; class_id: number | null; class_name: string | null; class_bonus: string | null };
  const progress = await db.get("SELECT current_xp AS xp, current_level AS level FROM player_progress WHERE user_id = ?", user) as { xp: number; level: number };
  const wallet = await db.get("SELECT gold FROM player_wallet WHERE user_id = ?", user) as { gold: number };
  const resources = await db.get("SELECT current_hp, max_hp, current_mp, max_mp FROM player_resources WHERE user_id = ?", user) as { current_hp: number; max_hp: number; current_mp: number; max_mp: number };
  const stats = await db.get("SELECT mind, body, will, spirit, influence, growth_points FROM user_stats WHERE user_id = ?", user) as Record<(typeof STAT_TYPES)[number] | "growth_points", number>;
  const abilitySlots = await db.all("SELECT s.slot_index, a.id, a.name, a.icon, a.rarity, a.description, a.cooldown_label FROM ability_slots s LEFT JOIN abilities a ON a.id = s.ability_id WHERE s.user_id = ? ORDER BY s.slot_index", user) as (AbilityRow & { slot_index: number })[];
  const inventorySlots = await db.all("SELECT s.slot_index, i.*, COALESCE(inv.quantity, 0) AS owned FROM inventory_slots s LEFT JOIN shop_items i ON i.id = s.item_id LEFT JOIN user_inventory inv ON inv.item_id = s.item_id AND inv.user_id = s.user_id WHERE s.user_id = ? ORDER BY s.slot_index", user) as (ShopItemRow & { slot_index: number; owned: number })[];
  const favorites = await db.all("SELECT favorite_type, ref_id FROM favorites WHERE user_id = ?", user) as { favorite_type: "ability" | "item"; ref_id: number }[];
  const isGuest = account.account_status === "guest";
  return {
    user: { id: account.id, username: account.username, email: isGuest ? null : account.email, isGuest, createdAt: toIso(account.created_at) },
    displayName: profile.display_name,
    profileImage: profile.avatar_image_url,
    level: progress.level,
    xp: progress.xp,
    nextLevelXp: await nextLevelXp(progress.level),
    rank: rankForLevel(progress.level),
    gold: wallet.gold,
    hp: { current: resources.current_hp, max: resources.max_hp },
    mp: { current: resources.current_mp, max: resources.max_mp },
    title: profile.title_id ? { id: profile.title_id, name: profile.title_name, bonus: profile.title_bonus } : null,
    class: profile.class_id ? { id: profile.class_id, name: profile.class_name, bonus: profile.class_bonus } : null,
    streak: await currentStreak(user),
    stats: { MIND: stats.mind, BODY: stats.body, WILL: stats.will, SPIRIT: stats.spirit, INFLUENCE: stats.influence },
    growthPoints: stats.growth_points,
    abilitySlots: abilitySlots.map((slot) => (slot.id ? serializeAbility(slot) : null)),
    inventorySlots: inventorySlots.map((slot) => (slot.id ? serializeItem(slot, slot.owned) : null)),
    favorites: {
      abilities: favorites.filter((entry) => entry.favorite_type === "ability").map((entry) => entry.ref_id),
      items: favorites.filter((entry) => entry.favorite_type === "item").map((entry) => entry.ref_id),
    },
  };
}

async function serializeSettings(user: number) {
  const row = await db.get("SELECT * FROM user_settings WHERE user_id = ?", user) as { font: string; language: string; time_zone: string; sound_enabled: number; notifications_enabled: number; daily_reminder: number; reduced_motion: number };
  return { font: row.font, language: row.language, timeZone: row.time_zone, soundEnabled: Boolean(row.sound_enabled), notificationsEnabled: Boolean(row.notifications_enabled), dailyReminder: Boolean(row.daily_reminder), reducedMotion: Boolean(row.reduced_motion) };
}

export async function profileRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/api/profile", async (request) => buildProfile(userId(request)));

  app.patch("/api/profile", async (request, reply) => {
    const body = parseBody(profileUpdateSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    if (body.titleId) {
      const title = await db.get("SELECT required_level FROM titles WHERE id = ?", body.titleId) as { required_level: number } | undefined;
      const progress = await db.get("SELECT current_level FROM player_progress WHERE user_id = ?", user) as { current_level: number };
      if (!title) return reply.code(404).send({ error: "title not found" });
      if (title.required_level > progress.current_level) return reply.code(403).send({ error: `this title unlocks at level ${title.required_level}` });
    }
    if (body.classId && !await db.get("SELECT 1 FROM classes WHERE id = ?", body.classId)) return reply.code(404).send({ error: "class not found" });
    const updates: [string, unknown][] = [];
    if (body.displayName !== undefined) updates.push(["display_name", body.displayName]);
    if (body.profileImage !== undefined) updates.push(["avatar_image_url", body.profileImage]);
    if (body.titleId !== undefined) updates.push(["title_id", body.titleId]);
    if (body.classId !== undefined) updates.push(["class_id", body.classId]);
    if (updates.length) {
      await db.run(`UPDATE profiles SET ${updates.map(([column]) => `${column} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`, ...updates.map(([, value]) => value), user);
    }
    return buildProfile(user);
  });

  // Everything the title/class pickers and the ability/item databases list.
  app.get("/api/profile/catalog", async (request) => {
    const user = userId(request);
    const level = (await db.get("SELECT current_level FROM player_progress WHERE user_id = ?", user) as { current_level: number }).current_level;
    const titles = await db.all("SELECT id, name, description, bonus, required_level FROM titles ORDER BY required_level, id") as { id: number; name: string; description: string; bonus: string; required_level: number }[];
    const classes = await db.all("SELECT id, name, description, bonus FROM classes ORDER BY id");
    const abilities = await db.all("SELECT id, name, icon, rarity, description, cooldown_label FROM abilities ORDER BY id") as AbilityRow[];
    const inventory = await db.all("SELECT i.*, inv.quantity AS owned FROM user_inventory inv JOIN shop_items i ON i.id = inv.item_id WHERE inv.user_id = ? AND inv.quantity > 0 ORDER BY inv.updated_at DESC", user) as (ShopItemRow & { owned: number })[];
    return {
      titles: titles.map((title) => ({ id: title.id, name: title.name, description: title.description, bonus: title.bonus, requiredLevel: title.required_level, unlocked: title.required_level <= level })),
      classes,
      abilities: abilities.map(serializeAbility),
      inventory: inventory.map((item) => serializeItem(item, item.owned)),
    };
  });

  app.post("/api/profile/stats/:stat", async (request, reply) => {
    const body = parseBody(spendSchema, request, reply);
    if (!body) return;
    const stat = (request.params as { stat: string }).stat.toLowerCase();
    if (!(STAT_TYPES as readonly string[]).includes(stat)) return reply.code(404).send({ error: `stat must be one of ${STAT_TYPES.join(", ")}` });
    const user = userId(request);
    const spent = await db.transaction(async () => {
      // The balance check is part of the UPDATE so concurrent requests can't overspend.
      if (!await db.run(`UPDATE user_stats SET ${stat} = ${stat} + ?, growth_points = growth_points - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND growth_points >= ?`, body.amount, body.amount, user, body.amount)) return false;
      await db.run("INSERT INTO stat_transactions (user_id, stat_type, amount, source_type) VALUES (?, ?, ?, 'growth_points')", user, stat, body.amount);
      return true;
    });
    if (!spent) {
      const available = (await db.get("SELECT growth_points FROM user_stats WHERE user_id = ?", user) as { growth_points: number }).growth_points;
      return reply.code(409).send({ error: "not enough growth points", growthPoints: available });
    }
    return buildProfile(user);
  });

  app.put("/api/profile/ability-slots/:slot", async (request, reply) => {
    const body = parseBody(slotSchema, request, reply);
    if (!body) return;
    const slot = slotIndex((request.params as { slot: string }).slot, ABILITY_SLOT_COUNT);
    if (slot === null) return reply.code(404).send({ error: `slot must be 0-${ABILITY_SLOT_COUNT - 1}` });
    if (body.id && !await db.get("SELECT 1 FROM abilities WHERE id = ?", body.id)) return reply.code(404).send({ error: "ability not found" });
    const user = userId(request);
    await db.run("INSERT INTO ability_slots (user_id, slot_index, ability_id) VALUES (?, ?, ?) ON CONFLICT(user_id, slot_index) DO UPDATE SET ability_id = excluded.ability_id", user, slot, body.id);
    return buildProfile(user);
  });

  app.put("/api/profile/inventory-slots/:slot", async (request, reply) => {
    const body = parseBody(slotSchema, request, reply);
    if (!body) return;
    const slot = slotIndex((request.params as { slot: string }).slot, INVENTORY_SLOT_COUNT);
    if (slot === null) return reply.code(404).send({ error: `slot must be 0-${INVENTORY_SLOT_COUNT - 1}` });
    const user = userId(request);
    if (body.id && !await db.get("SELECT 1 FROM user_inventory WHERE user_id = ? AND item_id = ? AND quantity > 0", user, body.id)) return reply.code(409).send({ error: "you don't own that item yet" });
    await db.run("INSERT INTO inventory_slots (user_id, slot_index, item_id) VALUES (?, ?, ?) ON CONFLICT(user_id, slot_index) DO UPDATE SET item_id = excluded.item_id", user, slot, body.id);
    return buildProfile(user);
  });

  app.put("/api/profile/favorites", async (request, reply) => {
    const body = parseBody(favoriteSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    if (body.favorite) await db.run("INSERT INTO favorites (user_id, favorite_type, ref_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", user, body.type, body.id);
    else await db.run("DELETE FROM favorites WHERE user_id = ? AND favorite_type = ? AND ref_id = ?", user, body.type, body.id);
    return (await buildProfile(user)).favorites;
  });

  app.get("/api/settings", async (request) => serializeSettings(userId(request)));

  app.patch("/api/settings", async (request, reply) => {
    const body = parseBody(settingsSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const columns: Record<keyof typeof body, string> = { font: "font", language: "language", timeZone: "time_zone", soundEnabled: "sound_enabled", notificationsEnabled: "notifications_enabled", dailyReminder: "daily_reminder", reducedMotion: "reduced_motion" };
    const entries = (Object.keys(body) as (keyof typeof body)[]).filter((key) => body[key] !== undefined);
    if (entries.length) {
      await db.run(`UPDATE user_settings SET ${entries.map((key) => `${columns[key]} = ?`).join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`,
        ...entries.map((key) => (typeof body[key] === "boolean" ? (body[key] ? 1 : 0) : body[key])), user);
    }
    return serializeSettings(user);
  });
}
