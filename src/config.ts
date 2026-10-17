import "dotenv/config";

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || "0.0.0.0",
  jwtSecret: process.env.JWT_SECRET || "development-only-change-me",
  // Postgres connection string, e.g. a Neon database URL.
  databaseUrl: process.env.DATABASE_URL,
  databasePoolSize: Number(process.env.DATABASE_POOL_SIZE || 10),
  // Comma-separated list of frontend origins allowed to call the API; unset allows any origin (development only).
  corsOrigin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",").map((origin) => origin.trim().replace(/\/$/, "")).filter(Boolean) : true,
  // Records, shop items and profile pictures arrive as image data URLs, so requests can be large.
  bodyLimitBytes: Number(process.env.BODY_LIMIT_MB || 10) * 1024 * 1024,
};
