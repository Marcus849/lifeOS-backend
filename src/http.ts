import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

export function userId(request: FastifyRequest) { return request.user.userId; }

export function idParam(request: FastifyRequest, name = "id") {
  const value = Number((request.params as Record<string, string>)[name]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function parseBody<T extends z.ZodType>(schema: T, request: FastifyRequest, reply: FastifyReply): z.infer<T> | undefined {
  const parsed = schema.safeParse(request.body ?? {});
  if (parsed.success) return parsed.data;
  reply.code(400).send({ error: "invalid request", issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) });
  return undefined;
}

// Timestamps are already ISO strings (see db/database.ts); this also accepts the zone-less "2026-10-17 09:30:00" UTC form.
export function toIso(timestamp: string | null | undefined) {
  if (!timestamp) return null;
  return timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`;
}

export function todayUtc() { return new Date().toISOString().slice(0, 10); }

export const imageSource = z.string().max(8_000_000).refine(
  (value) => /^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(value) || /^https?:\/\//i.test(value),
  "must be a base64 image data URL or an http(s) URL",
);
