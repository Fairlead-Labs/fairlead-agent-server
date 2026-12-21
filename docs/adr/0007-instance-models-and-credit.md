# ADR 0007: Instance models paid from a team's credit

- Status: **accepted**, built.
- Requirement: [0006](../requirements/0006-instance-models-and-credit.md).
- Amends [ADR 0001](0001-architecture.md) §9 (*The team's own model
  account*) and [ADR 0006](0006-the-host.md) §1 (the host may also set a
  team's credit).

## Context

Every team brings its own model account (ADR 0001 §9), so the provider's
spend limit is the money cap and the server prices nothing. An
installation may want to offer models on its own accounts as well, so a
team can start without one. Then the installation pays the provider, and
the server must know what each team spends and stop it at a limit before
the money is spent, not after.

## Decision

1. **Instance models are installation records.** The models, their
   routes and their prices live in two installation-wide tables beside the
   teams' (`instance_models`, `instance_model_prices`), outside team scope
   like the directory: they say what the installation offers, not what a
   team holds. Only installation admins change them.
2. **Keys stay in configuration.** `INSTANCE_MODEL_KEYS` names each key
   and the variable it is read from; a model names a key by its name. No
   key value is in the database, an answer or a log, and a team never
   learns a key's name.
3. **A cloud route is the installation's own identity** (`InstanceIdentity`,
   a port beside `TeamIdentity`). This is a deliberate exception to RN18
   (each team's own identity): only an installation admin's instance model
   ever reaches it, so a team cannot point it anywhere.
4. **Money, not tokens.** Each call is priced in micro-euros from its
   uncached input, cache reads, cache writes and output, at the price row
   in force when the call is made, and the cost is stored on the step.
   Prices are append-only rows, so a change applies from the next call and
   what was charged never moves. Integers throughout, rounded up per call.
5. **A team's own account is not priced.** Its steps carry tokens, cache
   tokens included, but no cost: the provider bills the team.
6. **Credit before the call.** A reserve of the call's worst
   case, taken atomically against the team's month and any cap, is the
   only guard; a run that cannot reserve parks in the queue, like any run
   waiting, and nothing is skipped. The host sets a team's credit and adds
   prepaid grants; the server never charges anyone. The month's budget is
   spent before the prepaid balance. Each call's reserve is a row of its
   own, and a pool's reserve is the sum of those of runs not ended: a run
   that ends, however, holds nothing, and a stopped process's reserves
   are released at the run's next claim.
7. **Recommended models are marks, not a second catalogue.** The
   installation marks up to three live instance models and an
   organization up to three of its profiles; a client lists them first. A
   member may turn a recommended instance model into their organization's
   profile without an admin, because the installation chose the model and
   the team's credit bounds what it costs; every other profile stays the
   organization's admins' ([ADR 0011](0011-organization-profiles.md)).

## Rejected

- **A token budget per team:** tokens of different models and of cache
  reads and writes cost very different amounts; a budget in tokens either
  over- or under-charges.
- **Keys in the database, sealed:** a key would then be one database
  read and the installation's key wrapper away; configuration keeps it in
  the deployment's secret store.
- **The model's price read from the provider:** none publishes a price API
  in the currency and with the markup the installation charges.
- **Checking after the call:** a team at its limit could still start any
  number of calls; only a reserve before the call holds the limit.

## Consequences

- An installation offering instance models pays their providers and
  carries their processing terms for its teams.
- Every call on an instance model reads the price row in force; the cost
  of a past call is its step's, never recomputed.
- The instance models' usage per model is a table of its own beside
  `usage`, whose key stays (day, agent, user): a version still running
  during a deploy keeps writing it.
