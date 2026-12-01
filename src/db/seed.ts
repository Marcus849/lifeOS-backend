import { db } from "./database.js";

// Catalog content shown by the frontend (profile, shop and side quest screens). Seeding is idempotent.

const titles = [
  { name: "FIRST STEP", description: "Awarded for beginning the journey and taking action.", bonus: "5% STARTER XP", requiredLevel: 1 },
  { name: "SUPER RUNNER", description: "For operators who keep moving when the path gets difficult.", bonus: "10% XP BOOST", requiredLevel: 1 },
  { name: "BOSS BREAKER", description: "Earned by overcoming a major challenge.", bonus: "8% BOSS DAMAGE", requiredLevel: 1 },
];

const classes = [
  { name: "MAGE", description: "A strategic class built around focus and deliberate progress.", bonus: "15% MP REGEN" },
  { name: "RUNNER", description: "A momentum class for fast, consistent operators.", bonus: "10% STREAK XP" },
  { name: "GUARDIAN", description: "A resilient class built to protect long-term progress.", bonus: "10% STREAK SHIELD" },
];

const abilities = [
  { name: "BLADE FOCUS", icon: "⚔️", rarity: "RARE", description: "Sharpens attention for the next meaningful action.", cooldownSeconds: 86400, cooldownLabel: "24 HOURS" },
  { name: "XP SURGE", icon: "⚡", rarity: "EPIC", description: "Temporarily increases earned experience.", cooldownSeconds: 43200, cooldownLabel: "12 HOURS" },
  { name: "SECOND WIND", icon: "🌬️", rarity: "RARE", description: "Restores momentum after an interrupted run.", cooldownSeconds: 172800, cooldownLabel: "48 HOURS" },
  { name: "STREAK GUARD", icon: "🛡️", rarity: "LEGENDARY", description: "Protects a streak from one missed day.", cooldownSeconds: 604800, cooldownLabel: "7 DAYS" },
  { name: "DEEP WORK", icon: "🧠", rarity: "EPIC", description: "Creates a focused window for difficult work.", cooldownSeconds: 86400, cooldownLabel: "24 HOURS" },
];

// itemType drives the shop tabs: "item" → ITEMS, "armor" → ARMOR. Every catalog item is listed under ALL.
const shopItems = [
  { name: "XP BOOST", icon: "⚡", rarity: "A", itemType: "item", featured: true, price: 80, effectLabel: "ONE USE", description: "Accelerates your next mission and gets momentum moving again." },
  { name: "STREAK SHIELD", icon: "🛡️", rarity: "S", itemType: "armor", featured: true, price: 60, effectLabel: "ONE USE", description: "Protects one day of progress when real life interrupts the run." },
  { name: "NEON FRAME", icon: "🔷", rarity: "B", itemType: "armor", featured: true, price: 100, effectLabel: "PASSIVE", description: "A bright profile frame for operators who keep showing up." },
  { name: "CYBER CAT", icon: "🐱", rarity: "SS", itemType: "companion", featured: true, price: 150, effectLabel: "PASSIVE", description: "A small digital companion with an unusually sharp eye for patterns." },
  { name: "FOCUS CORE", icon: "💠", rarity: "SSS", itemType: "armor", featured: false, price: 240, effectLabel: "PASSIVE", description: "A rare focus protocol for protecting your best working hours." },
  { name: "RESTORE KIT", icon: "🔋", rarity: "C", itemType: "item", featured: false, price: 45, effectLabel: "ONE USE", description: "Recharges a tired system before the next meaningful push." },
];

const sideQuests = [
  { slug: "next-step", title: "CLARIFY YOUR NEXT STEP", description: "Turn one vague goal into a clear, actionable next step.", purpose: "Reduce uncertainty by naming the smallest useful move.", objective: "Write one sentence beginning with: My next step is...", time: "3 MIN", difficulty: "EASY", xp: 20, category: "DIRECTION", prompt: "My next step is..." },
  { slug: "one-minute", title: "EXPLAIN ONE IDEA", description: "Practise explaining something you know in one minute.", purpose: "Build confidence and notice where your thinking becomes unclear.", objective: "Explain one idea simply, as if speaking to a curious friend.", time: "5 MIN", difficulty: "EASY", xp: 25, category: "CONFIDENCE", prompt: "The idea I can explain is..." },
  { slug: "reset-space", title: "RESET ONE SPACE", description: "Make one small part of your environment easier to use.", purpose: "Remove a little friction from the place where you work or rest.", objective: "Choose one surface, drawer, or digital folder and reset it.", time: "10 MIN", difficulty: "EASY", xp: 30, category: "DISCIPLINE", prompt: "I reset... and it feels..." },
  { slug: "energy-check", title: "READ YOUR ENERGY", description: "Notice what is helping or draining your energy today.", purpose: "Spot a pattern you can respond to instead of pushing through blindly.", objective: "Name one energy source and one energy drain from today.", time: "4 MIN", difficulty: "EASY", xp: 20, category: "MIND", prompt: "My energy source is... My energy drain is..." },
];

export async function seedCatalog() {
  await db.transaction(async () => {
    await db.run(`
      INSERT INTO levels (level, xp_required, growth_points_reward) VALUES
        (1, 0, 0), (2, 1000, 2), (3, 2500, 2), (4, 5000, 3), (5, 8500, 3),
        (6, 13000, 4), (7, 19000, 4), (8, 27000, 5), (9, 37000, 5), (10, 50000, 6)
      ON CONFLICT (level) DO NOTHING
    `);
    // INSERT ... SELECT can't infer parameter types from the target columns, hence the casts.
    for (const title of titles) {
      await db.run("INSERT INTO titles (name, description, bonus, required_level) SELECT ?::text, ?::text, ?::text, ?::integer WHERE NOT EXISTS (SELECT 1 FROM titles WHERE name = ?)", title.name, title.description, title.bonus, title.requiredLevel, title.name);
    }
    for (const entry of classes) {
      await db.run("INSERT INTO classes (name, description, bonus) SELECT ?::text, ?::text, ?::text WHERE NOT EXISTS (SELECT 1 FROM classes WHERE name = ?)", entry.name, entry.description, entry.bonus, entry.name);
    }
    for (const ability of abilities) {
      await db.run("INSERT INTO abilities (name, description, icon, rarity, cooldown_seconds, cooldown_label) SELECT ?::text, ?::text, ?::text, ?::text, ?::integer, ?::text WHERE NOT EXISTS (SELECT 1 FROM abilities WHERE name = ?)", ability.name, ability.description, ability.icon, ability.rarity, ability.cooldownSeconds, ability.cooldownLabel, ability.name);
    }
    for (const item of shopItems) {
      await db.run("INSERT INTO shop_items (name, description, item_type, price, rarity, icon, effect_label, is_featured) SELECT ?::text, ?::text, ?::text, ?::integer, ?::text, ?::text, ?::text, ?::integer WHERE NOT EXISTS (SELECT 1 FROM shop_items WHERE name = ? AND owner_user_id IS NULL)", item.name, item.description, item.itemType, item.price, item.rarity, item.icon, item.effectLabel, item.featured ? 1 : 0, item.name);
    }
    for (const quest of sideQuests) {
      await db.run("INSERT INTO side_quests (slug, title, description, purpose, objective, time_label, difficulty, xp_reward, category, prompt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING", quest.slug, quest.title, quest.description, quest.purpose, quest.objective, quest.time, quest.difficulty, quest.xp, quest.category, quest.prompt);
    }
  });
}
