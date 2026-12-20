import { describe, expect, it } from "vitest";
import { GameMasterClient, GameMasterClientError } from "./client.ts";
import { sbGamePlugin } from "./plugins/sbgame.ts";
import { createMasterServer } from "./server.ts";

function createInjectFetch(
  inject: Awaited<ReturnType<typeof createMasterServer>>["app"]["inject"],
): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    const res = await inject({
      method: (init?.method ?? "GET") as "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      url: `${url.pathname}${url.search}`,
      headers,
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    return new Response(res.statusCode === 204 ? null : res.body, {
      status: res.statusCode,
      headers: { "content-type": String(res.headers["content-type"] ?? "application/json") },
    });
  };
}

describe("GameMasterClient SDK", () => {
  it("drives auth, server heartbeats, directory, chat, tickets, storage, and leaderboards end-to-end", async () => {
    const server = await createMasterServer({
      plugins: [sbGamePlugin],
      serverAuthToken: "sdk-test-server-secret",
    });

    try {
      let token: string | null = null;
      const client = new GameMasterClient("https://master.example.test", {
        fetchImplementation: createInjectFetch(server.app.inject.bind(server.app)),
        accessToken: () => token,
      });

      const health = await client.health();
      expect(health.status).toBe("ok");
      expect(health.service).toBe("game-master-server");
      expect(health.games).toContain("sbgame");

      const reg = await client.register({
        username: "sdk_driver",
        password: "strong-password-123",
        displayName: "SDK Driver",
      });
      token = reg.accessToken;
      const refreshed = await client.refresh(reg.refreshToken);
      expect(refreshed.account.id).toBe(reg.account.id);
      token = refreshed.accessToken;

      const me = await client.me();
      expect(me.displayName).toBe("SDK Driver");
      const updated = await client.updateMe({
        displayName: "SDK Driver Pro",
        revision: me.revision,
      });
      expect(updated.displayName).toBe("SDK Driver Pro");
      expect(updated.revision).toBe(1);

      await client.heartbeat(
        "sbgame",
        {
          id: "sb-sdk-1",
          arenaId: "west-coast",
          arenaName: "West Coast",
          name: "SDK California #1",
          region: "eu-west",
          endpoint: "wss://race.example.test:8787",
          transport: "websocket",
          gameVersion: "0.1.0",
          protocolVersion: 103,
          players: 1,
          bots: 4,
          capacity: 6,
          state: "waiting",
          privateSession: false,
          ticketsRequired: true,
          tags: ["california"],
          metadata: {
            raceMode: "championship",
            track: "California",
            direction: "forward",
            totalLaps: 3,
          },
        },
        "sdk-test-server-secret",
      );

      const dir = await client.directory("sbgame", { hasSlots: true, tag: "california" });
      expect(dir.servers).toHaveLength(1);
      expect(dir.servers[0]?.id).toBe("sb-sdk-1");

      const ticket = await client.mintTicket("sbgame", { serverId: "sb-sdk-1" });
      expect(ticket.ticket.split(".")).toHaveLength(3);
      expect(ticket.keyId.length).toBeGreaterThan(0);
      expect((await client.jwks()).keys).toHaveLength(1);

      const roomState = await client.createChatRoom("sbgame", {
        arenaId: "west-coast",
        name: "SDK Lounge",
        capacity: 8,
      });
      expect(roomState.room.arenaName).toBe("West Coast");
      const sent = await client.sendChatMessage("sbgame", roomState.room.id, "See you on track!");
      expect(sent.messages).toHaveLength(1);
      const invited = await client.setInvitation("sbgame", roomState.room.id, "sb-sdk-1");
      expect(invited.invitation?.serverId).toBe("sb-sdk-1");
      await client.leaveChatRoom("sbgame", roomState.room.id);

      const doc = await client.putStorage("sbgame", "prefs", "hud", {
        value: { units: "kmh" },
      });
      expect(doc.revision).toBe(0);
      await expect(
        client.putStorage("sbgame", "prefs", "hud", {
          value: { units: "mph" },
          expectedRevision: 99,
        }),
      ).rejects.toMatchObject({ status: 409, code: "revision_conflict" });

      const submitted = await client.submitLeaderboardScore(
        "sbgame",
        "california-forward",
        {
          accountId: reg.account.id,
          displayName: reg.account.displayName,
          score: 12345,
        },
        "sdk-test-server-secret",
      );
      expect(submitted.rank).toBe(1);
      const lb = await client.getLeaderboard("sbgame", "california-forward", 10);
      expect(lb.entries[0]?.score).toBe(12345);

      await client.deregisterServer("sbgame", "sb-sdk-1", "sdk-test-server-secret");
      expect((await client.servers("sbgame")).servers).toHaveLength(0);

      // Verify typed error when missing player token
      token = null;
      await expect(client.me()).rejects.toBeInstanceOf(GameMasterClientError);
    } finally {
      await server.close();
    }
  });
});
