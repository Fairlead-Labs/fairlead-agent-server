import { migrate, type Migration } from "../db/migrate.js";
import type { TransactionalSqlDatabase } from "../db/sql-database.js";

/**
 * The directory's migrations (requirement 0003, *Shared with another
 * product*), in the schema `directory` with their own ledger,
 * `directory.schema_migrations`. This repository alone writes them; another
 * product sharing the database runs them in its own tests and reads the
 * ledger to know the version it finds. No other import of this repository
 * is needed for that (the `./directory` export).
 *
 * A released migration is never edited: a change is a new entry. One
 * change is the server's: its migration `0016-no-personal-spaces` dropped
 * `teams.kind` and `teams.personal_user_id` with their check, after the
 * migrations that name them on both sides ran.
 */
export const DIRECTORY_MIGRATIONS: readonly Migration[] = [
  {
    name: "0001-directory",
    statements: [
      `CREATE TABLE directory.users (
        id         uuid PRIMARY KEY,
        issuer     text NOT NULL,
        subject    text NOT NULL,
        email      text,
        created_at timestamptz NOT NULL,
        UNIQUE (issuer, subject)
      )`,
      `CREATE TABLE directory.teams (
        id               uuid PRIMARY KEY,
        name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        kind             text NOT NULL DEFAULT 'team' CHECK (kind IN ('team', 'personal')),
        personal_user_id uuid UNIQUE REFERENCES directory.users (id),
        created_at       timestamptz NOT NULL,
        CHECK ((kind = 'personal') = (personal_user_id IS NOT NULL))
      )`,
      `CREATE TABLE directory.members (
        team_id   uuid NOT NULL REFERENCES directory.teams (id) ON DELETE CASCADE,
        user_id   uuid NOT NULL REFERENCES directory.users (id),
        role      text NOT NULL CHECK (role IN ('admin', 'member')),
        joined_at timestamptz NOT NULL,
        PRIMARY KEY (team_id, user_id)
      )`,
      `CREATE INDEX members_user ON directory.members (user_id)`,
      `CREATE TABLE directory.invitations (
        id         uuid PRIMARY KEY,
        team_id    uuid NOT NULL REFERENCES directory.teams (id) ON DELETE CASCADE,
        email      text NOT NULL,
        role       text NOT NULL CHECK (role IN ('admin', 'member')),
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL
      )`,
      `CREATE INDEX invitations_team ON directory.invitations (team_id)`,
      `CREATE TABLE directory.join_codes (
        id         uuid PRIMARY KEY,
        team_id    uuid NOT NULL REFERENCES directory.teams (id) ON DELETE CASCADE,
        code_hash  text NOT NULL UNIQUE,
        role       text NOT NULL CHECK (role IN ('admin', 'member')),
        expires_at timestamptz NOT NULL,
        uses_left  integer NOT NULL CHECK (uses_left >= 0),
        created_at timestamptz NOT NULL
      )`,
      `CREATE INDEX join_codes_team ON directory.join_codes (team_id)`,
],
  },
  {
    // A deleted account (the sign-in service's `POST /users/deleted`): the user's row stays, marked;
    // a team's retention, one value read by every product sharing the directory for its own records (null: 30 days).
    name: "0002-deleted-users-team-retention",
    statements: [
      `ALTER TABLE directory.users ADD COLUMN deleted_at timestamptz`,
      `CREATE INDEX users_deleted ON directory.users (deleted_at) WHERE deleted_at IS NOT NULL`,
      `ALTER TABLE directory.teams ADD COLUMN retention_days integer CHECK (retention_days BETWEEN 0 AND 36500)`,
    ],
  },
  {
    // Every agent of a team, under the one id it has in every product (ADR 0009): this repository alone writes it; another product's role reads it.
    // A personal agent's owner is fixed when it is made; a removed agent is deleted after its team's retention.
    name: "0003-agents",
    statements: [
      `CREATE TABLE directory.agents (
        id            uuid PRIMARY KEY,
        team_id       uuid NOT NULL REFERENCES directory.teams (id) ON DELETE CASCADE,
        name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        description   text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
        owner_user_id uuid REFERENCES directory.users (id),
        created_at    timestamptz NOT NULL,
        updated_at    timestamptz NOT NULL,
        removed_at    timestamptz,
        UNIQUE (team_id, id)
      )`,
      `CREATE INDEX agents_owner ON directory.agents (owner_user_id) WHERE owner_user_id IS NOT NULL`,
      `CREATE INDEX agents_removed ON directory.agents (team_id, removed_at) WHERE removed_at IS NOT NULL`,
    ],
  },
  {
    // A team gone in a product sharing the directory that keeps its row for a while (deleted, or a requested deletion
    // taking effect then): when it is or will be gone, null while it is live. That product writes it; this server deletes
    // its own teams' rows instead. A gone team blocks no account deletion (requirement 0003, DL6).
    name: "0004-gone-teams",
    statements: [`ALTER TABLE directory.teams ADD COLUMN gone_at timestamptz`],
  },
  {
    // Organizations and departments above teams (requirement 0003, *Organizations*): every team sits in a department of one
    // organization. Each existing team gets its own, both named after it, its admins the organization's admins. A team
    // inserted without a department gets its own the same way (the trigger), so a writer that names none keeps working.
    name: "0005-organizations",
    statements: [
      `CREATE TABLE directory.organizations (
        id         uuid PRIMARY KEY,
        name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        created_at timestamptz NOT NULL
      )`,
      `CREATE TABLE directory.departments (
        id              uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES directory.organizations (id) ON DELETE CASCADE,
        name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
        created_at      timestamptz NOT NULL
      )`,
      `CREATE INDEX departments_organization ON directory.departments (organization_id)`,
      `CREATE TABLE directory.organization_admins (
        organization_id uuid NOT NULL REFERENCES directory.organizations (id) ON DELETE CASCADE,
        user_id         uuid NOT NULL REFERENCES directory.users (id),
        granted_at      timestamptz NOT NULL,
        PRIMARY KEY (organization_id, user_id)
      )`,
      `CREATE INDEX organization_admins_user ON directory.organization_admins (user_id)`,
      `CREATE TABLE directory.department_admins (
        department_id uuid NOT NULL REFERENCES directory.departments (id) ON DELETE CASCADE,
        user_id       uuid NOT NULL REFERENCES directory.users (id),
        granted_at    timestamptz NOT NULL,
        PRIMARY KEY (department_id, user_id)
      )`,
      `CREATE INDEX department_admins_user ON directory.department_admins (user_id)`,
      // A department with teams cannot be deleted (RESTRICT): it is emptied first.
      `ALTER TABLE directory.teams ADD COLUMN department_id uuid REFERENCES directory.departments (id) ON DELETE RESTRICT`,
      `WITH t AS (SELECT id, name, created_at, gen_random_uuid() AS organization_id, gen_random_uuid() AS department_id FROM directory.teams),
            o AS (INSERT INTO directory.organizations (id, name, created_at) SELECT organization_id, name, created_at FROM t),
            d AS (INSERT INTO directory.departments (id, organization_id, name, created_at) SELECT department_id, organization_id, name, created_at FROM t)
       UPDATE directory.teams SET department_id = t.department_id FROM t WHERE directory.teams.id = t.id`,
      `INSERT INTO directory.organization_admins (organization_id, user_id, granted_at)
       SELECT d.organization_id, m.user_id, now() FROM directory.members m
         JOIN directory.teams t ON t.id = m.team_id JOIN directory.departments d ON d.id = t.department_id
        WHERE m.role = 'admin'`,
      `CREATE FUNCTION directory.team_own_department() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE organization uuid := gen_random_uuid();
        BEGIN
          IF NEW.department_id IS NULL THEN
            NEW.department_id := gen_random_uuid();
            INSERT INTO directory.organizations (id, name, created_at) VALUES (organization, NEW.name, NEW.created_at);
            INSERT INTO directory.departments (id, organization_id, name, created_at) VALUES (NEW.department_id, organization, NEW.name, NEW.created_at);
          END IF;
          RETURN NEW;
        END $$`,
      `CREATE TRIGGER teams_own_department BEFORE INSERT ON directory.teams FOR EACH ROW EXECUTE FUNCTION directory.team_own_department()`,
      `ALTER TABLE directory.teams ALTER COLUMN department_id SET NOT NULL`,
      `CREATE INDEX teams_department ON directory.teams (department_id)`,
    ],
  },
  {
    // Since when a member is their team's admin (requirement 0003, OR7), as an organization's and a department's admins have it: a new
    // admin confirms nothing that another one asked for. The trigger dates every writer's change of a role, one that knows of no date too.
    name: "0006-admin-since",
    statements: [
      `ALTER TABLE directory.members ADD COLUMN admin_since timestamptz`,
      `UPDATE directory.members SET admin_since = joined_at WHERE role = 'admin'`,
      `CREATE FUNCTION directory.member_admin_since() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.role <> 'admin' THEN
            NEW.admin_since := NULL;
          ELSIF NEW.admin_since IS NULL THEN
            NEW.admin_since := CASE WHEN TG_OP = 'INSERT' THEN NEW.joined_at ELSE now() END;
          END IF;
          RETURN NEW;
        END $$`,
      `CREATE TRIGGER members_admin_since BEFORE INSERT OR UPDATE ON directory.members FOR EACH ROW EXECUTE FUNCTION directory.member_admin_since()`,
    ],
  },
];

/** Brings the `directory` schema to this version. */
export const migrateDirectory = (db: TransactionalSqlDatabase) => migrate(db, DIRECTORY_MIGRATIONS, "directory");
