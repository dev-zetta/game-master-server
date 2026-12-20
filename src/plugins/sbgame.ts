import { z } from "zod";
import { constantTimeTokenMatch, extractBearerToken } from "../auth.ts";
import type { MasterGamePlugin } from "../plugin.ts";
import { CoreServerHeartbeatSchema } from "../schemas.ts";
import { deriveArenas } from "../store.ts";

export const SBGAME_TRACK_NAMES = [
  "California",
  "Canada",
  "Colorado",
  "Louisiana",
  "Mexico",
  "Nevada",
  "NewYork",
] as const;

export const SbGameMetadataSchema = z
  .object({
    raceMode: z.enum(["arcade-single-race", "championship"]),
    track: z.enum(SBGAME_TRACK_NAMES),
    direction: z.enum(["forward", "reverse"]),
    ambienceIndex: z.number().int().min(0).max(6).default(0),
    totalLaps: z.number().int().min(1).max(89),
    difficulty: z.enum(["easy", "medium", "hard"]).default("medium"),
    expectedHumanPlayers: z.number().int().min(0).max(6).default(0),
    damageEnabled: z.boolean().default(true),
    carCollisionsEnabled: z.boolean().default(true),
    animationCollisionsEnabled: z.boolean().default(true),
    mirrorLayout: z.boolean().default(false),
  })
  .strict()
  .refine((meta) => meta.track !== "NewYork" || meta.direction === "forward", {
    message: "New York has no reverse race resources in the PC 1.01 asset set",
    path: ["direction"],
  });

const LegacySbGameHeartbeatSchema = z
  .object({
    arenaId: z.string().trim().min(1).max(32),
    arenaName: z.string().trim().min(1).max(64),
    id: z.string().trim().min(1).max(80),
    name: z.string().trim().min(1).max(80),
    endpoint: z.string().url(),
    gameVersion: z.string().min(1).max(32),
    protocolVersion: z.number().int().positive(),
    players: z.number().int().min(0).max(6),
    capacity: z.literal(6),
    privateSession: z.boolean(),
    profileTicketsRequired: z.boolean().optional(),
    raceMode: z.enum(["arcade-single-race", "championship"]),
    racePhase: z.enum(["waiting", "countdown", "running", "finished"]),
    track: z.enum(SBGAME_TRACK_NAMES),
    direction: z.enum(["forward", "reverse"]),
    ambienceIndex: z.number().int().min(0).max(6),
    totalLaps: z.number().int().min(1).max(89),
    difficulty: z.enum(["easy", "medium", "hard"]),
    expectedHumanPlayers: z.number().int().min(0).max(6),
    npcPlayers: z.number().int().min(0).max(5),
    damageEnabled: z.boolean(),
    carCollisionsEnabled: z.boolean(),
    animationCollisionsEnabled: z.boolean(),
    mirrorLayout: z.boolean(),
  })
  .strict()
  .refine((server) => server.players + server.npcPlayers <= server.capacity, {
    message: "Game Service session occupancy cannot exceed its racer capacity",
    path: ["players"],
  })
  .refine((server) => server.track !== "NewYork" || server.direction === "forward", {
    message: "New York has no reverse race resources in the PC 1.01 asset set",
    path: ["direction"],
  });

/**
 * SBGame plugin for the Unified Multi-Game Master Server.
 * Validates Speed Busters race metadata and mounts backward-compatible `/v1/servers`
 * and `/v1/servers/heartbeat` aliases delegating to `gameId = "sbgame"`.
 */
