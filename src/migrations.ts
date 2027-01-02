import { migrateDirectory } from "./directory/migrations.js";
import { migrate, type Migration } from "./db/migrate.js";
import type { TransactionalSqlDatabase } from "./db/sql-database.js";

/**
 * The server's own migrations (requirement 0002, *Hosting*), in the schema
 * `agent_server` with their own ledger, so a database another product
 * shares is never touched outside it; the directory's are its own
 * (`src/directory/migrations.ts`) and run first. Every team table
 * carries `team_id` under row-level security on `app.team_id`; the
 * crossings are a run read by its id (`app.run_id`) and a pending OAuth
 * connection read by its state (`app.oauth_state`).
 *
 * A released migration is never edited: a change is a new entry.
 */

const rls = (table: string) => [
  `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
  `CREATE POLICY ${table}_team ON ${table}
        USING (team_id = current_setting('app.team_id', true))
        WITH CHECK (team_id = current_setting('app.team_id', true))`,
];

const SERVER: readonly string[] = [
  `CREATE TABLE team_keys (
        team_id     text PRIMARY KEY,
        key_id      text NOT NULL,
        wrapped     text NOT NULL,
        kms_version text NOT NULL,
        created_at  timestamptz NOT NULL
      )`,
  ...rls("team_keys"),

  `CREATE TABLE profiles (
        id            uuid PRIMARY KEY,
        team_id       text NOT NULL,
        owner_user_id text,
        doc           jsonb NOT NULL,
        api_key       jsonb,
        created_at    timestamptz NOT NULL,
        updated_at    timestamptz NOT NULL,
        version       integer NOT NULL CHECK (version >= 1),
        UNIQUE (team_id, id)
      )`,
  ...rls("profiles"),

  `CREATE TABLE agents (
        id                     uuid PRIMARY KEY,
        team_id                text NOT NULL,
        name                   text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        description            text NOT NULL DEFAULT '',
        owner_user_id          text,
        profile_id             uuid,
        ask_owners             boolean NOT NULL DEFAULT true,
        limits                 jsonb NOT NULL,
        playbook               text,
        default_owner_user_ids text[] NOT NULL DEFAULT '{}',
        time_zone              text NOT NULL DEFAULT 'UTC',
        language               text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'de')),
        paused                 boolean NOT NULL DEFAULT false,
        created_at             timestamptz NOT NULL,
        updated_at             timestamptz NOT NULL,
        removed_at             timestamptz,
        version                integer NOT NULL CHECK (version >= 1),
        UNIQUE (team_id, id),
        FOREIGN KEY (team_id, profile_id) REFERENCES profiles (team_id, id)
      )`,
  `CREATE INDEX agents_team ON agents (team_id, created_at)`,
  ...rls("agents"),

  `CREATE TABLE sessions (
        id                 uuid PRIMARY KEY,
        team_id            text NOT NULL,
        agent_id           uuid NOT NULL,
        state              text NOT NULL CHECK (state IN ('open', 'closed')),
        close_reason       text CHECK (close_reason IN ('closed', 'idle', 'agent-removed')),
        owner_user_ids     text[] NOT NULL DEFAULT '{}',
        started_by_user_id text,
        created_at         timestamptz NOT NULL,
        updated_at         timestamptz NOT NULL,
        last_activity_at   timestamptz NOT NULL,
        closed_at          timestamptz,
        version            integer NOT NULL CHECK (version >= 1),
        UNIQUE (team_id, id),
        FOREIGN KEY (team_id, agent_id) REFERENCES agents (team_id, id),
        CHECK ((state = 'closed') = (closed_at IS NOT NULL AND close_reason IS NOT NULL))
      )`,
  `CREATE INDEX sessions_team ON sessions (team_id, state, last_activity_at)`,
  ...rls("sessions"),

  `CREATE TABLE runs (
        id                  uuid PRIMARY KEY,
        seq                 bigint GENERATED ALWAYS AS IDENTITY,
        team_id             text NOT NULL,
        session_id          uuid NOT NULL,
        agent_id            uuid NOT NULL,
        state               text NOT NULL CHECK (state IN ('queued', 'working', 'input_required', 'auth_required', 'completed', 'cancelled', 'failed')),
        cause               text NOT NULL CHECK (cause IN ('trigger', 'answer', 'continue')),
        priority            text CHECK (priority IN ('low', 'medium', 'high')),
        due_on              date,
        queued_at           timestamptz NOT NULL,
        claimed_at          timestamptz,
        slice_started_at    timestamptz,
        ended_at            timestamptz,
        stop_reason         text,
        model               jsonb,
        steps               integer NOT NULL DEFAULT 0 CHECK (steps >= 0),
        input_tokens        bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens       bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        injection_suspected boolean NOT NULL DEFAULT false,
        read_versions       jsonb NOT NULL DEFAULT '[]'::jsonb,
        waiting_on          jsonb,
        cache_until         timestamptz,
        transcript          jsonb,
        summary             jsonb,
        result              jsonb,
        version             integer NOT NULL CHECK (version >= 1),
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id),
        CHECK (state <> 'working' OR (claimed_at IS NOT NULL AND slice_started_at IS NOT NULL)),
        CHECK ((state IN ('completed', 'cancelled', 'failed')) = (ended_at IS NOT NULL))
      )`,
  `CREATE UNIQUE INDEX runs_one_working ON runs (team_id, agent_id) WHERE state = 'working'`,
  `CREATE UNIQUE INDEX runs_one_open_per_session ON runs (team_id, session_id) WHERE state IN ('queued', 'working', 'input_required', 'auth_required')`,
  `CREATE INDEX runs_queue ON runs (team_id, state, queued_at)`,
  `CREATE INDEX runs_session ON runs (team_id, session_id, queued_at)`,
  ...rls("runs"),
  `CREATE POLICY runs_by_id ON runs FOR SELECT USING (id::text = current_setting('app.run_id', true))`,

  `CREATE TABLE steps (
        id            uuid PRIMARY KEY,
        team_id       text NOT NULL,
        run_id        uuid NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        n             integer NOT NULL CHECK (n >= 1),
        kind          text NOT NULL CHECK (kind IN ('model', 'tool', 'summary')),
        at            timestamptz NOT NULL,
        tool          text,
        tool_call_id  text,
        input_tokens  bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        UNIQUE (run_id, n)
      )`,
  ...rls("steps"),

  `CREATE TABLE triggers (
        id          uuid PRIMARY KEY,
        seq         bigint GENERATED ALWAYS AS IDENTITY,
        team_id     text NOT NULL,
        session_id  uuid NOT NULL,
        agent_id    uuid NOT NULL,
        sender      text NOT NULL CHECK (sender IN ('host', 'user')),
        user_id     text,
        event       text NOT NULL CHECK (char_length(event) BETWEEN 1 AND 200),
        reference   text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 200),
        body        jsonb,
        received_at timestamptz NOT NULL,
        run_id      uuid,
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id),
        UNIQUE (team_id, agent_id, sender, reference)
      )`,
  `CREATE INDEX triggers_session ON triggers (team_id, session_id, received_at)`,
  ...rls("triggers"),

  `CREATE TABLE questions (
        id          uuid PRIMARY KEY,
        team_id     text NOT NULL,
        session_id  uuid NOT NULL,
        run_id      uuid NOT NULL REFERENCES runs (id),
        kind        text NOT NULL CHECK (kind IN ('agent', 'runner')),
        cause       text,
        body        jsonb NOT NULL,
        state       text NOT NULL CHECK (state IN ('open', 'answered', 'withdrawn')),
        answer      jsonb,
        answered_by text,
        created_at  timestamptz NOT NULL,
        answered_at timestamptz,
        version     integer NOT NULL CHECK (version >= 1),
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id)
      )`,
  `CREATE INDEX questions_open ON questions (team_id, state, created_at)`,
  `CREATE UNIQUE INDEX questions_one_open_per_session ON questions (team_id, session_id) WHERE state = 'open'`,
  ...rls("questions"),

  `CREATE TABLE connections (
        id         uuid PRIMARY KEY,
        team_id    text NOT NULL,
        name       text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,19}$'),
        url        text NOT NULL,
        auth       text NOT NULL CHECK (auth IN ('key', 'oauth')),
        oauth      jsonb,
        revision   text,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version    integer NOT NULL CHECK (version >= 1),
        UNIQUE (team_id, id),
        UNIQUE (team_id, name)
      )`,
  ...rls("connections"),

  `CREATE TABLE agent_credentials (
        team_id          text NOT NULL,
        agent_id         uuid NOT NULL,
        connection_id    uuid NOT NULL,
        kind             text NOT NULL CHECK (kind IN ('key', 'oauth')),
        secret           jsonb NOT NULL,
        access           jsonb,
        access_expires_at timestamptz,
        scope            text,
        state            text NOT NULL CHECK (state IN ('active', 'needs-auth')),
        created_at       timestamptz NOT NULL,
        updated_at       timestamptz NOT NULL,
        version          integer NOT NULL CHECK (version >= 1),
        PRIMARY KEY (team_id, agent_id, connection_id),
        FOREIGN KEY (team_id, agent_id) REFERENCES agents (team_id, id),
        FOREIGN KEY (team_id, connection_id) REFERENCES connections (team_id, id) ON DELETE CASCADE
      )`,
  ...rls("agent_credentials"),

  `CREATE TABLE oauth_pending (
        state         text PRIMARY KEY,
        team_id       text NOT NULL,
        agent_id      uuid NOT NULL,
        connection_id uuid NOT NULL,
        user_id       text NOT NULL,
        flow          jsonb NOT NULL,
        expires_at    timestamptz NOT NULL,
        FOREIGN KEY (team_id, connection_id) REFERENCES connections (team_id, id) ON DELETE CASCADE
      )`,
  ...rls("oauth_pending"),
  `CREATE POLICY oauth_pending_by_state ON oauth_pending FOR SELECT USING (state = current_setting('app.oauth_state', true))`,

  `CREATE TABLE usage (
        team_id       text NOT NULL,
        day           date NOT NULL,
        agent_id      uuid NOT NULL,
        user_id       text NOT NULL DEFAULT '',
        sessions      integer NOT NULL DEFAULT 0,
        runs          integer NOT NULL DEFAULT 0,
        input_tokens  bigint NOT NULL DEFAULT 0,
        output_tokens bigint NOT NULL DEFAULT 0,
        PRIMARY KEY (team_id, day, agent_id, user_id)
      )`,
  ...rls("usage"),
];

/**
 * A host on the same database (ADR 0006) reads views, each granted to it
 * alone by the installation (`host_credit` comes with 0020): `host_runs`,
 * what admitting a run's call takes (its slice's end, `RUN_SLICE_MS` after
 * its claim, its latest step and, since 0004, its session), and
 * `host_agents`, whether an agent exists, where, whose, and whether it was
 * removed. Neither has a content column. A view reads as its owner, so across teams: the one
 * crossing a host has, and the reason they hold nothing more.
 */
const HOST: readonly string[] = [
  // An agent's cap of active sessions (requirement 0004).
  `ALTER TABLE agents ADD COLUMN max_active_sessions integer NOT NULL DEFAULT 3 CHECK (max_active_sessions BETWEEN 1 AND 100)`,
  `CREATE VIEW host_runs AS
        SELECT r.id, r.team_id, r.agent_id, r.state,
               r.slice_started_at + interval '15 minutes' AS slice_ends_at,
               (SELECT s.id FROM steps s WHERE s.run_id = r.id ORDER BY s.n DESC LIMIT 1) AS step_id
          FROM runs r`,
  `CREATE VIEW host_agents AS SELECT id, team_id, owner_user_id, removed_at FROM agents`,
];

/** The schema of the server's own tables; its connections search it first (`search_path`). */
export const SERVER_SCHEMA = "agent_server";

/**
 * An agent's cap of active sessions enforced (requirement 0004): as many
 * working runs per agent as its cap, checked by the claim under a lock on
 * the agent, in place of one; and a session closing after its run.
 */
const CAP: readonly string[] = [
  `DROP INDEX runs_one_working`,
  `CREATE INDEX runs_working ON runs (team_id, agent_id) WHERE state = 'working'`,
  `ALTER TABLE sessions ADD COLUMN close_after_run boolean NOT NULL DEFAULT false`,
];

/**
 * `host_runs` names each run's session, so a host can address a trigger to
 * it. `CREATE OR REPLACE` adds the column last and keeps the view's owner
 * and grants.
 */
const HOST_SESSION: readonly string[] = [
  `CREATE OR REPLACE VIEW host_runs AS
        SELECT r.id, r.team_id, r.agent_id, r.state,
               r.slice_started_at + interval '15 minutes' AS slice_ends_at,
               (SELECT s.id FROM steps s WHERE s.run_id = r.id ORDER BY s.n DESC LIMIT 1) AS step_id,
               r.session_id
          FROM runs r`,
];

/**
 * Profiles are the team's alone, a personal space's being its person's
 * (requirement 0004, *Model profiles*): a member's own profile in a team is
 * removed, its agents left without one; one in a personal space stays as
 * the space's.
 */
const TEAM_PROFILES: readonly string[] = [
  `UPDATE agents a SET profile_id = NULL, version = a.version + 1
     FROM profiles p
    WHERE p.team_id = a.team_id AND p.id = a.profile_id AND p.owner_user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM directory.teams t WHERE t.id::text = p.team_id AND t.kind = 'personal')`,
  `DELETE FROM profiles p
    WHERE p.owner_user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM directory.teams t WHERE t.id::text = p.team_id AND t.kind = 'personal')`,
  `ALTER TABLE profiles DROP COLUMN owner_user_id`,
];

/**
 * Instance models and the cost of every call (requirement 0006): the
 * installation's models and prices, outside team scope like the directory;
 * cache tokens and cost on every step and usage row, and the instance
 * models' usage per model in a table of its own, so `usage` keeps its key
 * and a version still running during a deploy keeps writing it.
 */
const INSTANCE_MODELS: readonly string[] = [
  `CREATE TABLE instance_models (
        id           uuid PRIMARY KEY,
        name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        provider     text NOT NULL CHECK (provider IN ('claude-api', 'openai', 'vertex')),
        model        text NOT NULL,
        key_name     text,
        region       text,
        project      text,
        effort       text,
        cache_window text CHECK (cache_window IN ('5m', '1h')),
        retired_at   timestamptz,
        created_at   timestamptz NOT NULL,
        updated_at   timestamptz NOT NULL,
        version      integer NOT NULL CHECK (version >= 1)
      )`,
  `CREATE TABLE instance_model_prices (
        model_id    uuid NOT NULL REFERENCES instance_models (id),
        valid_from  timestamptz NOT NULL,
        input       bigint NOT NULL CHECK (input >= 0),
        cache_read  bigint NOT NULL CHECK (cache_read >= 0),
        cache_write bigint NOT NULL CHECK (cache_write >= 0),
        output      bigint NOT NULL CHECK (output >= 0),
        PRIMARY KEY (model_id, valid_from)
      )`,
  `ALTER TABLE steps ADD COLUMN cached_read bigint NOT NULL DEFAULT 0 CHECK (cached_read >= 0),
        ADD COLUMN cache_write bigint NOT NULL DEFAULT 0 CHECK (cache_write >= 0),
        ADD COLUMN cost_micros bigint CHECK (cost_micros >= 0),
        ADD COLUMN instance_model_id uuid`,
  `ALTER TABLE usage ADD COLUMN cached_read_tokens bigint NOT NULL DEFAULT 0,
        ADD COLUMN cache_write_tokens bigint NOT NULL DEFAULT 0,
        ADD COLUMN cost_micros bigint NOT NULL DEFAULT 0`,
  `CREATE TABLE instance_usage (
        team_id            text NOT NULL,
        day                date NOT NULL,
        agent_id           uuid NOT NULL,
        user_id            text NOT NULL DEFAULT '',
        instance_model_id  uuid NOT NULL,
        input_tokens       bigint NOT NULL DEFAULT 0,
        output_tokens      bigint NOT NULL DEFAULT 0,
        cached_read_tokens bigint NOT NULL DEFAULT 0,
        cache_write_tokens bigint NOT NULL DEFAULT 0,
        cost_micros        bigint NOT NULL DEFAULT 0,
        PRIMARY KEY (team_id, day, agent_id, user_id, instance_model_id)
      )`,
  ...rls("instance_usage"),
];

/**
 * A team's credit for instance models (requirement 0006, phase 2): its
 * budget and prepaid balance, the prepaid grants (once per reference), the
 * caps inside it, the meter of each pool per month, and each call's
 * reserve until it is charged or released (an ended run's no longer
 * counts).
 */
const CREDIT: readonly string[] = [
  `CREATE TABLE credit (
        team_id         text PRIMARY KEY,
        monthly_micros  bigint CHECK (monthly_micros >= 0),
        override_micros bigint CHECK (override_micros >= 0),
        low_micros      bigint CHECK (low_micros >= 0),
        prepaid_micros  bigint NOT NULL DEFAULT 0,
        low_notified    boolean NOT NULL DEFAULT false,
        empty_notified  boolean NOT NULL DEFAULT false,
        updated_at      timestamptz NOT NULL
      )`,
  ...rls("credit"),
  `CREATE TABLE credit_grants (
        id            uuid PRIMARY KEY,
        team_id       text NOT NULL,
        amount_micros bigint NOT NULL CHECK (amount_micros <> 0),
        reference     text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 200),
        note          text,
        granted_by    text NOT NULL CHECK (granted_by IN ('host', 'admin')),
        granted_at    timestamptz NOT NULL,
        seq           bigint GENERATED ALWAYS AS IDENTITY,
        UNIQUE (team_id, reference)
      )`,
  ...rls("credit_grants"),
  `CREATE TABLE credit_caps (
        team_id        text NOT NULL,
        subject        text NOT NULL CHECK (subject IN ('agent', 'user')),
        subject_id     text NOT NULL,
        monthly_micros bigint NOT NULL CHECK (monthly_micros >= 0),
        PRIMARY KEY (team_id, subject, subject_id)
      )`,
  ...rls("credit_caps"),
  `CREATE TABLE credit_months (
        team_id         text NOT NULL,
        month           text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
        subject         text NOT NULL CHECK (subject IN ('team', 'agent', 'user')),
        subject_id      text NOT NULL DEFAULT '',
        spent_micros    bigint NOT NULL DEFAULT 0,
        prepaid_micros  bigint NOT NULL DEFAULT 0,
        notified        smallint NOT NULL DEFAULT 0,
        PRIMARY KEY (team_id, month, subject, subject_id)
      )`,
  ...rls("credit_months"),
  `CREATE TABLE credit_reserves (
        id         uuid PRIMARY KEY,
        team_id    text NOT NULL,
        run_id     uuid NOT NULL,
        month      text NOT NULL,
        agent_id   text NOT NULL,
        user_id    text,
        micros     bigint NOT NULL CHECK (micros >= 0)
      )`,
  `CREATE INDEX credit_reserves_month ON credit_reserves (team_id, month)`,
  ...rls("credit_reserves"),
];

/** The host's largest grant per team (requirement 0006, CR11): its own range checked on this side too. */
const GRANT_MAX: readonly string[] = [`ALTER TABLE credit ADD COLUMN grant_max_micros bigint CHECK (grant_max_micros >= 0)`];

/**
 * A team's sessions as one page (requirement 0004, ADR 0008): a session's
 * title, project and task, the host's labels; when each run was made, which
 * its queue time is not once it waits; who acted in a session, kept as
 * facts; the installation's session settings and a team's overrides; and a
 * personal agent's sessions owned by its owner alone.
 */
const SESSIONS_PAGE: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN title text CHECK (char_length(title) BETWEEN 1 AND 200),
        ADD COLUMN project_id text CHECK (char_length(project_id) BETWEEN 1 AND 200),
        ADD COLUMN project_name text CHECK (char_length(project_name) BETWEEN 1 AND 200),
        ADD COLUMN task_id text CHECK (char_length(task_id) BETWEEN 1 AND 200)`,
  `CREATE INDEX sessions_activity ON sessions (team_id, last_activity_at DESC, id DESC)`,
  `CREATE INDEX sessions_project ON sessions (team_id, project_id)`,
  // A version still running during a deploy inserts runs without it: the default.
  `ALTER TABLE runs ADD COLUMN created_at timestamptz NOT NULL DEFAULT now()`,
  `UPDATE runs SET created_at = LEAST(queued_at, COALESCE(claimed_at, queued_at), COALESCE((SELECT min(s.at) FROM steps s WHERE s.run_id = runs.id), queued_at), COALESCE(ended_at, queued_at))`,
  `CREATE TABLE session_activity (
        id         uuid PRIMARY KEY,
        seq        bigint GENERATED ALWAYS AS IDENTITY,
        team_id    text NOT NULL,
        session_id uuid NOT NULL,
        user_id    text NOT NULL,
        kind       text NOT NULL CHECK (kind IN ('started', 'message', 'answered', 'stopped', 'closed', 'owners', 'approval', 'host-action')),
        event      text CHECK (char_length(event) BETWEEN 1 AND 200),
        at         timestamptz NOT NULL,
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id)
      )`,
  `CREATE INDEX session_activity_session ON session_activity (team_id, session_id, at)`,
  `CREATE INDEX session_activity_user ON session_activity (team_id, user_id)`,
  ...rls("session_activity"),
  // The installation's, outside team scope like its instance models: only installation admins change them.
  `CREATE TABLE session_settings (
        setting       text PRIMARY KEY,
        default_value text NOT NULL,
        team_override boolean NOT NULL
      )`,
  `CREATE TABLE team_session_settings (
        team_id    text NOT NULL,
        setting    text NOT NULL,
        value      text NOT NULL,
        updated_at timestamptz NOT NULL,
        PRIMARY KEY (team_id, setting)
      )`,
  ...rls("team_session_settings"),
  `UPDATE sessions s SET owner_user_ids = ARRAY[a.owner_user_id], version = s.version + 1
     FROM agents a
    WHERE a.team_id = s.team_id AND a.id = s.agent_id AND a.owner_user_id IS NOT NULL AND s.owner_user_ids <> ARRAY[a.owner_user_id]`,
];

