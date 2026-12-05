# LifeOS backend upgrade plan

## Audit findings

- The service is Fastify + TypeScript + PostgreSQL (`pg`) and uses local bcrypt accounts with JWTs. It does not use Supabase Auth or Supabase Storage.
- The current schema is the older RPG model. Accounts and all existing goal, mission, record, and progression data use integer `users.id` keys.
- Database setup runs a monolithic `CREATE TABLE IF NOT EXISTS` schema and seeds titles, classes, abilities, shop items, and side quests. There is no migration ledger.
- Routes currently expose shop, side quests, coach, XP, coins, inventory, and fixed quest-path behavior. No frontend source is included in this checkout; the README documents the prior API contract.
- The approved architecture uses UUID owners and normalized goals, journey versions, missions/completions, custom measurements, records/evidence, progress, and Sparks. Converting the existing integer IDs in place would risk breaking authentication and user history.

## Implementation sequence

1. Add a versioned, repeatable PostgreSQL migration after the existing schema initialization. Create the approved tables and constraints additively, map old accounts to UUID owners, and leave legacy tables/data intact.
2. Add owner provisioning to the existing account lifecycle and centralize owner lookup from the signed-in legacy user ID.
3. Implement the new journey-version, mission-completion/Sparks, measurement, evidence, record, and progress services and routes against the new schema.
4. Stop registering shop, side-quest, and coach routes and stop seeding their catalogs. Preserve historical legacy rows for data integrity.
5. Update the API documentation and environment/setup instructions, then build and run the available verification commands.

## Migration decisions

- Keep local JWT/bcrypt authentication because this deployed backend has no Supabase integration or Supabase credentials. `owners.auth_user_id` remains available for a future Supabase migration; `owners.legacy_user_id` maps current accounts safely.
- Use PostgreSQL `NUMERIC` values for measurements/weights and UUID identifiers in the new domain. Use database enums and check constraints where they enforce the approved states.
- Keep legacy tables during this additive release. Do not run `db:reset` against user data.
- Evidence metadata and private storage paths are modeled, but private blob storage needs a selected storage provider and credentials; current inline data URLs are not a private storage system.
