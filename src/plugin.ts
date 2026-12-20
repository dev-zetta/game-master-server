import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import type { EdDsaTokenAuthority } from "./auth.ts";
import type { MasterStore } from "./store.ts";

export interface MasterPluginContext {
  readonly store: MasterStore;
  readonly tokens: EdDsaTokenAuthority;
  readonly serverAuthToken: string;
  readonly verifyServerToken: (gameId: string, token: string) => boolean;
  readonly serverTtlMs: number;
  readonly now: () => number;
}

/**
 * Pluggable per-game extension contract.
 * Simple games only need to supply `gameId`, `displayName`, and `metadataSchema`;
 * complex games (like SBGame) can also register custom authoritative routes under
 * `/v1/games/:gameId/ext/*` or backward-compatible legacy aliases.
 */
export interface MasterGamePlugin {
  readonly gameId: string;
  readonly displayName: string;
  readonly protocolVersions: readonly number[];
  readonly capabilities: readonly string[];
  readonly metadataSchema: z.ZodTypeAny;
  readonly registerRoutes?: (app: FastifyInstance, context: MasterPluginContext) => void;
}