/** Every agent asks its owners (requirement 0004, AS25): the setting's column goes. */
const NO_ASK_OWNERS: readonly string[] = [`ALTER TABLE agents DROP COLUMN ask_owners`];

/** Recommended models (requirement 0006, RM1): the installation marks up to three of its live models; a team's marks are in its profiles' documents. */
const RECOMMENDED: readonly string[] = [`ALTER TABLE instance_models ADD COLUMN recommended boolean NOT NULL DEFAULT false`];

/**
 * Limits and the cap of active sessions inherited (requirements 0001 and
 * 0004): an agent holds only what it sets itself. What equalled the
 * former defaults becomes the model profile's and the session
 * settings' value, which start at the same numbers.
 */
const INHERITED_LIMITS = [
  `ALTER TABLE agents ALTER COLUMN max_active_sessions DROP NOT NULL, ALTER COLUMN max_active_sessions DROP DEFAULT`,
  `UPDATE agents SET max_active_sessions = NULL WHERE max_active_sessions = 3`,
  `UPDATE agents SET limits = limits - 'steps' WHERE limits->'steps' = '30'::jsonb`,
  `UPDATE agents SET limits = limits - 'inputTokens' WHERE limits->'inputTokens' = '300000'::jsonb`,
  `UPDATE agents SET limits = limits - 'runsPerTrigger' WHERE limits->'runsPerTrigger' = '10'::jsonb`,
];

