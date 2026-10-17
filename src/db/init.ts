import { dropAllTables, initializeDatabase, pool } from "./database.js";

if (process.argv.includes("--reset")) {
  await dropAllTables();
  console.log("LifeOS database tables dropped.");
}
await initializeDatabase();
console.log("LifeOS database initialized.");
await pool.end();
