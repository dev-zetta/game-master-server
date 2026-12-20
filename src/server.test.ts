import { createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfiguredGamePlugins, parseServerAuthTokensJson } from "./game-config.ts";
import type { MasterGamePlugin } from "./plugin.ts";
import { openArcanumPlugin } from "./plugins/openarcanum.ts";
import { openNoxPlugin } from "./plugins/opennox.ts";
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

  it("supports config-driven games, per-game server tokens, refresh token rotation, and rate limiting", async () => {
    let clock = 1_700_000_000_000;
    const extraPlugins = await loadConfiguredGamePlugins({
      gamesJson: JSON.stringify([
        { gameId: "space-coop", displayName: "Space Co-op", protocolVersions: [1] },
      ]),
    });
    const perGameTokens = parseServerAuthTokensJson(
      JSON.stringify({
        sbgame: "sbgame-only-secret-token-1234",
        "space-coop": "space-only-secret-token-5678",
      }),
    );

    const server = await createMasterServer({
      plugins: [sbGamePlugin, ...extraPlugins],
      serverAuthToken: "fallback-global-secret-token",
      serverAuthTokens: perGameTokens,
      rateLimit: { enabled: true, authMaxPerMinute: 2, ticketMaxPerMinute: 2, chatMaxPerMinute: 2 },
      now: () => clock,
    });

    try {
      // Prototype-key gameId ("constructor") must return 401 (never 500 TypeError)
      const protoAttackRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/constructor/servers/heartbeat",
        headers: { authorization: "Bearer arbitrary-token" },
        payload: {
          id: "proto-1",
          arenaId: "orbit",
          arenaName: "Orbit",
          name: "Proto",
          endpoint: "wss://space.example.test:9000",
          gameVersion: "0.1.0",
          protocolVersion: 1,
          players: 0,
          capacity: 4,
          metadata: {},
        },
      });
      expect(protoAttackRes.statusCode).toBe(401);

      // Per-game server token isolation
      const wrongTokenRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/space-coop/servers/heartbeat",
        headers: { authorization: "Bearer sbgame-only-secret-token-1234" },
        payload: {
          id: "space-1",
          arenaId: "orbit",
          arenaName: "Low Orbit",
          name: "Space Server #1",
          endpoint: "wss://space.example.test:9000",
          gameVersion: "0.1.0",
          protocolVersion: 1,
          players: 1,
          capacity: 4,
          metadata: { sector: "alpha" },
        },
      });
      expect(wrongTokenRes.statusCode).toBe(401);

      const rightTokenRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/space-coop/servers/heartbeat",
        headers: { authorization: "Bearer space-only-secret-token-5678" },
        payload: {
          id: "space-1",
          arenaId: "orbit",
          arenaName: "Low Orbit",
          name: "Space Server #1",
          endpoint: "wss://space.example.test:9000",
          gameVersion: "0.1.0",
          protocolVersion: 1,
          players: 1,
          capacity: 4,
          metadata: { sector: "alpha" },
        },
      });
      expect(rightTokenRes.statusCode).toBe(200);

      // Register + refresh token rotation
      const reg = await server.app.inject({
        method: "POST",
        url: "/v1/auth/register",
        payload: {
          username: "pilot_one",
          password: "strong-password-123",
          displayName: "Pilot One",
        },
      });
      expect(reg.statusCode).toBe(201);
      const { accessToken, refreshToken } = reg.json() as {
        accessToken: string;
        refreshToken: string;
      };
      expect(refreshToken.split(".")).toHaveLength(3);

      // Access token rejected on /v1/auth/refresh
      const badRefresh = await server.app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken: accessToken },
      });
      expect(badRefresh.statusCode).toBe(401);

      // Valid refresh token rotates pair
      const goodRefresh = await server.app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken },
      });
      expect(goodRefresh.statusCode).toBe(200);
      expect(goodRefresh.json().accessToken).toBeTruthy();

      // Third refresh within the same 60s window hits rate limit (authMaxPerMinute = 2)
      const limited = await server.app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().code).toBe("rate_limited");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

      // Advancing past 60s window clears rate limit
      clock += 61_000;
      const recovered = await server.app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken },
      });
      expect(recovered.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("supports the built-in OpenArcanum plugin with Socket.IO HTTP/HTTPS endpoints and metadata validation", async () => {
    const server = await createMasterServer({
      plugins: [sbGamePlugin, openArcanumPlugin],
      serverAuthToken: "default-token-123456",
      serverAuthTokens: {
        openarcanum: "arcanum-server-secret-token",
      },
    });

    try {
      const heartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/games/openarcanum/servers/heartbeat",
        headers: { authorization: "Bearer arcanum-server-secret-token" },
        payload: {
          id: "oa-tarant-1",
          arenaId: "arcanum-coop",
          arenaName: "Arcanum Co-op",
          name: "Shrouded Hills Party #1",
          region: "eu-central",
          endpoint: "https://arcanum.example.com:7777",
          transport: "socketio",
          gameVersion: "1.0.0-rc.1",
          protocolVersion: 52,
          players: 2,
          bots: 0,
          capacity: 4,
          state: "running",
          privateSession: false,
          ticketsRequired: true,
          tags: ["coop", "campaign"],
          metadata: {
            mapId: "Arcanum1-024-fixed",
            moduleName: "Arcanum",
            manifestHash: "a".repeat(64),
            allowObservers: true,
            pvpEnabled: false,
            friendlyFire: false,
            combatMode: "realtime",
          },
        },
      });
      expect(heartbeat.statusCode).toBe(200);
      expect(heartbeat.json().server.transport).toBe("socketio");
      expect(heartbeat.json().server.endpoint).toBe("https://arcanum.example.com:7777");

      // Invalid manifest hash rejected by OpenArcanumMetadataSchema
      const badMeta = await server.app.inject({
        method: "POST",
        url: "/v1/games/openarcanum/servers/heartbeat",
        headers: { authorization: "Bearer arcanum-server-secret-token" },
        payload: {
          id: "oa-bad",
          arenaId: "arcanum-coop",
          arenaName: "Arcanum Co-op",
          name: "Bad Hash",
          endpoint: "http://127.0.0.1:7777",
          transport: "socketio",
          gameVersion: "1.0.0",
          protocolVersion: 52,
          players: 1,
          capacity: 4,
          metadata: {
            mapId: "Arcanum1-024-fixed",
            manifestHash: "not-a-sha256",
          },
        },
      });
      expect(badMeta.statusCode).toBe(400);
      expect(badMeta.json().code).toBe("invalid_game_metadata");

      const dir = await server.app.inject({
        method: "GET",
        url: "/v1/games/openarcanum/directory?hasSlots=true",
      });
      expect(dir.statusCode).toBe(200);
      expect(dir.json().servers).toHaveLength(1);
      expect(dir.json().servers[0].metadata.mapId).toBe("Arcanum1-024-fixed");
    } finally {
      await server.close();
    }
  });

  it("supports the built-in OpenNox plugin with UDP endpoints and Noxworld map metadata validation", async () => {
    const server = await createMasterServer({
      plugins: [sbGamePlugin, openArcanumPlugin, openNoxPlugin],
      serverAuthToken: "default-token-123456",
      serverAuthTokens: {
        opennox: "opennox-server-secret-token",
      },
    });

    try {
      const heartbeat = await server.app.inject({
        method: "POST",
        url: "/v1/games/opennox/servers/heartbeat",
        headers: { authorization: "Bearer opennox-server-secret-token" },
        payload: {
          id: "opennox-eu-1",
          arenaId: "opennox-arena",
          arenaName: "OpenNox Arena",
          name: "Estate CTF #1",
          region: "eu-central",
          endpoint: "udp://192.0.2.10:18590",
          transport: "udp",
          gameVersion: "1.0.0",
          protocolVersion: 1,
          players: 2,
          capacity: 16,
          state: "running",
          privateSession: false,
          tags: ["ctf", "estate"],
          metadata: {
            mapName: "estate",
            gameMode: "ctf",
            location: { x: 200, y: 200 },
            passwordRequired: false,
          },
        },
      });
      expect(heartbeat.statusCode).toBe(200);
      expect(heartbeat.json().server.transport).toBe("udp");
      expect(heartbeat.json().server.endpoint).toBe("udp://192.0.2.10:18590");
      expect(heartbeat.json().server.metadata.location).toEqual({ x: 200, y: 200 });

      // Out-of-bounds Noxworld map coordinates rejected by OpenNoxMetadataSchema
      const badMeta = await server.app.inject({
        method: "POST",
        url: "/v1/games/opennox/servers/heartbeat",
        headers: { authorization: "Bearer opennox-server-secret-token" },
        payload: {
          id: "opennox-bad",
          arenaId: "opennox-arena",
          arenaName: "OpenNox Arena",
          name: "Bad Coords",
          endpoint: "udp://127.0.0.1:18590",
          transport: "udp",
          gameVersion: "1.0.0",
          protocolVersion: 1,
          players: 0,
          capacity: 8,
          metadata: {
            mapName: "estate",
            gameMode: "arena",
            location: { x: 384, y: 0 },
          },
        },
      });
      expect(badMeta.statusCode).toBe(400);
      expect(badMeta.json().code).toBe("invalid_game_metadata");

      const dir = await server.app.inject({
        method: "GET",
        url: "/v1/games/opennox/directory?hasSlots=true",
      });
      expect(dir.statusCode).toBe(200);
      expect(dir.json().servers).toHaveLength(1);
      expect(dir.json().servers[0].metadata.mapName).toBe("estate");
    } finally {
      await server.close();
    }
  });
});