/**
 * What started a piece of work (requirement 0005, CO3): a trigger's
 * `origin` as it named it; a session's, the one its first trigger named,
 * else its own id. A session made before is its own origin; a session's
 * is always set.
 */
const SESSION_ORIGIN = [
  `ALTER TABLE triggers ADD COLUMN origin text CHECK (char_length(origin) BETWEEN 1 AND 200)`,
  `ALTER TABLE sessions ADD COLUMN origin text CHECK (char_length(origin) BETWEEN 1 AND 200)`,
  `UPDATE sessions SET origin = id::text`,
  `ALTER TABLE sessions ALTER COLUMN origin SET NOT NULL`,
  `CREATE INDEX sessions_origin ON sessions (team_id, origin)`,
];

/**
 * The coordinator (requirement 0005, ADR 0005): an agent row of its own
 * kind, at most one per space, so its sessions, runs and usage keep their
 * keys; its setting (on, its run cap, the month its cap was announced);
 * a record per origin, sealed; the hand-overs, their need and why and the
 * answer sealed, their references kept as ids; triggers the coordination
 * sends; questions of kind `loop`. The host's views never list the
 * coordinator or its runs: it signs in nowhere.
 */
const COORDINATOR = [
  `ALTER TABLE agents ADD COLUMN kind text NOT NULL DEFAULT 'agent' CHECK (kind IN ('agent', 'coordinator'))`,
  `CREATE UNIQUE INDEX agents_one_coordinator ON agents (team_id) WHERE kind = 'coordinator'`,
  `CREATE TABLE coordinators (
        team_id        text PRIMARY KEY,
        agent_id       uuid NOT NULL,
        enabled        boolean NOT NULL,
        runs_per_month integer NOT NULL CHECK (runs_per_month BETWEEN 1 AND 10000),
        capped_month   text CHECK (capped_month ~ '^[0-9]{4}-[0-9]{2}$'),
        updated_at     timestamptz NOT NULL,
        version        integer NOT NULL CHECK (version >= 1),
        FOREIGN KEY (team_id, agent_id) REFERENCES agents (team_id, id)
      )`,
  ...rls("coordinators"),
  `CREATE TABLE coordination_records (
        id         uuid PRIMARY KEY,
        team_id    text NOT NULL,
        origin     text NOT NULL CHECK (char_length(origin) BETWEEN 1 AND 200),
        state      text NOT NULL CHECK (state IN ('open', 'closed')),
        doc        jsonb,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        closed_at  timestamptz,
        UNIQUE (team_id, id),
        UNIQUE (team_id, origin)
      )`,
  ...rls("coordination_records"),
  `CREATE TABLE hand_overs (
        id             uuid PRIMARY KEY,
        team_id        text NOT NULL,
        record_id      uuid NOT NULL,
        run_id         uuid NOT NULL,
        session_id     uuid NOT NULL,
        agent_id       uuid NOT NULL,
        refs           jsonb NOT NULL,
        body           jsonb NOT NULL,
        outcome        text CHECK (outcome IN ('joined', 'started', 'answered', 'declined')),
        answer         jsonb,
        to_agent_id    uuid,
        to_session_id  uuid,
        created_at     timestamptz NOT NULL,
        answered_at    timestamptz,
        FOREIGN KEY (team_id, record_id) REFERENCES coordination_records (team_id, id),
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id),
        CHECK ((outcome IS NULL) = (answered_at IS NULL))
      )`,
  `CREATE INDEX hand_overs_record ON hand_overs (team_id, record_id, created_at)`,
  `CREATE INDEX hand_overs_created ON hand_overs (team_id, created_at)`,
  ...rls("hand_overs"),
  `ALTER TABLE triggers DROP CONSTRAINT triggers_sender_check`,
  `ALTER TABLE triggers ADD CONSTRAINT triggers_sender_check CHECK (sender IN ('host', 'user', 'coordinator'))`,
  `ALTER TABLE questions DROP CONSTRAINT questions_kind_check`,
  `ALTER TABLE questions ADD CONSTRAINT questions_kind_check CHECK (kind IN ('agent', 'runner', 'loop'))`,
  `CREATE OR REPLACE VIEW host_agents AS SELECT id, team_id, owner_user_id, removed_at FROM agents WHERE kind = 'agent'`,
  `CREATE OR REPLACE VIEW host_runs AS
        SELECT r.id, r.team_id, r.agent_id, r.state,
               r.slice_started_at + interval '15 minutes' AS slice_ends_at,
               (SELECT s.id FROM steps s WHERE s.run_id = r.id ORDER BY s.n DESC LIMIT 1) AS step_id,
               r.session_id,
               (SELECT se.origin FROM sessions se WHERE se.team_id = r.team_id AND se.id = r.session_id) AS session_origin
          FROM runs r
         WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.team_id = r.team_id AND a.id = r.agent_id AND a.kind = 'coordinator')`,
];

