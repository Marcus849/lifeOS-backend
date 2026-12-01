-- Additive LifeOS domain schema. Legacy tables remain in public; the approved
-- UUID tables live in lifeos to avoid colliding with the deployed schema.
CREATE SCHEMA IF NOT EXISTS lifeos;
DO $$ BEGIN CREATE TYPE lifeos.onboarding_status AS ENUM ('not_started','in_progress','completed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.goal_status AS ENUM ('active','paused','completed','abandoned','archived'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.journey_version_status AS ENUM ('proposed','active','superseded','rejected'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.ai_generation_status AS ENUM ('pending','completed','failed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.mission_type AS ENUM ('task','habit'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.mission_status AS ENUM ('active','completed','paused','archived'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.mission_difficulty AS ENUM ('easy','medium','hard','very_hard','main_quest'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.completion_status AS ENUM ('completed','reversed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.milestone_status AS ENUM ('locked','available','completed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.record_status AS ENUM ('active','archived'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.achievement_status AS ENUM ('unlocked','archived'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.evidence_target_type AS ENUM ('achievement','memory','reflection','mission_completion'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.spark_transaction_type AS ENUM ('mission_reward','main_quest_reward','achievement_reward','reversal','adjustment'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE lifeos.tutorial_status AS ENUM ('not_started','in_progress','completed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE lifeos.owners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id uuid UNIQUE,
  legacy_user_id integer UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  display_name varchar(100), is_guest boolean NOT NULL DEFAULT false,
  onboarding_status lifeos.onboarding_status NOT NULL DEFAULT 'not_started', onboarding_step varchar(100),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), last_active_at timestamptz
);
CREATE TABLE lifeos.profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL UNIQUE REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  bio text, avatar_url text, timezone varchar(100), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lifeos.user_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL UNIQUE REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  theme varchar(20) NOT NULL DEFAULT 'dark', notification_settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  display_settings jsonb NOT NULL DEFAULT '{}'::jsonb, preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lifeos.onboarding_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_text text, starting_point text, obstacle text, motivation text, constraints text, confirmed_goal_statement text,
  completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lifeos.goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  legacy_goal_id integer UNIQUE,
  title varchar(255) NOT NULL, description text, starting_point text, obstacle text,
  status lifeos.goal_status NOT NULL DEFAULT 'active', started_at timestamptz, target_date date, completed_at timestamptz,
  current_journey_version_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id, owner_id)
);
CREATE INDEX goals_owner_idx ON lifeos.goals(owner_id);
CREATE INDEX goals_owner_status_idx ON lifeos.goals(owner_id,status);
CREATE TABLE lifeos.ai_generation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid NOT NULL, generation_type varchar(50) NOT NULL, provider varchar(100), model varchar(100), prompt_version varchar(50),
  status lifeos.ai_generation_status NOT NULL DEFAULT 'pending', change_summary text, error_message text,
  created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
  UNIQUE(id,goal_id),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE CASCADE
);
CREATE TABLE lifeos.journey_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), goal_id uuid NOT NULL REFERENCES lifeos.goals(id) ON DELETE CASCADE,
  generation_run_id uuid, version_number integer NOT NULL CHECK(version_number > 0),
  status lifeos.journey_version_status NOT NULL DEFAULT 'proposed', journey_content jsonb NOT NULL,
  change_summary text, approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(goal_id,version_number), UNIQUE(id,goal_id),
  FOREIGN KEY(generation_run_id,goal_id) REFERENCES lifeos.ai_generation_runs(id,goal_id) ON DELETE SET NULL (generation_run_id)
);
ALTER TABLE lifeos.goals ADD CONSTRAINT goals_current_journey_fk FOREIGN KEY(current_journey_version_id,id) REFERENCES lifeos.journey_versions(id,goal_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX journey_versions_goal_status_idx ON lifeos.journey_versions(goal_id,status);
CREATE UNIQUE INDEX journey_versions_single_active_idx ON lifeos.journey_versions(goal_id) WHERE status='active';
CREATE TABLE lifeos.main_quests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), goal_id uuid NOT NULL UNIQUE REFERENCES lifeos.goals(id) ON DELETE CASCADE,
  title varchar(255) NOT NULL, description text, instructions text, difficulty lifeos.mission_difficulty NOT NULL DEFAULT 'main_quest',
  status varchar(30) NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','archived')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE TABLE lifeos.main_quest_completions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), main_quest_id uuid NOT NULL REFERENCES lifeos.main_quests(id) ON DELETE RESTRICT,
  completed_at timestamptz NOT NULL DEFAULT now(), status lifeos.completion_status NOT NULL DEFAULT 'completed', note text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lifeos.journey_chapters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), goal_id uuid NOT NULL REFERENCES lifeos.goals(id) ON DELETE CASCADE,
  journey_version_id uuid NOT NULL,
  stable_key varchar(100) NOT NULL,
  title varchar(255) NOT NULL, description text, instructions text, position integer NOT NULL CHECK(position > 0),
  progress_weight numeric(8,3) NOT NULL DEFAULT 1 CHECK(progress_weight >= 0), status lifeos.milestone_status NOT NULL DEFAULT 'locked',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(journey_version_id,position), UNIQUE(goal_id,stable_key),
  FOREIGN KEY(journey_version_id,goal_id) REFERENCES lifeos.journey_versions(id,goal_id) ON DELETE CASCADE
);
CREATE TABLE lifeos.journey_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chapter_id uuid NOT NULL REFERENCES lifeos.journey_chapters(id) ON DELETE CASCADE,
  stable_key varchar(100) NOT NULL,
  title varchar(255) NOT NULL, description text, instructions text, position integer NOT NULL CHECK(position > 0),
  progress_weight numeric(8,3) NOT NULL DEFAULT 1 CHECK(progress_weight >= 0), status lifeos.milestone_status NOT NULL DEFAULT 'locked',
  is_retired boolean NOT NULL DEFAULT false, completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(chapter_id,position), UNIQUE(chapter_id,stable_key)
);
CREATE TABLE lifeos.missions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  legacy_mission_id integer UNIQUE,
  goal_id uuid NOT NULL, chapter_id uuid REFERENCES lifeos.journey_chapters(id) ON DELETE SET NULL,
  milestone_id uuid REFERENCES lifeos.journey_milestones(id) ON DELETE SET NULL,
  title varchar(255) NOT NULL, description text, instructions text, type lifeos.mission_type NOT NULL,
  difficulty lifeos.mission_difficulty NOT NULL DEFAULT 'medium', status lifeos.mission_status NOT NULL DEFAULT 'active',
  is_main_quest boolean NOT NULL DEFAULT false CHECK(is_main_quest=false OR difficulty='main_quest'),
  frequency varchar(50), due_date date, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX missions_owner_idx ON lifeos.missions(owner_id);
