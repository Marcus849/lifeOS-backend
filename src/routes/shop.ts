import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/database.js";
import { authenticate } from "../auth.js";
import { idParam, imageSource, parseBody, userId } from "../http.js";

const personalItemSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(500),
  image: imageSource.optional(),
  price: z.number().int().min(0).max(1_000_000),
});
const purchaseSchema = z.object({ quantity: z.number().int().min(1).max(99).default(1) });

// Thrown to roll back a purchase whose gold was already deducted.
class OutOfStock extends Error {}

export type ShopItemRow = { id: number; name: string; description: string | null; item_type: string; price: number; rarity: string | null; stock: number | null; status: string; icon: string | null; image_url: string | null; effect_label: string | null; is_featured: number; owner_user_id: number | null };

export function serializeItem(row: ShopItemRow, owned = 0) {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon ?? (row.image_url ? "" : "◇"),
    image: row.image_url ?? undefined,
    rarity: row.rarity ?? "CUSTOM",
    description: row.description ?? "",
    price: row.price,
    itemType: row.item_type,
    effect: row.effect_label,
    stock: row.stock,
    isPersonal: row.owner_user_id !== null,
    owned,
  };
}

async function visibleItem(user: number, itemId: number | null) {
  return itemId ? await db.get("SELECT * FROM shop_items WHERE id = ? AND status = 'active' AND (owner_user_id IS NULL OR owner_user_id = ?)", itemId, user) as ShopItemRow | undefined : undefined;
}

export async function shopRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // Returns every tab the shop screen shows: FEATURED, ALL, ITEMS, ARMOR and PERSONAL (the user's own reward items).
  app.get("/api/shop", async (request) => {
    const user = userId(request);
    const wallet = await db.get("SELECT gold FROM player_wallet WHERE user_id = ?", user) as { gold: number };
    const rows = await db.all("SELECT * FROM shop_items WHERE status = 'active' AND (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY id", user) as ShopItemRow[];
    const owned = new Map((await db.all("SELECT item_id, quantity FROM user_inventory WHERE user_id = ?", user) as { item_id: number; quantity: number }[]).map((row) => [row.item_id, row.quantity]));
    const items = rows.map((row) => ({ row, item: serializeItem(row, owned.get(row.id) ?? 0) }));
    const catalog = items.filter(({ row }) => row.owner_user_id === null);
    return {
      gold: wallet.gold,
      sections: {
        FEATURED: catalog.filter(({ row }) => row.is_featured).map(({ item }) => item),
        ALL: catalog.map(({ item }) => item),
        ITEMS: catalog.filter(({ row }) => row.item_type === "item").map(({ item }) => item),
        ARMOR: catalog.filter(({ row }) => row.item_type === "armor").map(({ item }) => item),
        PERSONAL: items.filter(({ row }) => row.owner_user_id !== null).map(({ item }) => item),
      },
    };
  });

  // Personal rewards the user sets for themselves (e.g. "Movie night — 200 coins").
  app.post("/api/shop/items", async (request, reply) => {
    const body = parseBody(personalItemSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const row = await db.get("INSERT INTO shop_items (name, description, item_type, price, rarity, icon, image_url, owner_user_id) VALUES (?, ?, 'custom', ?, 'CUSTOM', ?, ?, ?) RETURNING *",
      body.name, body.description, body.price, body.image ? "" : "◇", body.image ?? null, user);
    return reply.code(201).send(serializeItem(row as ShopItemRow));
  });

  app.delete("/api/shop/items/:id", async (request, reply) => {
    if (!await db.run("UPDATE shop_items SET status = 'deleted' WHERE id = ? AND owner_user_id = ? AND status = 'active'", idParam(request), userId(request))) return reply.code(404).send({ error: "personal item not found" });
    return reply.code(204).send();
  });

  app.post("/api/shop/items/:id/purchase", async (request, reply) => {
    const body = parseBody(purchaseSchema, request, reply);
    if (!body) return;
    const user = userId(request);
    const item = await visibleItem(user, idParam(request));
    if (!item) return reply.code(404).send({ error: "item not found" });
    const cost = item.price * body.quantity;
    // Gold and stock are checked in the UPDATEs themselves so concurrent purchases can't overspend or oversell.
    const result = await db.transaction(async () => {
      const wallet = await db.get("UPDATE player_wallet SET gold = gold - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND gold >= ? RETURNING gold", cost, user, cost) as { gold: number } | undefined;
      if (!wallet) return { error: "gold" as const };
      let stock = item.stock;
      if (stock !== null) {
        const updated = await db.get("UPDATE shop_items SET stock = stock - ? WHERE id = ? AND stock >= ? RETURNING stock", body.quantity, item.id, body.quantity) as { stock: number } | undefined;
        if (!updated) throw new OutOfStock();
        stock = updated.stock;
      }
      await db.run("INSERT INTO gold_transactions (user_id, amount, transaction_type, source_type, source_id) VALUES (?, ?, 'spent', 'shop_item', ?)", user, -cost, item.id);
      const inventory = await db.get("INSERT INTO user_inventory (user_id, item_id, quantity, purchased_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id, item_id) DO UPDATE SET quantity = user_inventory.quantity + excluded.quantity, purchased_at = excluded.purchased_at, updated_at = CURRENT_TIMESTAMP RETURNING quantity",
        user, item.id, body.quantity) as { quantity: number };
      return { gold: wallet.gold, stock, quantity: inventory.quantity };
    }).catch((error) => { if (error instanceof OutOfStock) return { error: "stock" as const }; throw error; });
    if (result.error === "stock") return reply.code(409).send({ error: "not enough stock" });
    if (result.error === "gold") {
      const wallet = await db.get("SELECT gold FROM player_wallet WHERE user_id = ?", user) as { gold: number };
      return reply.code(402).send({ error: "not enough coins", gold: wallet.gold, cost });
    }
    return { gold: result.gold, item: serializeItem({ ...item, stock: result.stock }, result.quantity) };
  });
}
