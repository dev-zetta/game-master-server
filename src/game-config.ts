import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { MasterGamePlugin } from "./plugin.ts";
import { SlugSchema } from "./schemas.ts";

export const ConfiguredGameSchema = z.object({
  gameId: SlugSchema,
  displayName: z.string().trim().min(1).max(80),
  protocolVersions: z.array(z.number().int().positive()).min(1).default([1]),
  capabilities: z
    .array(z.string().trim().min(1).max(40))
    .default(["directory", "chat", "storage", "leaderboards", "tickets"]),
});

export const ConfiguredGamesListSchema = z.array(ConfiguredGameSchema);

export const ServerAuthTokensSchema = z.record(SlugSchema, z.string().trim().min(16).max(512));

export type ConfiguredGameDefinition = z.infer<typeof ConfiguredGameSchema>;

/**
 * Converts a declarative JSON game definition into a `MasterGamePlugin`
 * so new games can be hosted on the master server without writing plugin code.
 */
export function createConfiguredGamePlugin(definition: ConfiguredGameDefinition): MasterGamePlugin {
  return {
    gameId: definition.gameId,
    displayName: definition.displayName,
    protocolVersions: definition.protocolVersions,
    capabilities: definition.capabilities,
    metadataSchema: z.record(z.unknown()),
  };
}

export async function loadConfiguredGamePlugins(options: {
  readonly gamesJson?: string;
  readonly gamesConfigPath?: string;
}): Promise<MasterGamePlugin[]> {
  const plugins: MasterGamePlugin[] = [];
  const seen = new Set<string>();
  const addDefinitions = (defs: readonly ConfiguredGameDefinition[]) => {
    for (const def of defs) {
      if (seen.has(def.gameId)) {
        throw new Error(`Duplicate gameId "${def.gameId}" in configured games`);
      }
      seen.add(def.gameId);
      plugins.push(createConfiguredGamePlugin(def));
    }
  };
  if (options.gamesConfigPath) {
    const raw = await readFile(options.gamesConfigPath, "utf8");
    addDefinitions(ConfiguredGamesListSchema.parse(JSON.parse(raw)));
  }
  if (options.gamesJson) {
    addDefinitions(ConfiguredGamesListSchema.parse(JSON.parse(options.gamesJson)));
  }
  return plugins;
}

export function parseServerAuthTokensJson(
  raw: string | undefined,
): Record<string, string> | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  return ServerAuthTokensSchema.parse(JSON.parse(raw));
}
