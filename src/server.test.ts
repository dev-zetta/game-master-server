import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { MasterGamePlugin } from "./plugin.ts";
import { sbGamePlugin } from "./plugins/sbgame.ts";
import { createMasterServer } from "./server.ts";

const arenaFpsPlugin: MasterGamePlugin = {
  gameId: "arena-fps",
  displayName: "Arena FPS",
  protocolVersions: [1, 2],
  capabilities: ["directory", "chat", "storage", "leaderboards", "tickets"],
  metadataSchema: z
    .object({
      map: z.string().min(1).max(40),
      mode: z.enum(["dm", "ctf", "tdm"]),
      tickRate: z.number().int().min(20).max(128),
    })
    .strict(),
};

describe("Unified Multi-Game Master Server", () => {
  it("isolates multiple games under one shared account, exports OpenAPI 3.1, and verifies EdDSA tickets via JWKS", async () => {
    let clock = 1_700_000_000_000;
    const server = await createMasterServer({
      plugins: [sbGamePlugin, arenaFpsPlugin],
      serverAuthToken: "test-server-secret",
      serverTtlMs: 30_000,
      now: () => clock,
    });

    try {
      // 1. OpenAPI 3.1 spec + registered games list
      const openapiRes = await server.app.inject({ method: "GET", url: "/openapi.json" });
      expect(openapiRes.statusCode).toBe(200);
      const spec = openapiRes.json() as { openapi: string; paths: Record<string, unknown> };
      expect(spec.openapi).toBe("3.1.0");
      expect(spec.paths["/v1/games/{gameId}/directory"]).toBeDefined();
      expect(spec.paths["/v1/games/{gameId}/servers/heartbeat"]).toBeDefined();

      const gamesRes = await server.app.inject({ method: "GET", url: "/v1/games" });
      expect(gamesRes.statusCode).toBe(200);
      expect(gamesRes.json().games.map((g: { gameId: string }) => g.gameId)).toEqual([
        "arena-fps",
        "sbgame",
      ]);

      // 2. Register one shared cross-game account
      const regRes = await server.app.inject({
        method: "POST",
        url: "/v1/auth/register",
        payload: {
          username: "racer_one",
          password: "strong-password-123",
          displayName: "Racer One",
        },
      });
      expect(regRes.statusCode).toBe(201);
      const { accessToken, account } = regRes.json();
      const playerHeaders = { authorization: `Bearer ${accessToken}` };
      const serverHeaders = { authorization: "Bearer test-server-secret" };

      // 3. Publish heartbeats for TWO different games and reject invalid SBGame metadata
      const badSbHeartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/games/sbgame/servers/heartbeat",
        headers: serverHeaders,
        payload: {
          id: "sb-bad",
          arenaId: "ny-arena",
          arenaName: "New York",
          name: "Invalid NY Reverse",
          endpoint: "wss://race.example.com:8787",
          gameVersion: "0.1.0",
          protocolVersion: 103,
          players: 1,
          bots: 2,
          capacity: 6,
          metadata: {
            raceMode: "championship",
            track: "NewYork",
            direction: "reverse",
            totalLaps: 3,
          },
        },
      });
      expect(badSbHeartbeat.statusCode).toBe(400);
      expect(badSbHeartbeat.json().code).toBe("invalid_game_metadata");

      const sbHeartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/games/sbgame/servers/heartbeat",
        headers: serverHeaders,
        payload: {
          id: "sb-eu-1",
          arenaId: "west-coast",
          arenaName: "West Coast",
          name: "California Nights #1",
          region: "eu-west",
          endpoint: "wss://race1.example.com:8787",
          gameVersion: "0.1.0-beta.1",
          protocolVersion: 103,
          players: 2,
          bots: 4,
          capacity: 6,
          state: "waiting",
          ticketsRequired: true,
          tags: ["championship", "california"],
          metadata: {
            raceMode: "championship",
            track: "California",
            direction: "forward",
            totalLaps: 3,
          },
        },
      });
      expect(sbHeartbeat.statusCode).toBe(200);

      const fpsHeartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/games/arena-fps/servers/heartbeat",
        headers: serverHeaders,
        payload: {
          id: "fps-us-1",
          arenaId: "ranked",
          arenaName: "Ranked CTF",
          name: "US East CTF",
          region: "us-east",
          endpoint: "udp://fps1.example.com:27960",
          transport: "udp",
          gameVersion: "1.2.0",
          protocolVersion: 2,
          players: 8,
          bots: 0,
          capacity: 12,
          state: "running",
          tags: ["ctf"],
          metadata: {
            map: "q3ctf1",
            mode: "ctf",
            tickRate: 60,
          },
        },
      });
      expect(fpsHeartbeat.statusCode).toBe(200);

      // Verify strict game isolation
      const sbDir = await server.app.inject({ method: "GET", url: "/v1/games/sbgame/directory" });
      expect(sbDir.json().servers.map((s: { id: string }) => s.id)).toEqual(["sb-eu-1"]);

      const fpsDir = await server.app.inject({
        method: "GET",
        url: "/v1/games/arena-fps/directory?hasSlots=true&tag=ctf",
      });
      expect(fpsDir.json().servers.map((s: { id: string }) => s.id)).toEqual(["fps-us-1"]);

      // 4. Verify SBGame backward-compatible legacy GET /v1/servers & POST /v1/servers/heartbeat aliases
      const legacyHeartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/servers/heartbeat",
        headers: { "x-sbgame-operator-key": "test-server-secret" },
        payload: {
          id: "sb-legacy-1",
          arenaId: "west-coast",
          arenaName: "West Coast",
          name: "Legacy Operator Server",
          endpoint: "wss://legacy.example.com:8787",
          gameVersion: "0.1.0",
          protocolVersion: 103,
          players: 1,
          npcPlayers: 3,
          capacity: 6,
          privateSession: false,
          raceMode: "championship",
          racePhase: "waiting",
          track: "Nevada",
          direction: "forward",
          ambienceIndex: 0,
          totalLaps: 3,
          difficulty: "medium",
          expectedHumanPlayers: 0,
          damageEnabled: true,
          carCollisionsEnabled: true,
          animationCollisionsEnabled: true,
          mirrorLayout: false,
        },
      });
      expect(legacyHeartbeat.statusCode).toBe(200);

      const legacyServers = await server.app.inject({ method: "GET", url: "/v1/servers" });
      expect(legacyServers.statusCode).toBe(200);
      const legacyById = new Map<string, Record<string, unknown>>(
        legacyServers.json().servers.map((s: Record<string, unknown>) => [String(s.id), s]),
      );
      expect(legacyById.get("sb-eu-1")).toMatchObject({
        id: "sb-eu-1",
        track: "California",
        direction: "forward",
        npcPlayers: 4,
        racePhase: "waiting",
      });
      expect(legacyById.get("sb-legacy-1")).toMatchObject({
        id: "sb-legacy-1",
        track: "Nevada",
        direction: "forward",
        npcPlayers: 3,
        racePhase: "waiting",
      });

      // 5. Mint a join ticket and verify its Ed25519 signature offline using /.well-known/jwks.json
      const ticketRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/sbgame/tickets",
        headers: playerHeaders,
        payload: { serverId: "sb-eu-1", claims: { garageSlot: 0 } },
      });
      expect(ticketRes.statusCode).toBe(200);
      const { ticket } = ticketRes.json() as { ticket: string };

      const jwksRes = await server.app.inject({ method: "GET", url: "/.well-known/jwks.json" });
      const jwk = jwksRes.json().keys[0];
      const publicKey = createPublicKey({ key: jwk, format: "jwk" });
      const [h, p, sig] = ticket.split(".");
      const validSig = verify(
        null,
        Buffer.from(`${h}.${p}`, "utf8"),
        publicKey,
        Buffer.from(sig ?? "", "base64url"),
      );
      expect(validSig).toBe(true);

      // 6. Arena chat room + message + server invitation
      const roomRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/sbgame/chat/rooms",
        headers: playerHeaders,
        payload: { arenaId: "west-coast", arenaName: "West Coast", name: "Paddock", capacity: 8 },
      });
      expect(roomRes.statusCode).toBe(201);
      const roomId = roomRes.json().room.id as string;

      const msgRes = await server.app.inject({
        method: "POST",
        url: `/v1/games/sbgame/chat/rooms/${roomId}/messages`,
        headers: playerHeaders,
        payload: { message: "Meet on California!" },
      });
      expect(msgRes.statusCode).toBe(200);
      expect(msgRes.json().messages).toHaveLength(1);

      const invRes = await server.app.inject({
        method: "PUT",
        url: `/v1/games/sbgame/chat/rooms/${roomId}/invitation`,
        headers: playerHeaders,
        payload: { serverId: "sb-eu-1" },
      });
      expect(invRes.statusCode).toBe(200);
      expect(invRes.json().invitation.serverId).toBe("sb-eu-1");

      // 7. Per-game KV storage with optimistic concurrency + leaderboards
      const put1 = await server.app.inject({
        method: "PUT",
        url: "/v1/games/arena-fps/storage/settings/controls",
        headers: playerHeaders,
        payload: { value: { sensitivity: 2.5 } },
      });
      expect(put1.statusCode).toBe(200);
      expect(put1.json().revision).toBe(0);

      const conflict = await server.app.inject({
        method: "PUT",
        url: "/v1/games/arena-fps/storage/settings/controls",
        headers: playerHeaders,
        payload: { value: { sensitivity: 3.0 }, expectedRevision: 99 },
      });
      expect(conflict.statusCode).toBe(409);

      const lbSubmit = await server.app.inject({
        method: "POST",
        url: "/v1/games/sbgame/leaderboards/california-forward/entries",
        headers: serverHeaders,
        payload: {
          accountId: account.id,
          displayName: account.displayName,
          score: 9850,
          metadata: { lapMs: 64_120 },
        },
      });
      expect(lbSubmit.statusCode).toBe(200);
      expect(lbSubmit.json().rank).toBe(1);

      // 8. Server TTL expiration
      clock += 31_000;
      const expired = await server.app.inject({ method: "GET", url: "/v1/games/sbgame/servers" });
      expect(expired.json().servers).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});