/**
 * A step keeps the sources its call's answer named (the host's `{ feature,
 * kind, id }` or `{ connection, agent }` for a source without a check, a team
 * connection named by its id; null: unknown), for the memory and the in-hand
 * rule (requirement 0005, *Sources per step*). `memory_entries` and
 * `memory_proposals` held the memory this server once kept itself: nothing
 * reads them any more, and they go with their team (ME1).
 */
const MEMORY = [
  `ALTER TABLE steps ADD COLUMN sources jsonb`,
  // A team connection's step stored before: bound to its run's agent at that connection, by its id (its tool named `<connection>__…`, the longest name that fits); a host's stays unknown.
  `UPDATE steps s SET sources = jsonb_build_array(jsonb_build_object('connection', c.id::text, 'agent', r.agent_id::text))
     FROM runs r, connections c
    WHERE s.kind = 'tool' AND s.sources IS NULL AND r.team_id = s.team_id AND r.id = s.run_id
      AND c.team_id = s.team_id AND left(s.tool, char_length(c.name) + 2) = c.name || '__'
      AND NOT EXISTS (SELECT 1 FROM connections d WHERE d.team_id = s.team_id AND char_length(d.name) > char_length(c.name) AND left(s.tool, char_length(d.name) + 2) = d.name || '__')`,
  `ALTER TABLE triggers ADD COLUMN sources jsonb`,
  `ALTER TABLE hand_overs ADD COLUMN sources jsonb`,
  `CREATE TABLE memory_entries (
        id           uuid PRIMARY KEY,
        team_id      text NOT NULL,
        text         jsonb NOT NULL,
        sources      jsonb NOT NULL,
        origin       text NOT NULL CHECK (char_length(origin) BETWEEN 1 AND 200),
        confirmed_by text NOT NULL,
        created_at   timestamptz NOT NULL,
        updated_at   timestamptz NOT NULL,
        UNIQUE (team_id, id)
      )`,
  ...rls("memory_entries"),
  `CREATE TABLE memory_proposals (
        id             uuid PRIMARY KEY,
        team_id        text NOT NULL,
        session_id     uuid NOT NULL,
        lines          jsonb,
        owner_user_ids text[] NOT NULL,
        created_at     timestamptz NOT NULL,
        claimed_at     timestamptz NOT NULL,
        attempts       smallint NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 0 AND 3),
        applied_at     timestamptz,
        dropped_at     timestamptz,
        UNIQUE (team_id, session_id),
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id),
        CHECK (applied_at IS NULL OR dropped_at IS NULL)
      )`,
  ...rls("memory_proposals"),
  // A proposal's model call belongs to no run: its reserve is kept without one until charged or released, an hour at most.
  `ALTER TABLE credit_reserves ALTER COLUMN run_id DROP NOT NULL`,
  `ALTER TABLE credit_reserves ADD COLUMN reserved_at timestamptz NOT NULL DEFAULT now()`,
];