CREATE INDEX missions_goal_idx ON lifeos.missions(goal_id);
CREATE INDEX missions_chapter_idx ON lifeos.missions(chapter_id);
CREATE INDEX missions_milestone_idx ON lifeos.missions(milestone_id);
CREATE INDEX missions_owner_status_idx ON lifeos.missions(owner_id,status);
CREATE TABLE lifeos.mission_completions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mission_id uuid NOT NULL REFERENCES lifeos.missions(id) ON DELETE RESTRICT,
  legacy_mission_id integer UNIQUE,
  completed_at timestamptz NOT NULL DEFAULT now(), status lifeos.completion_status NOT NULL DEFAULT 'completed', note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mission_completions_mission_idx ON lifeos.mission_completions(mission_id);
CREATE INDEX mission_completions_date_idx ON lifeos.mission_completions(completed_at);
CREATE TABLE lifeos.measurement_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL, description text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  UNIQUE(owner_id,name)
);
CREATE TABLE lifeos.measurements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid, category_id uuid NOT NULL REFERENCES lifeos.measurement_categories(id) ON DELETE RESTRICT,
  name varchar(150) NOT NULL, description text, unit varchar(50), starting_value numeric(14,4), target_value numeric(14,4), current_value numeric(14,4),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE SET NULL (goal_id)
);
CREATE INDEX measurements_owner_idx ON lifeos.measurements(owner_id);
CREATE INDEX measurements_goal_idx ON lifeos.measurements(goal_id);
CREATE INDEX measurements_category_idx ON lifeos.measurements(category_id);
CREATE TABLE lifeos.measurement_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), measurement_id uuid NOT NULL REFERENCES lifeos.measurements(id) ON DELETE CASCADE,
  value numeric(14,4) NOT NULL, note text, recorded_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX measurement_readings_measurement_date_idx ON lifeos.measurement_readings(measurement_id,recorded_at);
