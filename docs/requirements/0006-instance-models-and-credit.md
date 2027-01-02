# Requirement 0006: Instance models and credit

- Status: **built**: instance models, prices and the cost of every call
  (phase 1); credit and its enforcement (phase 2).
- Architecture: [ADR 0007](../adr/0007-instance-models-and-credit.md);
  [ADR 0006](../adr/0006-the-host.md) §5 for the host's view of credit.
- Amends [requirement 0001](0001-runs.md) (*Limits*: a call on an instance
  model is priced and paid from the team's credit) and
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

## Recommended models

- **The installation recommends** up to three of its live instance models
  (`recommended` on `PATCH /instance-models/:id`, an installation admin's;
  a fourth is 409 `Three are recommended already`). Every signed-in user
  sees the mark in the list. Retiring a model takes its mark.
- **An organization recommends** up to three of its own profiles
  (`recommended` on a profile's `POST` and `PATCH`, the organization's
  admins'; a fourth is 409 the same way). Every member of its teams sees
  the mark. Which marks a picker shows first is the client's: the
  installation's while the team has credit and any model is recommended,
  else the organization's.
- **Choosing a recommended model.** `POST
  /teams/:teamId/profiles/recommended` with `{ instanceModelId }` answers
  the team's organization's profile on that model: the one it has (200), else a new one
  with the model's name (201). Every member may call it, since the
  installation recommended the model and the profile holds nothing but its
  name. A model that is not recommended, retired or unknown is 404
  `Instance model not found`; a team without credit is 409 `No model
  credit`. Any other profile stays the organization's admins' to make.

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

## Credit

Money is in micro-euros throughout; a month is the calendar month in UTC.

- **The team's month.** A team's monthly budget (null: no instance
  models) is set by the host (`PUT /teams/:teamId/credit` with
  `monthlyMicros` and, optionally, `lowMicros`, the prepaid balance below
  which it hears `prepaid.low`, and `grantMaxMicros`, the most one of its
  grants may add, each left as it is when absent and lifted by `null`).
  The host reads its team's credit too (`GET /teams/:teamId/credit`), the
  balance its recharges watch; on the same database it reads the view
  `host_credit` instead (*The host's view* below). An installation admin may set an
  `overrideMicros` (null: none) through the same route with their own
  sign-in; the override, when set, is the month's budget. A team has
  credit while its budget is set or a grant was ever made.
- **Prepaid grants** add to a balance that pays once the month's budget is
  spent. The host adds positive grants (`POST …/credit/grants`, `amountMicros`
  and a `reference` of 1 to 200 characters): a reference already used by
  the team is answered `200` with the first grant, never counted twice;
  a new one above the team's `grantMaxMicros` is 400 `Grant above the
  team's maximum`, so the host's own range is checked on this side too (a
  reference already granted is answered first, whatever the maximum is
  now). An
  installation admin also adds grants, negative ones too (a correction),
  each with a note. The team's admins, installation admins and the host
  (`GET …/credit/grants`) list them in the order they were made.
- **Caps** per agent and per user inside the team's pool are set by the
  team's admins (`PUT` and `DELETE /teams/:teamId/credit/caps/agent/:agentId`
  or `…/user/:userId`): the agent must be live in the team, the user a
  member. A run's user cap is its agent's owner's for a personal agent,
  else the person who started the session.
- **Reading.** Every member of the team, and an installation admin, reads
  `GET /teams/:teamId/credit`: the budget, override, the month's spending
  (of it, the prepaid part) and reserve, the prepaid balance, the caps with
  their month's spending, and when the month resets.
- **A reserve before every call.** Before each call on an instance model,
  the summary's included, the runner reserves the call's worst case: the
  request's estimated input (its characters ÷ 3) at the larger of the
  input and cache-write prices plus its output limit at the output price,
  at the price in force. The reserve is taken in one transaction against
  the team's pool (the month's budget left plus the prepaid balance) and
  the agent's and user's caps, and kept by its own id. After the call its
  exact cost is charged, to the month's budget first and then the prepaid
  balance, together with the usage row, and that reserve released; a
  failed call releases it. A charge whose reserve is already gone is still
  charged. Reserves left by a process that stopped are released when the
  run is claimed again, and a run that ended holds none: a pool's reserve
  counts only runs that have not ended. A call of no run (the
  question about a shared note and those of the memory, [requirement 0005](0005-coordinators-and-memory.md)) keeps
  its reserve until charged or released, an hour at most.
- **Waiting on credit.** A run that cannot reserve makes no call: it goes
  back to `queued` from its checkpoint, waiting on `credit` (the pool
  short and the amount needed), and the scheduler leaves it out, holding
  none of its agent's active sessions, until that pool has room again: a raised budget, override or cap, a grant, or a new
  month. A summary that cannot be reserved is not written.
- **The host webhook** hears, by ids and kinds only: `run.waiting` with
  kind `credit` once per wait; `credit.threshold` when what the team's
  pool or a cap has spent reaches 80 % and 100 % of its month's amount,
  each once a month (a refused reserve is no spending); `prepaid.low` when
  the balance falls below the team's threshold, once until a grant; and
  `prepaid.empty` when a call is refused with grants made and the balance
  at zero or below, once until a grant.
- **Profiles.** A team without credit makes no profile on a recommended
  instance model (409 `No model credit`); an organization's admins make
  one whatever its teams' credit, each run paid from its own team's.
- **The host's view.** A host on the same database reads each team's
  credit and holds in the view `agent_server.host_credit`
  ([ADR 0006](../adr/0006-the-host.md) §5), granted to its role by the
  installation: a row per team with a credit row or a hold, `team_id`,
  `monthly_micros` (the budget the host set, null for none; never an
  installation admin's override), `low_micros`, `grant_max_micros`,
  `prepaid_micros` (the prepaid balance, 0 without a credit row),
  `host_held` and `manual_held` ([requirement 0004](0004-agents-sessions-connections.md),
  *A team's hold*). A team with neither has no row, which reads as no
  budget, nothing prepaid and not held. The host compares the row with
  what it would push and calls `PUT …/credit` or `PUT …/hold` only for a
  change, and reads the prepaid balance there; the server reads nothing
  of the host's. Like the other host views it reads as its owner, across
  teams, and holds no content.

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
| RM1 | Installation admins recommend up to three live instance models, the mark shown to every user; a retired model loses it. Negative: a fourth is 409, a value that is no boolean 400, a team admin recommends none | `test/server/instance-models-api.test.ts` |
| RM2 | An organization's admins recommend up to three of its profiles, the mark shown to every member of its teams. Negative: a fourth is 409, a member recommends none, another organization's marks do not count | `test/server/instance-models-api.test.ts` |
| RM3 | A member choosing a recommended instance model gets the organization's profile on it, the one it has or a new one with the model's name. Negative: a model not recommended, retired or unknown is 404 and makes nothing; a team without credit 409; another team's member 404 | `test/server/instance-models-api.test.ts` |
| CR1 | Each call's worst case is reserved before it, then its exact cost charged and the reserve released; the month's budget is spent before the prepaid balance | `test/runner.test.ts` |
| CR2 | Negative: a call that cannot be reserved is never made; the run waits in the queue on credit from its checkpoint, the host told once of the wait and of the pool at the threshold it spent to, never of 100 % for a refusal; a threshold reached by spending is told (CR1) | `test/runner.test.ts` |
| CR3 | A raised budget, a grant or a new month makes a waiting run claimable at the next tick, going on from its checkpoint. Negative: a team without credit makes no call on an instance model | `test/runner.test.ts` |
| CR4 | Negative: a cap below the pool holds only its agent's or user's runs; another agent of the team goes on, and runs waiting on credit hold none of their agent's active sessions | `test/runner.test.ts` |
| CR5 | Negative: two calls racing for the last credit: exactly one is reserved | `test/stores.test.ts` |
| CR6 | Reserves left by calls cut off are released when the run is claimed again | `test/runner.test.ts` |
| CR7 | A grant sent twice counts once; a correction is a negative grant; the prepaid balance pays past the month's budget, and the host hears when it falls below its threshold and, once until a grant, when it is empty | `test/stores.test.ts`, `test/runner.test.ts` |
| CR8 | The host sets the month's budget and threshold and adds grants; an installation admin overrides and corrects; the team's admins set caps; every member reads it. Negative: the host sets no override and no negative grant; a team admin sets no budget and adds no grant; a member sets no cap; a cap on an agent or user outside the team is refused; no one reads another team's credit; a team without credit cannot put a profile on an instance model (409) | `test/server/credit-api.test.ts` |
| CR9 | Negative: another team's credit, grants, caps and months are never read or changed (row-level security) | `test/stores.test.ts` |
| CR10 | Reserves are kept per call: one released or charged leaves the run's others; a charge whose reserve is gone still charges, once; an ended run's reserve no longer counts; a call of no run keeps its reserve whatever runs end | `test/stores.test.ts` |
| CR11 | The host reads its team's credit and its grants, and sets the largest grant it may add. Negative: a new host grant above it is 400 (an installation admin's is not held to it), while a reference already granted answers its grant with 200 whatever the maximum is now; another credential reads nothing, an unknown team is 404, a maximum below zero is 400 | `test/server/credit-api.test.ts` |
| CR12 | `host_credit` has a row per team with a credit row or a hold: the host's monthly budget (an override never in its place), threshold, largest grant, prepaid balance (0 without a credit row) and each hold; read across teams by a role granted only it. Negative: a team with neither has no row; the view's grant reads no table of the schema and no other view | `test/migrations.test.ts` |
