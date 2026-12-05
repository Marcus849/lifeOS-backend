import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(path.join(root, "dist", "db", "migrations"), { recursive: true });
fs.copyFileSync(path.join(root, "src", "db", "schema.sql"), path.join(root, "dist", "db", "schema.sql"));
fs.copyFileSync(path.join(root, "src", "db", "migrations", "001_lifeos_architecture.sql"), path.join(root, "dist", "db", "migrations", "001_lifeos_architecture.sql"));