/**
 * No personal space (requirement 0003, *Teams*): every record of a
 * directory team of kind `personal` goes, children first, then those teams
 * (their members, invitations and codes with them), then the directory's
 * `kind` and `personal_user_id` with their check. The directory's columns
 * are dropped here rather than in its own list: migration 0005 above, and a
 * sharing product's older migrations, name them, and a new database applies
 * the directory's list before either.
 */
const NO_PERSONAL_SPACES: readonly string[] = [
  ...["memory_proposals", "memory_entries", "questions", "steps", "triggers", "hand_overs", "coordination_records", "runs", "agent_credentials", "oauth_pending", "session_activity", "sessions", "team_session_settings", "coordinators", "agents", "profiles", "connections", "instance_usage", "usage", "credit_reserves", "credit_months", "credit_caps", "credit_grants", "credit", "team_keys"].map(
    (table) => `DELETE FROM ${table} WHERE team_id IN (SELECT id::text FROM directory.teams WHERE kind = 'personal')`,
  ),
  `DELETE FROM directory.teams WHERE kind = 'personal'`,
  `ALTER TABLE directory.teams DROP COLUMN kind, DROP COLUMN personal_user_id`,
];

/**
 * Agents of the host (requirement 0005, *Agents of the host*): a hand-over
 * the coordinator passes to an agent that runs at the host is parked under
 * it until a time, and remembers the agents that did not take it. A parked
 * hand-over may be `withdrawn` (its handing run ended, or the session's
 * people withdrew it), the latter recorded as the session's activity.
 */
const OUTSIDE_AGENTS = [
  `ALTER TABLE hand_overs ADD COLUMN parked_agent_id uuid`,
  `ALTER TABLE hand_overs ADD COLUMN parked_until timestamptz`,
  `ALTER TABLE hand_overs ADD COLUMN not_taken_by uuid[] NOT NULL DEFAULT '{}'`,
  `ALTER TABLE hand_overs ADD CONSTRAINT hand_overs_parked CHECK ((parked_agent_id IS NULL) = (parked_until IS NULL) AND (parked_agent_id IS NULL OR outcome IS NULL))`,
  `CREATE INDEX hand_overs_parked_until ON hand_overs (team_id, parked_until) WHERE parked_agent_id IS NOT NULL`,
  `ALTER TABLE hand_overs DROP CONSTRAINT hand_overs_outcome_check`,
  `ALTER TABLE hand_overs ADD CONSTRAINT hand_overs_outcome_check CHECK (outcome IN ('joined', 'started', 'answered', 'declined', 'withdrawn'))`,
  `ALTER TABLE session_activity DROP CONSTRAINT session_activity_kind_check`,
  `ALTER TABLE session_activity ADD CONSTRAINT session_activity_kind_check CHECK (kind IN ('started', 'message', 'answered', 'stopped', 'closed', 'owners', 'approval', 'host-action', 'withdrawn'))`,
];

