import { z } from "zod";
import type { MasterGamePlugin } from "../plugin.ts";

export const OPENARCANUM_COMBAT_MODES = ["realtime", "turn-based", "fast-turn-based"] as const;

export const OpenArcanumMetadataSchema = z
  .object({
    mapId: z.string().trim().min(1).max(80),
    moduleName: z.string().trim().min(1).max(80).default("Arcanum"),
    manifestHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    allowObservers: z.boolean().default(true),
    pvpEnabled: z.boolean().default(false),
    friendlyFire: z.boolean().default(false),
    combatMode: z.enum(OPENARCANUM_COMBAT_MODES).default("realtime"),
  })
  .strict();

export type OpenArcanumMetadata = z.infer<typeof OpenArcanumMetadataSchema>;

/**
 * OpenArcanum plugin for the Unified Multi-Game Master Server.
 * Validates Arcanum co-op / dedicated server metadata (map, module, manifest hash,
 * observers, PvP/friendly-fire policy, and combat mode).
 */
export const openArcanumPlugin: MasterGamePlugin = {
  gameId: "openarcanum",
  displayName: "OpenArcanum",
  protocolVersions: [52],
  capabilities: ["directory", "chat", "storage", "leaderboards", "tickets"],
  metadataSchema: OpenArcanumMetadataSchema,
};
