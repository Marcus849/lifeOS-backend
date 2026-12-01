import type { FastifyInstance } from "fastify";
import { authenticate } from "../auth.js";
import { userId } from "../http.js";
import { accountRoutes } from "./account.js";
import { coachRoutes } from "./coach.js";
import { buildJourney, journeyRoutes } from "./journey.js";
import { missionRoutes } from "./missions.js";
import { buildProfile, profileRoutes } from "./profile.js";
import { recordRoutes } from "./records.js";
import { shopRoutes } from "./shop.js";
import { sideQuestRoutes } from "./sideQuests.js";

export async function registerRoutes(app: FastifyInstance) {
  app.get("/health", async () => ({ status: "ok", service: "lifeos-backend" }));

  // Everything the home screen needs in one request. `journey` is null until the user finishes goal setup.
  app.get("/api/dashboard", { preHandler: authenticate }, async (request) => {
    const user = userId(request);
    const [profile, journey] = await Promise.all([buildProfile(user), buildJourney(user)]);
    return {
      user: profile.user,
      displayName: profile.displayName,
      level: profile.level,
      xp: profile.xp,
      nextLevelXp: profile.nextLevelXp,
      gold: profile.gold,
      streak: profile.streak,
      journey,
    };
  });

  await app.register(journeyRoutes);
  await app.register(missionRoutes);
  await app.register(recordRoutes);
  await app.register(shopRoutes);
  await app.register(profileRoutes);
  await app.register(coachRoutes);
  await app.register(sideQuestRoutes);
  await app.register(accountRoutes);
}