/** The server's team tables whose rows need no other row of the team (every other row hangs on one of them): what `gone_teams()` reads. */
const ANCHOR_TABLES = [
  "team_keys", "profiles", "agents", "connections", "usage", "instance_usage", "credit", "credit_grants", "credit_caps", "credit_months", "credit_reserves",
  "team_session_settings", "coordination_records", "memory_entries",
];

/** A foreign key made to cascade: a session goes with its agent, what hangs on a session with it. */
const cascade = (table: string, constraint: string, columns: string, target: string) =>
  `ALTER TABLE ${table} DROP CONSTRAINT ${constraint}, ADD CONSTRAINT ${constraint} FOREIGN KEY (${columns}) REFERENCES ${target} ON DELETE CASCADE`;

/**
 * Agents in the directory (ADR 0009): an agent's name, description, owner
 * and removal live in `directory.agents`, read from there, never copied;
 * this server's `agents` row (both kinds) keeps only what is its own, under
 * a foreign key to the directory's row of the same team, and goes with it,
 * its sessions and what hangs on them too (a team deleted in the directory,
 * a removed agent after the team's retention). The rows are copied (a name
 * or description over the limits shortened; an owner the directory does
 * not know leaves the agent removed); a row of a team the directory does not
 * have goes. `host_agents` keeps its grants and says where an agent runs
 * and which is a space's coordinator, nothing more. `gone_teams()` names the
 * teams the server holds rows of that the directory no longer has, across
 * row-level security, as their ids only.
 */
const AGENTS_IN_DIRECTORY = [
  cascade("sessions", "sessions_team_id_agent_id_fkey", "team_id, agent_id", "agents (team_id, id)"),
  cascade("agent_credentials", "agent_credentials_team_id_agent_id_fkey", "team_id, agent_id", "agents (team_id, id)"),
  cascade("coordinators", "coordinators_team_id_agent_id_fkey", "team_id, agent_id", "agents (team_id, id)"),
  ...["runs", "triggers", "questions", "session_activity", "hand_overs", "memory_proposals"].map((table) => cascade(table, `${table}_team_id_session_id_fkey`, "team_id, session_id", "sessions (team_id, id)")),
  cascade("questions", "questions_run_id_fkey", "run_id", "runs (id)"),
  `INSERT INTO directory.agents (id, team_id, name, description, owner_user_id, created_at, updated_at, removed_at)
     SELECT a.id, t.id, left(a.name, 100), left(a.description, 1000), u.id, a.created_at, a.updated_at,
            CASE WHEN a.owner_user_id IS NOT NULL AND u.id IS NULL THEN coalesce(a.removed_at, now()) ELSE a.removed_at END
       FROM agents a
       JOIN directory.teams t ON t.id::text = a.team_id
       LEFT JOIN directory.users u ON u.id::text = a.owner_user_id
     ON CONFLICT (id) DO NOTHING`,
  `DELETE FROM agents a WHERE NOT EXISTS (SELECT 1 FROM directory.agents d WHERE d.id = a.id AND d.team_id::text = a.team_id)`,
  // The view's grants (the installation's, to a host's role) are kept: read before it is dropped, given again after.
  `DO $$
   DECLARE
     grants text[];
     statement text;
   BEGIN
     SELECT array_agg(format('GRANT %s ON host_agents TO %s', a.privilege_type, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END))
       INTO grants
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'host_agents'::regclass AND a.grantee <> c.relowner;
     DROP VIEW host_agents;
     CREATE VIEW host_agents AS SELECT id, team_id, kind = 'coordinator' AS coordinator FROM agents;
     FOREACH statement IN ARRAY coalesce(grants, '{}') LOOP EXECUTE statement; END LOOP;
   END $$`,
  `ALTER TABLE agents DROP COLUMN name, DROP COLUMN description, DROP COLUMN owner_user_id, DROP COLUMN removed_at`,
  `ALTER TABLE agents ADD COLUMN team_uuid uuid GENERATED ALWAYS AS (team_id::uuid) STORED`,
  `ALTER TABLE agents ADD CONSTRAINT agents_directory FOREIGN KEY (team_uuid, id) REFERENCES directory.agents (team_id, id) ON DELETE CASCADE`,
  `CREATE FUNCTION gone_teams() RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ${SERVER_SCHEMA}, pg_temp AS $$
     ${ANCHOR_TABLES.map((table) => `SELECT team_id FROM ${table}`).join(" UNION ")}
     EXCEPT SELECT id::text FROM directory.teams
   $$`,
];

/**
 * A team's hold (ADR 0010, rule 6): while its row is there no run of the
 * team starts. A row needs no other, so `gone_teams()` reads it too.
 */
const TEAM_HOLDS = [
  `CREATE TABLE team_holds (
        team_id    text PRIMARY KEY,
        held_since timestamptz NOT NULL
      )`,
  ...rls("team_holds"),
  `CREATE OR REPLACE FUNCTION gone_teams() RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ${SERVER_SCHEMA}, pg_temp AS $$
     ${[...ANCHOR_TABLES, "team_holds"].map((table) => `SELECT team_id FROM ${table}`).join(" UNION ")}
     EXCEPT SELECT id::text FROM directory.teams
   $$`,
];

/**
 * Two holds and the host's view of credit (ADR 0010, rule 6; ADR 0006 §5):
 * a team keeps one hold of each kind, the host's and an installation
 * admin's manual one, a hold from before becoming the host's. `host_credit`
 * has a row per team with credit or a hold: the host's monthly budget (not
 * an installation admin's override), threshold, largest grant and prepaid
 * balance (0 without credit), and each hold. A host compares it before it
 * pushes a team's credit or hold, so it calls only for a change. Like the
 * other host views it reads as its owner, across teams, with no content
 * column; the installation grants it.
 */
const HOST_CREDIT = [
  `ALTER TABLE team_holds ADD COLUMN kind text NOT NULL DEFAULT 'host' CHECK (kind IN ('host', 'manual'))`,
  `ALTER TABLE team_holds ALTER COLUMN kind DROP DEFAULT`,
  `ALTER TABLE team_holds DROP CONSTRAINT team_holds_pkey, ADD PRIMARY KEY (team_id, kind)`,
  `CREATE VIEW host_credit AS
        SELECT t.team_id, c.monthly_micros, c.low_micros, c.grant_max_micros, coalesce(c.prepaid_micros, 0) AS prepaid_micros,
               EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = t.team_id AND h.kind = 'host') AS host_held,
               EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = t.team_id AND h.kind = 'manual') AS manual_held
          FROM (SELECT team_id FROM credit UNION SELECT team_id FROM team_holds) t
          LEFT JOIN credit c ON c.team_id = t.team_id`,
];

