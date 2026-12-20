import { z } from "zod";
import type { MasterGamePlugin } from "../plugin.ts";

export const OPENNOX_GAME_MODES = [
  "quest",
  "arena",
  "elimination",
  "ctf",
  "flagball",
  "kotr",
  "chat",
  "gauntlet",
] as const;

/** Original Noxworld map (controls 10020/10021) bounds in local image pixels. */
export const OPENNOX_MAP_WIDTH = 384;
export const OPENNOX_MAP_HEIGHT = 424;

export const OpenNoxLocationSchema = z
  .object({
    x: z
      .number()
      .int()
      .min(0)
      .max(OPENNOX_MAP_WIDTH - 1),
    y: z
      .number()
      .int()
      .min(0)
      .max(OPENNOX_MAP_HEIGHT - 1),
  })
  .strict();

export const OpenNoxMetadataSchema = z
  .object({
    mapName: z.string().trim().min(1).max(64).default("unknown"),
    gameMode: z.enum(OPENNOX_GAME_MODES).default("arena"),
    location: OpenNoxLocationSchema.optional(),
    passwordRequired: z.boolean().default(false),
    minPing: z.number().int().min(0).max(9999).optional(),
    maxPing: z.number().int().min(0).max(9999).optional(),
  })
  .strict();

export type OpenNoxLocation = z.infer<typeof OpenNoxLocationSchema>;
export type OpenNoxMetadata = z.infer<typeof OpenNoxMetadataSchema>;

/**
 * OpenNox plugin for the Unified Multi-Game Master Server.
 * Validates OpenNox UDP server metadata (map name, game mode, optional Noxworld
 * 384x424 map coordinates, password flag, and ping bounds).
 */
export const openNoxPlugin: MasterGamePlugin = {
  gameId: "opennox",
  displayName: "OpenNox",
  protocolVersions: [1],
  capabilities: ["directory", "chat", "storage", "leaderboards", "tickets"],
  metadataSchema: OpenNoxMetadataSchema,
};