export const sbGamePlugin: MasterGamePlugin = {
  gameId: "sbgame",
  displayName: "Speed Busters (SBGame)",
  protocolVersions: [103],
  capabilities: ["directory", "chat", "storage", "leaderboards", "tickets", "sbgame-legacy-v1"],
  metadataSchema: SbGameMetadataSchema,
  registerRoutes(app, context) {
    // Legacy SBGame server browser alias: GET /v1/servers -> gameId="sbgame"
    app.get(
      "/v1/servers",
      {
        schema: {
          tags: ["sbgame-legacy"],
          summary: "Legacy SBGame directory listing alias for /v1/games/sbgame/directory",
        },
      },
      async () => {
        const nowMs = context.now();
        const [servers, chatRooms] = await Promise.all([
          context.store.listActiveServers("sbgame", nowMs),
          context.store.listChatRooms("sbgame"),
        ]);
        const arenas = deriveArenas(servers, chatRooms);
        return {
          arenas,
          servers: servers.map((s) => ({
            arenaId: s.arenaId,
            arenaName: s.arenaName,
            id: s.id,
            name: s.name,
            endpoint: s.endpoint,
            gameVersion: s.gameVersion,
            protocolVersion: s.protocolVersion,
            players: s.players,
            capacity: s.capacity,
            privateSession: s.privateSession,
            profileTicketsRequired: s.ticketsRequired,
            racePhase: s.state,
            npcPlayers: s.bots,
            ...s.metadata,
            updatedAt: s.updatedAt,
          })),
          chatRooms: chatRooms.map((r) => ({
            id: r.id,
            arenaId: r.arenaId,
            arenaName: r.arenaName,
            name: r.name,
            ownerName: r.ownerName,
            participants: r.participants,
            capacity: r.capacity,
            updatedAt: r.updatedAt,
          })),
        };
      },
    );

    // Legacy SBGame heartbeat alias: POST /v1/servers/heartbeat -> gameId="sbgame"
    app.post(
      "/v1/servers/heartbeat",
      {
        schema: {
          tags: ["sbgame-legacy"],
          summary: "Legacy SBGame server heartbeat alias for /v1/games/sbgame/servers/heartbeat",
        },
      },
      async (request, reply) => {
        const bearerToken = extractBearerToken(request.headers.authorization);
        const operatorHeader = request.headers["x-sbgame-operator-key"];
        const legacyKey = typeof operatorHeader === "string" ? operatorHeader.trim() : null;
        const token = bearerToken ?? legacyKey;
        if (!token || !constantTimeTokenMatch(token, context.serverAuthToken)) {
          return reply.code(401).send({
            code: "unauthorized",
            message: "Valid server bearer token or operator key required",
          });
        }
        const parsed = LegacySbGameHeartbeatSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({
            code: "invalid_heartbeat",
            message: parsed.error.issues[0]?.message ?? "Invalid SBGame heartbeat payload",
          });
        }
        const legacy = parsed.data;
        const normalized = CoreServerHeartbeatSchema.parse({
          id: legacy.id,
          arenaId: legacy.arenaId,
          arenaName: legacy.arenaName,
          name: legacy.name,
          region: "global",
          endpoint: legacy.endpoint,
          transport: "websocket",
          gameVersion: legacy.gameVersion,
          protocolVersion: legacy.protocolVersion,
          players: legacy.players,
          bots: legacy.npcPlayers,
          capacity: legacy.capacity,
          state: legacy.racePhase,
          privateSession: legacy.privateSession,
          ticketsRequired: legacy.profileTicketsRequired ?? false,
          tags: [legacy.raceMode, legacy.track.toLowerCase()],
          metadata: {
            raceMode: legacy.raceMode,
            track: legacy.track,
            direction: legacy.direction,
            ambienceIndex: legacy.ambienceIndex,
            totalLaps: legacy.totalLaps,
            difficulty: legacy.difficulty,
            expectedHumanPlayers: legacy.expectedHumanPlayers,
            damageEnabled: legacy.damageEnabled,
            carCollisionsEnabled: legacy.carCollisionsEnabled,
            animationCollisionsEnabled: legacy.animationCollisionsEnabled,
            mirrorLayout: legacy.mirrorLayout,
          },
        });
        const saved = await context.store.upsertServer(
          "sbgame",
          normalized,
          context.now(),
          context.serverTtlMs,
        );
        return { ok: true, server: saved };
      },
    );
  },
};