/**
 * Who set a manual hold (ADR 0010, rule 6): the installation admin's
 * directory user, kept for the record and named to the host when the hold
 * is set or lifted (`hold.set`, `hold.lifted`). The host's hold names no
 * one; a manual hold from before names no one either.
 */
const HOLD_BY = [`ALTER TABLE team_holds ADD COLUMN held_by text CHECK (held_by IS NULL OR kind = 'manual')`];

/**
 * A trigger's instruction (requirement 0004, *Work intake*): the host's
 * text from a person of the team for that work, sealed like the body and
 * purged with it.
 */
const TRIGGER_INSTRUCTION = [`ALTER TABLE triggers ADD COLUMN instruction jsonb`];

/**
 * Model profiles are the organization's (requirement 0004, *Model
 * profiles*): each team's profiles move to its team's organization, so the
 * teams of one organization share them; names were never unique, so two
 * teams' profiles of one name both stay. Their API keys were sealed under
 * the team's key and cannot be opened under the organization's: they are
 * cleared, to be given again. Beyond three recommended profiles in an
 * organization the later ones lose the mark. A team's agent names a profile
 * of its organization only (the store's check); a profile goes with its
 * organization. The organization's key sits in `team_keys` under the
 * organization's id, so `gone_teams()` keeps a live organization's.
 */
const ORGANIZATION_PROFILES = [
  `ALTER TABLE agents DROP CONSTRAINT agents_team_id_profile_id_fkey`,
  `ALTER TABLE profiles ADD COLUMN organization_id uuid REFERENCES directory.organizations (id) ON DELETE CASCADE`,
  `UPDATE profiles p SET organization_id = d.organization_id, api_key = NULL
     FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id
    WHERE t.id::text = p.team_id`,
  `UPDATE agents SET profile_id = NULL, version = version + 1 WHERE profile_id IN (SELECT id FROM profiles WHERE organization_id IS NULL)`,
  `DELETE FROM profiles WHERE organization_id IS NULL`,
  `UPDATE profiles SET doc = jsonb_set(doc, '{recommended}', 'false')
    WHERE id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY organization_id ORDER BY created_at, id) AS n FROM profiles WHERE doc->>'recommended' = 'true') r WHERE n > 3)`,
  `DROP POLICY profiles_team ON profiles`,
  `ALTER TABLE profiles DROP COLUMN team_id`,
  `ALTER TABLE profiles ALTER COLUMN organization_id SET NOT NULL`,
  `CREATE INDEX profiles_organization ON profiles (organization_id, created_at)`,
  `ALTER TABLE agents ADD CONSTRAINT agents_profile FOREIGN KEY (profile_id) REFERENCES profiles (id)`,
  // Read in the organization's scope or a team's of it; written in the organization's.
  `CREATE POLICY profiles_organization ON profiles
        USING (organization_id::text = current_setting('app.organization_id', true)
               OR organization_id = (SELECT d.organization_id FROM directory.teams t JOIN directory.departments d ON d.id = t.department_id WHERE t.id::text = current_setting('app.team_id', true)))
        WITH CHECK (organization_id::text = current_setting('app.organization_id', true))`,
  `CREATE OR REPLACE FUNCTION gone_teams() RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ${SERVER_SCHEMA}, pg_temp AS $$
     ${[...ANCHOR_TABLES.filter((table) => table !== "profiles"), "team_holds"].map((table) => `SELECT team_id FROM ${table}`).join(" UNION ")}
     EXCEPT SELECT id::text FROM directory.teams
     EXCEPT SELECT id::text FROM directory.organizations
   $$`,
];

/**
 * A team moved to a department of another organization (by whichever
 * product keeps the directory's teams) leaves the old one's profiles in
 * the same transaction (ADR 0011, rule 6): its agents name none until one
 * of the new organization's is chosen, and its coordinator, which needs
 * one, is switched off. A security definer, as the mover's role has no
 * right on this schema and binds no team.
 */
const MOVED_TEAMS = [
  `CREATE FUNCTION leave_profiles() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${SERVER_SCHEMA}, pg_temp AS $$
   DECLARE
     organization uuid := (SELECT d.organization_id FROM directory.departments d WHERE d.id = NEW.department_id);
   BEGIN
     UPDATE coordinators c SET enabled = false, updated_at = now(), version = c.version + 1
       FROM agents a JOIN profiles p ON p.id = a.profile_id
      WHERE c.team_id = NEW.id::text AND c.enabled AND a.team_id = c.team_id AND a.id = c.agent_id AND p.organization_id <> organization;
     UPDATE agents a SET profile_id = NULL, updated_at = now(), version = a.version + 1
       FROM profiles p
      WHERE a.team_id = NEW.id::text AND p.id = a.profile_id AND p.organization_id <> organization;
     RETURN NULL;
   END $$`,
  `CREATE TRIGGER teams_leave_profiles AFTER UPDATE OF department_id ON directory.teams
     FOR EACH ROW WHEN (OLD.department_id IS DISTINCT FROM NEW.department_id) EXECUTE FUNCTION leave_profiles()`,
];

/**
 * A personal agent's notes (requirement 0005, *A personal agent's notes*):
 * each waits for the agent's owner, sealed, until they share or discard it;
 * a shared one until the memory service took it. They go with their session.
 */
const NOTES = [
  `CREATE TABLE memory_notes (
        id          uuid PRIMARY KEY,
        team_id     text NOT NULL,
        session_id  uuid NOT NULL,
        n           integer NOT NULL,
        note        jsonb NOT NULL,
        sources     jsonb NOT NULL,
        opened      jsonb NOT NULL,
        created_at  timestamptz NOT NULL,
        approved_by text,
        approved_at timestamptz,
        tried_at    timestamptz,
        paid_tries  integer NOT NULL DEFAULT 0,
        UNIQUE (team_id, session_id, n),
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id) ON DELETE CASCADE,
        CHECK ((approved_by IS NULL) = (approved_at IS NULL))
      )`,
  ...rls("memory_notes"),
];

/**
 * Whom the names of a session stand for (ADR 0013; requirement 0005,
 * *Subjects*): the host's or a person's word, sealed, one row for each time
 * something was settled, none ever changed. They go with their session.
 */
const SUBJECTS = [
  `CREATE TABLE session_subjects (
        seq        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        team_id    text NOT NULL,
        session_id uuid NOT NULL,
        trigger_id uuid,
        names      jsonb NOT NULL,
        settled_by text,
        settled_at timestamptz NOT NULL,
        FOREIGN KEY (team_id, session_id) REFERENCES sessions (team_id, id) ON DELETE CASCADE
      )`,
  `CREATE INDEX session_subjects_session ON session_subjects (team_id, session_id, seq)`,
  // Whom the answers of a session under way named was not kept.
  `INSERT INTO session_subjects (team_id, session_id, names, settled_at) SELECT team_id, id, '"unknown"', now() FROM sessions WHERE state = 'open'`,
  ...rls("session_subjects"),
  `ALTER TABLE questions DROP CONSTRAINT questions_kind_check`,
  `ALTER TABLE questions ADD CONSTRAINT questions_kind_check CHECK (kind IN ('agent', 'runner', 'loop', 'subject'))`,
];

