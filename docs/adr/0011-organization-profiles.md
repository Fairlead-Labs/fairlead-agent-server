# ADR 0011: Model profiles are the organization's

- Status: **proposed**.
- Amends: [ADR 0001](0001-architecture.md) §3 (a team's model profiles
  and the key that seals their API keys), [ADR 0007](0007-instance-models-and-credit.md)
  (who recommends profiles).
- With: [ADR 0003](0003-directory.md) (organizations and departments in
  the directory).
- Requirements: [0001](../requirements/0001-runs.md),
  [0004](../requirements/0004-agents-sessions-connections.md),
  [0006](../requirements/0006-instance-models-and-credit.md).

## Context

Every team sits in a department of an organization. Which model accounts
its agents may use is usually decided once for the whole organization:
the contract with a provider, its keys and its data protection terms are
the organization's, not each team's. Profiles kept per team made every
team repeat that, and let a team admin bring an account the organization
never agreed to.

## Decision

1. **A profile belongs to an organization**, never to a team. The agents
   of every team in it, team and personal agents alike, choose from its
   profiles; an agent never names another organization's (the store
   refuses it, 400 `Unknown profile`).
2. **Its admins keep them**: `POST`, `PATCH` and `DELETE
   /organizations/{organization}/profiles` are the organization's admins'
   (directory `organization_admins`); a department's admins and the
   members of its teams read them (`GET` there, and a team's members at
   `GET /teams/{team}/profiles`); anyone else 404.
3. **The organization's key** seals a profile's API key: an entry of the
   key store under the organization's id, purpose `model-key`, removed
   once the organization is gone. A cloud route is still reached as the
   running team's own identity.
4. **Credit stays per team.** A run on an instance model is paid from
   its team's credit; a member choosing a recommended model makes the
   organization's profile on it while their team has credit.
5. A profile goes with its organization.
6. **A team that moves leaves its profiles behind.** The directory's teams
   may be moved by another product, so a trigger on
   `directory.teams.department_id` clears the profile of the team's agents
   and switches its coordinator off in the same transaction when the
   organization changes. Without it the agents could not run, and the old
   organization could delete neither the profile nor itself. The trigger's
   function runs with this server's rights: the mover needs none on its
   tables.

## Consequences

- One profile serves every team of an organization; deleting it waits
  until no agent of any of them names it.
- Existing profiles moved to their team's organization; their API keys,
  sealed under the team's key, were cleared and are given again; beyond
  three recommended profiles in an organization the later ones lost the
  mark.
- After a move to another organization someone chooses a profile for each
  agent again; until then its runs end for want of one.
- A team admin who is not an organization admin no longer adds a model
  account.
