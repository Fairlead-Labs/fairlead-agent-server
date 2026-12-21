import type { SealedValue } from "./keys.js";
import type { RunLimits } from "./agents.js";
import type { Effort, ModelTarget } from "./model/index.js";

/**
 * Model profiles (requirement 0001, *Model profiles*; requirement 0004):
 * the records and the model target they name. A profile is its
 * organization's, used by the agents of every team in it; it names where
 * the model runs; an API key is sealed under the organization's key and
 * never shown again, a cloud route names no credential at all (the running
 * team's own identity reaches it, `TeamIdentity`).
 */

/**
 * `instance`: one of the installation's own models (requirement 0006), paid from the team's credit.
 * `anthropic-compatible`: another provider speaking Anthropic's Messages format at its own https address (`endpoint`), with its API key.
 */
export const PROFILE_PROVIDERS = ["claude-api", "vertex", "bedrock", "openai", "azure-openai", "anthropic-compatible", "instance"] as const;
export type ProfileProvider = (typeof PROFILE_PROVIDERS)[number];

/** What a profile holds besides its key. Fields a provider does not use are null. */
export interface ProfileSettings {
  name: string;
  provider: ProfileProvider;
  model: string;
  effort: Effort | null;
  /** Anthropic's paid cache window (`5m` the default); null on OpenAI's routes. */
  cacheWindow: "5m" | "1h" | null;
  /** Vertex AI's location (`eu`, `us`, `global` or a region), Bedrock's region, or OpenAI's data residency (`eu`, null for the default). */
  region: string | null;
  /** Vertex AI: the team's own Google Cloud project. */
  project: string | null;
  /** Bedrock: the team's role that trusts its cloud identity. */
  roleArn: string | null;
  /** Azure OpenAI: the team's resource; `anthropic-compatible`: the provider's API address, before `/v1/messages`. */
  endpoint: string | null;
  /** Azure OpenAI by federation: the team's Entra tenant and app; null with an API key. */
  tenantId: string | null;
  clientId: string | null;
  /** Provider `instance`: the instance model; null otherwise. */
  instanceModelId: string | null;
  /** One of at most three profiles the organization's admins recommend to its teams' members. */
  recommended: boolean;
  /** The limits of a run on this model (requirement 0001, *Limits*), unless the agent names its own. */
  limits: RunLimits;
}

export interface Profile extends ProfileSettings {
  id: string;
  organizationId: string;
  /** Sealed under the organization's key (`model-key`, the key store's entry under the organization's id); null on a federated route. */
  apiKey: SealedValue | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** The runner's target for a profile, its API key opened; an instance model's is the runner's to build (`instanceTargetOf`). */
export function modelTargetOf(profile: ProfileSettings, apiKey: string | undefined): ModelTarget | undefined {
  switch (profile.provider) {
    case "claude-api":
      return apiKey === undefined ? undefined : { provider: "claude-api", model: profile.model, apiKey };
    case "openai":
      return apiKey === undefined ? undefined : { provider: "openai", model: profile.model, apiKey, ...(profile.region === "eu" ? { baseUrl: "https://eu.api.openai.com" } : {}) };
    case "anthropic-compatible":
      return apiKey === undefined || !profile.endpoint ? undefined : { provider: "claude-api", model: profile.model, apiKey, baseUrl: profile.endpoint };
    case "vertex":
      return profile.project && profile.region ? { provider: "vertex", model: profile.model, project: profile.project, region: profile.region } : undefined;
    case "bedrock":
      return profile.region && profile.roleArn ? { provider: "bedrock", model: profile.model, region: profile.region, roleArn: profile.roleArn } : undefined;
    case "instance":
      return undefined;
    case "azure-openai": {
      if (!profile.endpoint) return undefined;
      if (profile.tenantId && profile.clientId) return { provider: "azure-openai", model: profile.model, endpoint: profile.endpoint, auth: { tenantId: profile.tenantId, clientId: profile.clientId } };
      return apiKey === undefined ? undefined : { provider: "azure-openai", model: profile.model, endpoint: profile.endpoint, auth: { apiKey } };
    }
  }
}
