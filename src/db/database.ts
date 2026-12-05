import pg from "pg";
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../config.js";

// COUNT/SUM return int8 and numeric, which pg leaves as strings; every value they hold here fits a JS number.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
// Timestamps come back as ISO strings ("2026-10-17T09:30:00.000Z"), the format the frontend expects.
const parseTimestamptz = pg.types.getTypeParser(pg.types.builtins.TIMESTAMPTZ);
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => (parseTimestamptz(value) as Date).toISOString());

if (!config.databaseUrl) throw new Error("DATABASE_URL is not set; add your Postgres connection string to .env");

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.databasePoolSize });

// Queries made inside db.transaction() run on that transaction's client, including ones in helpers it calls.
const transactionClient = new AsyncLocalStorage<pg.PoolClient>();

// Queries are written with `?` placeholders, numbered here into Postgres's $1, $2, ...
function query(sql: string, params: unknown[]) {
  let index = 0;
  const text = sql.replace(/\?/g, () => `$${++index}`);
  return (transactionClient.getStore() ?? pool).query(text, params);
}

export const db = {
  async all(sql: string, ...params: unknown[]): Promise<unknown[]> {
    return (await query(sql, params)).rows;
  },
  async get(sql: string, ...params: unknown[]): Promise<unknown> {
    return (await query(sql, params)).rows[0];
  },
  // Returns the number of rows changed.
  async run(sql: string, ...params: unknown[]) {
    return (await query(sql, params)).rowCount ?? 0;
  },
  // Runs an INSERT and returns the new row's id.
  async insert(sql: string, ...params: unknown[]) {
    return (await query(`${sql} RETURNING id`, params)).rows[0].id as number;
  },
  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (transactionClient.getStore()) return work();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await transactionClient.run(client, work);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },
};

export async function initializeDatabase() {
  await pool.query(fs.readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  await pool.query("CREATE TABLE IF NOT EXISTS public.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const migrationUrl = new URL("./migrations/001_lifeos_architecture.sql", import.meta.url);
  const version = "001_lifeos_architecture";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7419022601)");
    const applied = await client.query("SELECT 1 FROM public.schema_migrations WHERE version = $1", [version]);
    if (applied.rowCount === 0) {
      await client.query(fs.readFileSync(migrationUrl, "utf8"));
      await client.query("INSERT INTO public.schema_migrations(version) VALUES ($1)", [version]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

