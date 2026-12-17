/**
 * Command Code model discovery, read from the Provider API.
 *
 * The Provider API publishes the real roster, each row stating
 * `context_length` and `supported_endpoints` — so this reads what the provider
 * actually serves rather than a hand-copied snapshot, which would carry no
 * limits and one wire for every id.
 * The public client view supplements those same rows with plan and capability
 * metadata; it is not a second roster and is never used to grant access.
 *
 * Two facts a hand-copied id list cannot express, and both change what is
 * routable:
 *
 *   * Every `claude-*` id is served on `/messages` only. A catalog that filed
 *     them as chat posted to an endpoint that does not answer them, so all nine
 *     were unusable.
 *
 *   * Many ids also serve `/responses`. The wire is chosen per model from
 *     `supported_endpoints`, which is the provider's own advertisement, rather
 *     than guessed from the id.
 *
 * `:free` is deliberately NOT read as a free tier here. Verified against the
 * live API: `minimax/minimax-m3.1-flash-preview:free`, `stealth/cat-jam:free`,
 * `stealth/glyph-cluster:free` and `reflection/beam:free` all answer 400
 * "insufficient credits" on an account whose `freeCredits` is 0. The suffix is
 * part of the upstream id, not a pricing statement — the opposite of
 * OpenRouter, Kilo and Cline, where `:free` is the tier. Marking it here would
 * publish paid models as free, which is the defect fixed on Cline.
 */
import type { ModelDefinition } from "../../provider-model-definition";
import { isRecord } from "../../../protocol/codecs";
import { boundedUpstreamNumber, sanitizeUpstreamLabel } from "../../provider-sanitize";
import { completeModelListing } from "../../discovery/openai-model-discovery";
import type { ProviderModelDiscovery } from "../../discovery/discovery-types";
import { COMMANDCODE_GENERATE_PATH, COMMANDCODE_PROVIDER_ID, defineCommandCodeModel } from "./commandcode";

/** The Provider API's OpenAI-shaped model listing. */
export const COMMANDCODE_MODELS_PATH = "/models" as const;

/** The route that selects the OpenAI Responses wire when a model lists it. */
const RESPONSES_ENDPOINT = "/responses" as const;

const MAX_CONTEXT = 1_000_000_000;

const MINIMUM_PLANS: Readonly<Record<string, string>> = {
  "individual-go": "Go",
  "individual-goat": "GOAT",
  "individual-pro": "Pro",
  "individual-max": "Max",
  "individual-provider": "Provider API",
};

const REASONING_EFFORTS: Readonly<Record<string, true>> = {
  off: true, low: true, medium: true, high: true, xhigh: true, max: true,
};

async function readClientMetadata(
  fetcher: typeof fetch,
  url: string,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Record<string, unknown>>> {
  const byId = new Map<string, Record<string, unknown>>();
  try {
    const response = await fetcher(`${url}?view=client`, { signal });
    if (!response.ok) return byId;
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body["data"])) return byId;
    for (const row of body["data"]) {
      if (!isRecord(row)) continue;
      const id = sanitizeUpstreamLabel(row["id"]);
      if (id !== undefined) byId.set(id, row);
    }
  } catch {
    // Supplementary metadata must not take the routable roster down.
  }
  return byId;
}

/**
 * The wire a model is served on.
 *
 * `claude-*` answers `/messages` only. Everything else answers
 * `/chat/completions`, and adds `/responses` when the listing advertises it.
 * Without endpoint metadata a model keeps chat, which every non-Claude model
 * serves, so a listing that omits the field never breaks.
 */
export function commandCodeWireFor(
  modelId: string,
  supportedEndpoints?: readonly string[],
): { readonly wireFamily: "messages" | "responses" | "chat"; readonly endpointPath: string } {
  if (modelId.startsWith("claude-")) {
    // The wire family still decides how the body is shaped; only the endpoint
    // is the CLI's, for every row. See `COMMANDCODE_GENERATE_PATH`.
    return { wireFamily: "messages", endpointPath: COMMANDCODE_GENERATE_PATH };
  }
  if (supportedEndpoints?.includes(RESPONSES_ENDPOINT)) {
    return { wireFamily: "responses", endpointPath: COMMANDCODE_GENERATE_PATH };
  }
  return { wireFamily: "chat", endpointPath: COMMANDCODE_GENERATE_PATH };
}

/** Reads `supported_endpoints` tolerantly — unknown rows keep the chat wire. */
function endpointList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export const discoverCommandCodeModels: ProviderModelDiscovery = async (
  input,
): Promise<readonly ModelDefinition[] | null> => {
  const fetcher = input.fetcher ?? fetch;
  const signal = AbortSignal.timeout(10_000);
  try {
    const url = `${input.baseUrl.replace(/\/+$/, "")}${COMMANDCODE_MODELS_PATH}`;
    const [response, clientMetadata] = await Promise.all([
      fetcher(url, {
        headers: { accept: "application/json", authorization: `Bearer ${input.credential}` },
        signal,
      }),
      readClientMetadata(fetcher, url, signal),
    ]);
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!isRecord(body) || (input.requireComplete && !completeModelListing(body))) return null;
    const rows = Array.isArray(body["data"]) ? body["data"] : [];
    const byId = new Map<string, ModelDefinition>();
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const id = sanitizeUpstreamLabel(row["id"]);
      if (id === undefined) continue;
      const contextLimit = boundedUpstreamNumber(row["context_length"], { min: 1, max: MAX_CONTEXT });
      const { wireFamily, endpointPath } = commandCodeWireFor(
        id,
        endpointList(row["supported_endpoints"]),
      );
      const metadata = clientMetadata.get(id);
      const modalities = metadata?.["inputModalities"];
      const rawEfforts = metadata?.["reasoningEfforts"];
      const reasoningEfforts = Array.isArray(rawEfforts)
        ? [...new Set(rawEfforts.filter((value): value is string => typeof value === "string" && Object.hasOwn(REASONING_EFFORTS, value)))]
        : [];
      const rawPlan = metadata?.["minimumPlan"];
      const minimumPlan = typeof rawPlan === "string" && Object.hasOwn(MINIMUM_PLANS, rawPlan)
        ? MINIMUM_PLANS[rawPlan]
        : undefined;
      const outputLimit = boundedUpstreamNumber(metadata?.["maxOutputTokens"], { min: 1, max: MAX_CONTEXT });
      const definition = defineCommandCodeModel({
        id,
        providerId: COMMANDCODE_PROVIDER_ID,
        wireFamily,
        endpoint: endpointPath,
        // `null` when the row states no limit, which is not a guess: the
        // routing ladder keeps its own fallback.
        ctx: contextLimit ?? null,
        reasoning: true,
        toolCall: true,
        vision: Array.isArray(modalities) && modalities.includes("image"),
        ...(outputLimit !== undefined && Number.isInteger(outputLimit) ? { out: outputLimit } : {}),
        ...(reasoningEfforts.length === 0 ? {} : { reasoningEfforts }),
        ...(minimumPlan === undefined ? {} : { minimumPlan }),
      });
      byId.set(id, metadata === undefined ? { ...definition, partialMetadata: true } : definition);
    }
    if (byId.size === 0) return null;
    return [...byId.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
  } catch {
    return null;
  }
};
