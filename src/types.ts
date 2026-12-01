import "@fastify/jwt";

export type TokenPayload = { userId: number; email: string };

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: TokenPayload;
    user: TokenPayload;
  }
}

export const MISSION_TYPES = ["Task", "Habit", "Daily"] as const;
export const MISSION_RANKS = ["F", "D", "C", "B", "A", "S", "SSS"] as const;
export const STAT_TYPES = ["mind", "body", "will", "spirit", "influence"] as const;

export type MissionType = (typeof MISSION_TYPES)[number];
export type MissionRank = (typeof MISSION_RANKS)[number];
export type StatType = (typeof STAT_TYPES)[number];
