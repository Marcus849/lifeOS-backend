import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import { config } from "./config.js";
import { registerAuthRoutes } from "./auth.js";
import { registerRoutes } from "./routes/index.js";
import { initializeDatabase } from "./db/database.js";

await initializeDatabase();

const app = Fastify({ logger: true, bodyLimit: config.bodyLimitBytes });
await app.register(cors, { origin: config.corsOrigin, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] });
await app.register(jwt, { secret: config.jwtSecret });
await registerAuthRoutes(app);
await registerRoutes(app);

try {
  await app.listen({ port: config.port, host: config.host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
