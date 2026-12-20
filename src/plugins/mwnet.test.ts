import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMasterServer } from "../server.ts";
import {
  type MwnetListing,
  decodeMwnetListing,
  encodeMwnetListing,
  isPermittedMwnetAddress,
  mwnetFingerprintFromPublicKey,
  mwnetServerIdFromPublicKey,
  signMwnetEnvelope,
  verifyMwnetEnvelope,
} from "./mwnet-protocol.ts";
import { createMwnetPlugin } from "./mwnet.ts";

function createTestKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const privateSeed = pkcs8.subarray(pkcs8.length - 32);
  const publicRaw = spki.subarray(spki.length - 32);
  const publicHex = publicRaw.toString("hex");
  return {
    privateSeed,
    publicRaw,
    publicHex,
    serverId: mwnetServerIdFromPublicKey(publicHex),
    fingerprint: mwnetFingerprintFromPublicKey(publicHex),
  };
}

describe("MWNet Discovery API v1 plugin", () => {
  it("round-trips binary MWNet listings and verifies Ed25519 signatures", () => {
    const keypair = createTestKeypair();
    const listing: MwnetListing = {
      host: "198.51.100.10",
      port: 25565,
      name: "Seyda Neen Co-op",
      version: "1.1.0",
      protocol: 13,
      players: 3,
      capacity: 16,
      password: true,
      content: [
        { name: "Morrowind.esm", hashes: [0x7b6af5b9, 0x34282d67] },
        { name: "Tribunal.esm", hashes: [] },
      ],
    };

    const encoded = encodeMwnetListing(listing);
    expect(decodeMwnetListing(encoded)).toEqual(listing);

    const nonce = "ab".repeat(32);
    const origin = "https://master.example.com";
    const envelope = signMwnetEnvelope(
      keypair.privateSeed,
      keypair.publicRaw,
      listing,
      origin,
      "announce",
      nonce,
    );
    expect(verifyMwnetEnvelope(envelope, origin)).toEqual(listing);
    expect(() => verifyMwnetEnvelope(envelope, "https://other.example.com")).toThrow();
    expect(() =>
      verifyMwnetEnvelope({ ...envelope, signature: "00".repeat(64) }, origin),
    ).toThrow();
  });

  it("enforces public numeric IPv4/IPv6 policy unless localTest is enabled", () => {
    expect(isPermittedMwnetAddress("1.1.1.1", false)).toBe(true);
    expect(isPermittedMwnetAddress("2606:4700:4700::1111", false)).toBe(true);
    expect(isPermittedMwnetAddress("127.0.0.1", false)).toBe(false);
    expect(isPermittedMwnetAddress("10.0.0.5", false)).toBe(false);
    expect(isPermittedMwnetAddress("192.168.1.10", false)).toBe(false);
    expect(isPermittedMwnetAddress("100.64.0.1", false)).toBe(false);
    expect(isPermittedMwnetAddress("2001:db8::1", false)).toBe(false);
    expect(isPermittedMwnetAddress("example.com", true)).toBe(false);
    expect(isPermittedMwnetAddress("127.0.0.1", true)).toBe(true);
    expect(isPermittedMwnetAddress("::1", true)).toBe(true);
  });

  it("supports challenge, signed announce, replay rejection, unified directory projection, pagination, and withdraw", async () => {
    let clock = 1_700_000_000_000;
    const origin = "https://master.example.com";
    const server = await createMasterServer({
      plugins: [createMwnetPlugin({ publicOrigin: origin })],
      serverAuthToken: "unused-for-signed-discovery",
      now: () => clock,
    });

    try {
      const kp = createTestKeypair();
      const listing: MwnetListing = {
        host: "1.1.1.1",
        port: 25565,
        name: "Balmora RP",
        version: "1.1.0",
        protocol: 13,
        players: 4,
        capacity: 32,
        password: false,
        content: [{ name: "Morrowind.esm", hashes: [0x7b6af5b9] }],
      };

      // 1. Challenge
      const challengeRes = await server.app.inject({
        method: "POST",
        url: "/v1/games/mwnet/discovery/challenges",
        payload: { publicKey: kp.publicHex, operation: "announce" },
      });
      expect(challengeRes.statusCode).toBe(200);
      const { nonce } = challengeRes.json() as { nonce: string };
      expect(nonce).toMatch(/^[0-9a-f]{64}$/);

      // 2. Signed announce -> 200 (no probe configured -> immediate verification)
      const announceEnv = signMwnetEnvelope(
        kp.privateSeed,
        kp.publicRaw,
        listing,
        origin,
        "announce",
        nonce,
      );
      const putRes = await server.app.inject({
        method: "PUT",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: announceEnv,
      });
      expect(putRes.statusCode).toBe(200);

      // 3. Replaying the same nonce is rejected (409)
      const replayRes = await server.app.inject({
        method: "PUT",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: announceEnv,
      });
      expect(replayRes.statusCode).toBe(409);

      // 4. Signed listing endpoint returns the exact signed envelope
      const listRes = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/discovery/servers?after=",
      });
      expect(listRes.statusCode).toBe(200);
      const page = listRes.json() as { servers: unknown[]; next: string };
      expect(page.servers).toHaveLength(1);
      expect(page.servers[0]).toEqual(announceEnv);
      expect(page.next).toBe("");

      // 5. Projected into unified /v1/games/mwnet/directory
      const unifiedRes = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/directory",
      });
      expect(unifiedRes.statusCode).toBe(200);
      const unified = unifiedRes.json() as {
        gameId: string;
        servers: Array<{ id: string; endpoint: string; metadata: { fingerprint: string } }>;
      };
      expect(unified.gameId).toBe("mwnet");
      expect(unified.servers).toHaveLength(1);
      expect(unified.servers[0]?.id).toBe(kp.serverId);
      expect(unified.servers[0]?.endpoint).toBe("udp://1.1.1.1:25565");
      expect(unified.servers[0]?.metadata.fingerprint).toBe(kp.fingerprint);

      // 6. Signed withdrawal removes from both signed & unified listings
      const withdrawChallenge = await server.app.inject({
        method: "POST",
        url: "/v1/games/mwnet/discovery/challenges",
        payload: { publicKey: kp.publicHex, operation: "withdraw" },
      });
      const withdrawNonce = (withdrawChallenge.json() as { nonce: string }).nonce;
      const withdrawEnv = signMwnetEnvelope(
        kp.privateSeed,
        kp.publicRaw,
        listing,
        origin,
        "withdraw",
        withdrawNonce,
      );
      const delRes = await server.app.inject({
        method: "DELETE",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: withdrawEnv,
      });
      expect(delRes.statusCode).toBe(200);

      const afterList = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/discovery/servers",
      });
      expect((afterList.json() as { servers: unknown[] }).servers).toHaveLength(0);

      const afterUnified = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/servers",
      });
      expect((afterUnified.json() as { servers: unknown[] }).servers).toHaveLength(0);

      // 7. Reject private IPs when localTest is false
      const privateChallenge = await server.app.inject({
        method: "POST",
        url: "/v1/games/mwnet/discovery/challenges",
        payload: { publicKey: kp.publicHex, operation: "announce" },
      });
      const privateNonce = (privateChallenge.json() as { nonce: string }).nonce;
      const privateEnv = signMwnetEnvelope(
        kp.privateSeed,
        kp.publicRaw,
        { ...listing, host: "127.0.0.1" },
        origin,
        "announce",
        privateNonce,
      );
      const privateRes = await server.app.inject({
        method: "PUT",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: privateEnv,
      });
      expect(privateRes.statusCode).toBe(400);

      // Advance clock so unused challenges expire cleanly
      clock += 60_000;
    } finally {
      await server.close();
    }
  });

  it("defers listing visibility until an async reachability probe succeeds (202 -> 200)", async () => {
    const origin = "https://127.0.0.1:8788";
    let resolveProbe: (reachable: boolean) => void = () => {};
    const server = await createMasterServer({
      plugins: [
        createMwnetPlugin({
          publicOrigin: origin,
          localTest: true,
          probe: () =>
            new Promise<boolean>((resolve) => {
              resolveProbe = resolve;
            }),
        }),
      ],
      serverAuthToken: "unused",
    });

    try {
      const kp = createTestKeypair();
      const listing: MwnetListing = {
        host: "127.0.0.1",
        port: 25565,
        name: "Local Probed Server",
        version: "1.1.0",
        protocol: 13,
        players: 0,
        capacity: 8,
        password: false,
        content: [],
      };
      const c1 = await server.app.inject({
        method: "POST",
        url: "/v1/games/mwnet/discovery/challenges",
        payload: { publicKey: kp.publicHex, operation: "announce" },
      });
      const env1 = signMwnetEnvelope(
        kp.privateSeed,
        kp.publicRaw,
        listing,
        origin,
        "announce",
        (c1.json() as { nonce: string }).nonce,
      );
      const put1 = await server.app.inject({
        method: "PUT",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: env1,
      });
      expect(put1.statusCode).toBe(202);

      // Not yet listed while probe is pending
      const pendingList = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/discovery/servers",
      });
      expect((pendingList.json() as { servers: unknown[] }).servers).toHaveLength(0);

      // Complete probe as reachable
      resolveProbe(true);
      await new Promise((resolve) => setTimeout(resolve, 10));

      const verifiedList = await server.app.inject({
        method: "GET",
        url: "/v1/games/mwnet/discovery/servers",
      });
      expect((verifiedList.json() as { servers: unknown[] }).servers).toHaveLength(1);

      // Subsequent heartbeat on same endpoint returns 200 immediately
      const c2 = await server.app.inject({
        method: "POST",
        url: "/v1/games/mwnet/discovery/challenges",
        payload: { publicKey: kp.publicHex, operation: "announce" },
      });
      const env2 = signMwnetEnvelope(
        kp.privateSeed,
        kp.publicRaw,
        { ...listing, players: 2 },
        origin,
        "announce",
        (c2.json() as { nonce: string }).nonce,
      );
      const put2 = await server.app.inject({
        method: "PUT",
        url: `/v1/games/mwnet/discovery/servers/${kp.serverId}`,
        payload: env2,
      });
      expect(put2.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});
