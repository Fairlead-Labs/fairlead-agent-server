# Requirement 0006: Instance models and credit

- Status: **proposed**. Phase 1 (instance models, prices and the cost of
  every call) is **built**; phase 2 (credit and its enforcement) is
  specified, not built.
- Architecture: [ADR 0007](../adr/0007-instance-models-and-credit.md).
- Amends [requirement 0001](0001-runs.md) (*Limits*: a call on an instance
  model is priced and, from phase 2, paid from the team's credit) and
  [requirement 0004](0004-agents-sessions-connections.md) (*Model
  profiles*, *Usage and budgets*).

## Instance models

A team brings its own model account (requirement 0004). An installation
may also offer **instance models**: models on the installation's own
accounts, which any team may pick, paid from the team's credit.

- **Keys in configuration.** `INSTANCE_MODEL_KEYS` names the
  installation's API keys and the variable each is read from
  ([`docs/configuration.md`](../configuration.md)). The values are read
  once at the start, never stored, returned or logged; a malformed list or
  a named variable that is unset stops the start, naming the variable and
  never its value.
- **Cloud routes** (Vertex AI) are reached as the installation's own
  identity (`InstanceIdentity`), chosen by configuration
  (`INSTANCE_IDENTITY`). Only an instance model, made by an installation
  admin, ever reaches it: a team's profile cannot name an identity.
- **An instance model** has a name, a route (`claude-api`, `openai` or
  `vertex`), the provider's model id, the name of a configured key (a key
  route) or a project and location (Vertex AI), an effort and, on the
  Anthropic routes, its cache window (`5m` by default), fixed at creation
  so that one cache-write price holds. It is made with its first price, so
  every live model can be priced. A Vertex AI model needs the
  installation's identity configured. Its name, effort and key name change
  by compare-and-set; it is retired, never deleted, and a retired model
  never comes back: changing it or its prices is 409.
- **Prices** are per million tokens in micro-euros (millionths of a euro),
  for uncached input, cache reads, cache writes and output. A price row
  applies from its `validFrom` (now or later, never earlier) until the
  next; the rows are append-only.
- **Managed by installation admins** (`OIDC_ADMIN_ROLE`): `GET`, `POST
  /instance-models`, `PATCH /instance-models/:id`, `POST …/:id/retire`,
  `GET` and `POST …/:id/prices`. Every signed-in user lists the live
  models with their current price, without the key name or the
  installation's project.

## Profiles on an instance model

- A profile with provider `instance` names an instance model
  (`instanceModelId`) and holds only its name and effort: an API key,
  region, project, role, endpoint, tenant, client or cache window is 400.
  A retired or unknown model is 400. Its `model` is the instance model's,
  for display.
- A run on a profile whose instance model was retired meanwhile fails
  without a model call (`model-retired`); one whose key or identity the
  installation no longer has fails the same way
  (`instance-model-unavailable`), which only the installation can fix.

## Cost of every call

- Each model call's step records its input, cache-read, cache-write and
  output tokens, and for an instance model the model and the call's cost
  in micro-euros: `ceil((uncached × input + cache reads × cache read +
  cache writes × cache write + output × output) / 1,000,000)` at the price
  in force when the call was made (before the first price row starts, as
  read by a clock behind the one that stamped it, that first row: a call
  is never free). A later price change leaves it as it was.
- Usage per day, agent and user gains the cache tokens and the cost; the
  instance models' share is kept per model beside it (`instanceUsage` in
  the usage answer), so the usage rows keep their key. A team's admins
  read both, an installation admin each team's totals with its cost.

## Credit (phase 2, specified)

- A team's monthly credit in euros (null: no instance models), set by the
  host or, as an override, by an installation admin; prepaid grants on
  top, each with a reference unique per team; caps per agent and per user
  inside the pool, set by the team's admins.
- Before every call on an instance model the runner reserves the call's
  worst case (the next request's estimated input at the input price plus
  the output limit at the output price) against the team's month and any
  cap, atomically; a run that cannot reserve goes back to the queue
  waiting on credit and is claimed again once credit is back. After the
  call the actual cost is charged and the reserve released.
- The host webhook hears when a pool reaches 80 % and 100 % and when a
  prepaid balance runs low or empty, by ids and kinds only.

## Acceptance criteria

"Negative" marks a criterion about what must be refused.

| Id | Criterion | Test |
|----|-----------|------|
| IM1 | A call's cost from its tokens and the price in force: uncached, cache reads, cache writes and output each at their price, rounded up to a micro-euro; nothing for no tokens | `test/instance-models.test.ts` |
| IM2 | Instance models are made with their first price, changed by compare-and-set, retired for good; a price applies from its `validFrom`, the newest row in force, the first row before it starts. Negative: a second row at the same start is refused | `test/instance-models.test.ts` |
| IM3 | `INSTANCE_MODEL_KEYS` read at the start. Negative: a malformed list, a bad name, a name twice or a named variable unset stops the start, naming the variable and never a value | `test/server/startup-config.test.ts` |
| IM4 | Installation admins manage instance models and prices; every signed-in user lists the live ones with their price. Negative: a team admin cannot manage them; the key name and project are never shown to a non-admin, and no answer holds a key value; a key name not configured, a route's missing project or location, Vertex AI without the installation's identity, a price below zero or one starting in the past is 400; a price at a start already taken, or any change to a retired model, is 409 | `test/server/instance-models-api.test.ts` |
| IM5 | A profile on an instance model holds its name and effort only. Negative: with an API key, region, project or cache window, or on a retired or unknown model, it is 400 | `test/server/instance-models-api.test.ts` |
| IM6 | A run on an instance model calls it with the installation's key; its steps carry the cache tokens, the model and the exact cost at the price in force, summed in the usage row and the model's own; a price changed later costs the next call more and the earlier ones the same | `test/runner.test.ts` |
| IM7 | Negative: a run on a retired instance model fails `model-retired`, one whose key is no longer configured `instance-model-unavailable`, each without a model call | `test/runner.test.ts` |
| IM8 | Every call's step records its cache-read and cache-write tokens, on a team's own account too, without a cost | `test/runner.test.ts` |
