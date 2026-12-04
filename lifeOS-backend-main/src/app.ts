import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import { config } from "./config.js";
import { registerAuthRoutes } from "./auth.js";
import { registerRoutes } from "./routes/index.js";
import { initializeDatabase } from "./db/database.js";

/** Build the shared API app for both the local server and Netlify Functions. */
export async function buildApp() {
  await initializeDatabase();

  const app = Fastify({ logger: true, bodyLimit: config.bodyLimitBytes });
  app.setErrorHandler((error, _request, reply) => {
    const code = (error as { code?: string }).code;
    if (code === "22P02") return reply.code(400).send({ error: "invalid identifier or value" });
    if (code === "23505") return reply.code(409).send({ error: "a conflicting record already exists" });
    if (code === "23503" || code === "23514") return reply.code(400).send({ error: "related record or value is invalid" });
    app.log.error(error);
    return reply.code(500).send({ error: "internal server error" });
  });

  await app.register(cors, { origin: config.corsOrigin, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] });
  await app.register(jwt, { secret: config.jwtSecret });
  await registerAuthRoutes(app);
  await registerRoutes(app);
  await app.ready();
  return app;
}