/**
 * When the server next has work (ADR 0006 §5; requirement 0002, *Asleep
 * between work*): one row for the installation, `due_at`, for a host whose
 * platform stops a server nobody calls. The earliest of: a run working (its
 * slice's start: due all the while, and if its process is gone until the
 * scheduler takes it back), a queued run's turn, a parked hand-over's end, and
 * six hours after the last hourly pass (at once without one); and while its
 * cache is still warm, the summary of a long conversation waiting on a person
 * (`SUMMARY_LEAD_MS`, `SUMMARY_MIN_TOKENS` in the runner). A queued run
 * only a call to this server or the next pass lets go on is not due: its team
 * held, its agent paused, removed or without its owner, or waiting on credit.
 * Nor is a wait on a person itself. `hourly_pass` is the installation's one
 * row, without a team. `retries` and `lost_slices` let a run that gets nowhere
 * wait longer each time, or end, so that it does not keep the server up.
 */
const NEXT_WORK = [
  `ALTER TABLE runs ADD COLUMN retries integer NOT NULL DEFAULT 0 CHECK (retries >= 0),
     ADD COLUMN lost_slices integer NOT NULL DEFAULT 0 CHECK (lost_slices >= 0)`,
  `CREATE TABLE hourly_pass (
        one boolean PRIMARY KEY DEFAULT true CHECK (one),
        at  timestamptz NOT NULL
      )`,
  // Across teams: `runs_queue` starts with the team.
  `CREATE INDEX runs_due ON runs (queued_at) WHERE state IN ('queued', 'working')`,
  `CREATE INDEX runs_summary_due ON runs (cache_until) WHERE state IN ('input_required', 'auth_required') AND summary IS NULL`,
  `CREATE VIEW host_next_work AS
        SELECT LEAST(
          (SELECT min(CASE r.state WHEN 'working' THEN r.slice_started_at ELSE r.queued_at END)
             FROM runs r JOIN agents a ON a.team_id = r.team_id AND a.id = r.agent_id JOIN directory.agents d ON d.id = a.id
            WHERE r.state IN ('queued', 'working')
              AND (r.state = 'working'
                   OR (r.waiting_on->>'kind' IS DISTINCT FROM 'credit'
                       AND NOT a.paused
                       AND d.removed_at IS NULL
                       AND (d.owner_user_id IS NULL OR EXISTS (SELECT 1 FROM directory.members m WHERE m.team_id = d.team_id AND m.user_id = d.owner_user_id))
                       AND NOT EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = r.team_id)))),
          (SELECT min(r.cache_until) - interval '90 seconds' FROM runs r
            WHERE r.state IN ('input_required', 'auth_required') AND r.summary IS NULL AND r.cache_until > now()
              AND r.transcript IS NOT NULL AND r.waiting_on->>'callId' IS NOT NULL
              AND (SELECT s.input_tokens FROM steps s WHERE s.team_id = r.team_id AND s.run_id = r.id AND s.kind = 'model' AND s.tool IS NULL ORDER BY s.n DESC LIMIT 1) > 30000
              AND NOT EXISTS (SELECT 1 FROM team_holds h WHERE h.team_id = r.team_id)),
          (SELECT min(parked_until) FROM hand_overs WHERE parked_agent_id IS NOT NULL),
          COALESCE((SELECT at + interval '6 hours' FROM hourly_pass), now())
        ) AS due_at`,
];

/**
 * The model that answers the memory's questions (requirement 0005, ME16): a
 * row of `agents` of its own kind, at most one per team, and in
 * `host_agents`, whose grants stay, a column that says which it is.
 */
const MEMORY_MODEL = [
  `ALTER TABLE agents DROP CONSTRAINT agents_kind_check, ADD CONSTRAINT agents_kind_check CHECK (kind IN ('agent', 'coordinator', 'memory'))`,
  `CREATE UNIQUE INDEX agents_one_memory ON agents (team_id) WHERE kind = 'memory'`,
  `CREATE OR REPLACE VIEW host_agents AS SELECT id, team_id, kind = 'coordinator' AS coordinator, kind = 'memory' AS memory FROM agents`,
];

export const MIGRATIONS: readonly Migration[] = [
  { name: "0001-server", statements: SERVER },
  { name: "0002-host-views-active-sessions", statements: HOST },
  { name: "0003-active-sessions-cap", statements: CAP },
  { name: "0004-host-runs-session", statements: HOST_SESSION },
  { name: "0005-team-profiles", statements: TEAM_PROFILES },
  { name: "0006-instance-models", statements: INSTANCE_MODELS },
  { name: "0007-credit", statements: CREDIT },
  { name: "0008-credit-grant-max", statements: GRANT_MAX },
  { name: "0009-sessions-page", statements: SESSIONS_PAGE },
  { name: "0010-no-ask-owners", statements: NO_ASK_OWNERS },
  { name: "0011-recommended-models", statements: RECOMMENDED },
  { name: "0012-inherited-limits", statements: INHERITED_LIMITS },
  { name: "0013-session-origin", statements: SESSION_ORIGIN },
  { name: "0014-coordinator", statements: COORDINATOR },
  { name: "0015-memory", statements: MEMORY },
  { name: "0016-no-personal-spaces", statements: NO_PERSONAL_SPACES },
  { name: "0017-outside-agents", statements: OUTSIDE_AGENTS },
  { name: "0018-agents-in-directory", statements: AGENTS_IN_DIRECTORY },
  { name: "0019-team-holds", statements: TEAM_HOLDS },
  { name: "0020-host-credit", statements: HOST_CREDIT },
  { name: "0021-hold-by", statements: HOLD_BY },
  { name: "0022-trigger-instruction", statements: TRIGGER_INSTRUCTION },
  { name: "0023-organization-profiles", statements: ORGANIZATION_PROFILES },
  { name: "0024-moved-teams-profiles", statements: MOVED_TEAMS },
  { name: "0025-memory-notes", statements: NOTES },
  { name: "0026-session-subjects", statements: SUBJECTS },
  { name: "0027-host-next-work", statements: NEXT_WORK },
  { name: "0028-memory-model", statements: MEMORY_MODEL },
];

/** Brings the database to this version's tables: the directory, then the server's own. Answers the names applied now. */
export async function migrateDatabase(db: TransactionalSqlDatabase): Promise<string[]> {
  return [...(await migrateDirectory(db)), ...(await migrate(db, MIGRATIONS, SERVER_SCHEMA))];
}