CREATE TABLE lifeos.reflections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid, title varchar(255), content text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  status lifeos.record_status NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE SET NULL (goal_id)
);
CREATE TABLE lifeos.memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid, title varchar(255) NOT NULL, description text, recorded_at timestamptz NOT NULL DEFAULT now(),
  status lifeos.record_status NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE SET NULL (goal_id)
);
CREATE TABLE lifeos.achievements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid, title varchar(255) NOT NULL, description text, achievement_type varchar(100),
  status lifeos.achievement_status NOT NULL DEFAULT 'unlocked', unlocked_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE SET NULL (goal_id)
);
CREATE TABLE lifeos.evidence_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  file_name varchar(255) NOT NULL, storage_path text NOT NULL, file_type varchar(100), file_size bigint CHECK(file_size IS NULL OR file_size >= 0), mime_type varchar(100), uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,storage_path)
);
CREATE TABLE lifeos.evidence_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), evidence_file_id uuid NOT NULL REFERENCES lifeos.evidence_files(id) ON DELETE CASCADE,
  target_type lifeos.evidence_target_type NOT NULL, target_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(evidence_file_id,target_type,target_id)
);
CREATE INDEX evidence_links_target_idx ON lifeos.evidence_links(target_type,target_id);
CREATE INDEX evidence_links_file_idx ON lifeos.evidence_links(evidence_file_id);
CREATE TABLE lifeos.journey_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid NOT NULL, event_type varchar(100) NOT NULL, title varchar(255), description text,
  related_entity_type varchar(100), related_entity_id uuid, event_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX journey_events_goal_idx ON lifeos.journey_events(goal_id);
CREATE INDEX journey_events_owner_date_idx ON lifeos.journey_events(owner_id,occurred_at);
CREATE TABLE lifeos.progress_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  goal_id uuid NOT NULL, completion_percent numeric(5,2) CHECK(completion_percent BETWEEN 0 AND 100),
  completed_chapters integer NOT NULL DEFAULT 0, total_chapters integer NOT NULL DEFAULT 0,
  completed_milestones integer NOT NULL DEFAULT 0, total_milestones integer NOT NULL DEFAULT 0,
  completed_missions integer NOT NULL DEFAULT 0, total_missions integer NOT NULL DEFAULT 0,
  measurement_summary jsonb NOT NULL DEFAULT '{}'::jsonb, summary text, snapshot_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(goal_id,owner_id) REFERENCES lifeos.goals(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX progress_snapshots_goal_date_idx ON lifeos.progress_snapshots(goal_id,snapshot_at);
CREATE TABLE lifeos.spark_reward_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  reward_type varchar(50) NOT NULL CHECK(reward_type IN ('mission','main_quest','achievement')),
  difficulty lifeos.mission_difficulty, amount integer NOT NULL CHECK(amount >= 0), is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX spark_reward_rules_global_unique ON lifeos.spark_reward_rules(reward_type,COALESCE(difficulty,'easy'::lifeos.mission_difficulty)) WHERE owner_id IS NULL;
CREATE UNIQUE INDEX spark_reward_rules_owner_unique ON lifeos.spark_reward_rules(owner_id,reward_type,COALESCE(difficulty,'easy'::lifeos.mission_difficulty)) WHERE owner_id IS NOT NULL;
CREATE TABLE lifeos.sparks_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  transaction_type lifeos.spark_transaction_type NOT NULL, amount integer NOT NULL,
  mission_completion_id uuid REFERENCES lifeos.mission_completions(id) ON DELETE RESTRICT,
  main_quest_completion_id uuid REFERENCES lifeos.main_quest_completions(id) ON DELETE RESTRICT,
  achievement_id uuid REFERENCES lifeos.achievements(id) ON DELETE RESTRICT,
  description text, idempotency_key varchar(255), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((CASE WHEN mission_completion_id IS NOT NULL THEN 1 ELSE 0 END + CASE WHEN main_quest_completion_id IS NOT NULL THEN 1 ELSE 0 END + CASE WHEN achievement_id IS NOT NULL THEN 1 ELSE 0 END) <= 1)
);
CREATE INDEX sparks_transactions_owner_date_idx ON lifeos.sparks_transactions(owner_id,created_at);
CREATE UNIQUE INDEX sparks_transactions_owner_idem_idx ON lifeos.sparks_transactions(owner_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE lifeos.level_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), level integer NOT NULL UNIQUE CHECK(level > 0), title varchar(100) NOT NULL,
  required_sparks integer NOT NULL UNIQUE CHECK(required_sparks >= 0), description text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE lifeos.tutorial_progress (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES lifeos.owners(id) ON DELETE CASCADE,
  tutorial_key varchar(100) NOT NULL, status lifeos.tutorial_status NOT NULL DEFAULT 'not_started', current_step integer NOT NULL DEFAULT 0 CHECK(current_step >= 0),
  completed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,tutorial_key)
);

