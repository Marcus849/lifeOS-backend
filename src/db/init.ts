import { initializeDatabase, pool } from "./database.js";
await initializeDatabase();
console.log("LifeOS database initialized.");
await pool.end();