-- Preserve legacy accounts and profile data while giving each account its stable UUID owner.
INSERT INTO lifeos.owners(legacy_user_id,display_name,is_guest,created_at,updated_at,last_active_at)
SELECT u.id, COALESCE(NULLIF(p.display_name,''),u.username), u.account_status='guest', u.created_at, u.updated_at, u.updated_at
FROM users u LEFT JOIN public.profiles p ON p.user_id=u.id ON CONFLICT(legacy_user_id) DO NOTHING;
INSERT INTO lifeos.profiles(owner_id,bio,avatar_url,created_at,updated_at)
SELECT o.id,p.bio,p.avatar_image_url,p.created_at,p.updated_at FROM lifeos.owners o JOIN public.profiles p ON p.user_id=o.legacy_user_id
ON CONFLICT(owner_id) DO NOTHING;
INSERT INTO lifeos.user_preferences(owner_id,created_at,updated_at)
SELECT id,created_at,updated_at FROM lifeos.owners ON CONFLICT(owner_id) DO NOTHING;
INSERT INTO lifeos.goals(owner_id,legacy_goal_id,title,description,status,target_date,completed_at,created_at,updated_at)
SELECT o.id,g.id,g.title,g.description,
  CASE WHEN g.status IN ('active','paused','completed','abandoned','archived') THEN g.status::lifeos.goal_status ELSE 'active'::lifeos.goal_status END,
  CASE WHEN g.deadline ~ '^\d{4}-\d{2}-\d{2}$' THEN g.deadline::date ELSE NULL END,g.completed_at,g.created_at,COALESCE(g.completed_at,g.created_at)
FROM public.goals g JOIN lifeos.owners o ON o.legacy_user_id=g.user_id ON CONFLICT(legacy_goal_id) DO NOTHING;
-- Migrate the current single-state mission model without awarding duplicate
-- Sparks. Historical XP/coin rewards stay in the legacy ledger and export.
INSERT INTO lifeos.missions(owner_id,legacy_mission_id,goal_id,title,description,type,difficulty,status,frequency,due_date,created_at,updated_at)
SELECT o.id,m.id,g.id,m.title,m.notes,
  CASE WHEN m.mission_type='Task' THEN 'task'::lifeos.mission_type ELSE 'habit'::lifeos.mission_type END,
  CASE WHEN m.rank IN ('F','D') THEN 'easy'::lifeos.mission_difficulty WHEN m.rank IN ('C','B','A') THEN 'medium'::lifeos.mission_difficulty WHEN m.rank='S' THEN 'hard'::lifeos.mission_difficulty ELSE 'very_hard'::lifeos.mission_difficulty END,
  CASE WHEN m.completed_at IS NOT NULL AND m.mission_type<>'Daily' THEN 'completed'::lifeos.mission_status ELSE 'active'::lifeos.mission_status END,
  CASE WHEN m.mission_type='Daily' THEN 'daily' ELSE NULL END,
  CASE WHEN m.due_date ~ '^\d{4}-\d{2}-\d{2}$' THEN m.due_date::date ELSE NULL END,m.created_at,m.updated_at
FROM public.missions m JOIN lifeos.owners o ON o.legacy_user_id=m.user_id
JOIN LATERAL (SELECT id FROM lifeos.goals WHERE owner_id=o.id ORDER BY created_at DESC LIMIT 1) g ON true
ON CONFLICT(legacy_mission_id) DO NOTHING;
INSERT INTO lifeos.mission_completions(mission_id,legacy_mission_id,completed_at,status,created_at)
SELECT m.id,old.id,old.completed_at,'completed',old.completed_at
FROM public.missions old JOIN lifeos.missions m ON m.legacy_mission_id=old.id
WHERE old.completed_at IS NOT NULL ON CONFLICT(legacy_mission_id) DO NOTHING;
INSERT INTO lifeos.reflections(owner_id,goal_id,title,content,recorded_at,created_at,updated_at)
SELECT o.id,g.id,r.title,r.body,r.created_at,r.created_at,r.updated_at
FROM public.reflections r JOIN lifeos.owners o ON o.legacy_user_id=r.user_id
LEFT JOIN LATERAL (SELECT id FROM lifeos.goals WHERE owner_id=o.id ORDER BY created_at DESC LIMIT 1) g ON true;
INSERT INTO lifeos.spark_reward_rules(owner_id,reward_type,difficulty,amount) VALUES
  (NULL,'mission','easy',3),(NULL,'mission','medium',5),(NULL,'mission','hard',10),(NULL,'mission','very_hard',20),
  (NULL,'main_quest','main_quest',100),(NULL,'achievement',NULL,25) ON CONFLICT DO NOTHING;
INSERT INTO lifeos.level_definitions(level,title,required_sparks,description) VALUES
 (1,'Beginner',0,'The journey begins.'),(2,'Growing',100,'Progress is becoming a practice.'),(3,'Building',250,'A stronger foundation.'),
 (4,'Advancing',500,'Consistent effort is compounding.'),(5,'Thriving',850,'Meaningful progress across the journey.'),
 (6,'Flourishing',1300,'A sustained commitment to growth.'),(7,'Mastering',1900,'A practiced path of development.'),
 (8,'Leading',2700,'Progress with purpose and direction.'),(9,'Transforming',3700,'A remarkable record of growth.'),(10,'LifeOS Legend',5000,'A long journey of meaningful progress.')
ON CONFLICT(level) DO NOTHING;
