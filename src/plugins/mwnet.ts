import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { MasterGamePlugin } from "../plugin.ts";
import { CoreServerHeartbeatSchema } from "../schemas.ts";
import {
  MWNET_MAX_BODY_BYTES,
  MWNET_MAX_LISTINGS,
  MWNET_MAX_STORED_BYTES,
  type MwnetEnvelope,
  type MwnetListing,
  MwnetProtocolError,
  canonicalSourceKey,
  isPermittedMwnetAddress,
  isValidMwnetOrigin,
  isValidMwnetServerId,
  mwnetFingerprintFromPublicKey,
  mwnetServerIdFromPublicKey,
  unhexStrict,
  verifyMwnetEnvelope,
} from "./mwnet-protocol.ts";

const MWNET_CHALLENGE_TTL_MS = 30_000;
const MWNET_LEASE_TTL_MS = 180_000;
const MWNET_MAX_CHALLENGES_GLOBAL = 2048;
const MWNET_MAX_CHALLENGES_PER_KEY = 2;
const MWNET_MAX_CHALLENGES_PER_SOURCE = 256;
const MWNET_PAGE_SIZE = 100;

export const MwnetContentSchema = z
  .object({
    name: z.string().min(1).max(256),
    hashes: z.array(z.number().int().min(0).max(0xffff_ffff)).max(50),
  })
  .strict();

export const MwnetMetadataSchema = z
  .object({
    fingerprint: z.string().regex(/^ed25519\/[0-9a-zA-Z_-]{43}$/),
    passwordRequired: z.boolean().default(false),
    content: z.array(MwnetContentSchema).max(1000).default([]),
    signedDiscovery: z.boolean().default(true),
  })
  .strict();

export type MwnetMetadata = z.infer<typeof MwnetMetadataSchema>;

export type MwnetReachabilityProbe = (
  listing: MwnetListing,
  fingerprint: string,
) => Promise<boolean>;

export interface MwnetPluginOptions {
  /**
   * Expected HTTPS origin bound into Ed25519 signatures (e.g. "https://master.example.com").
   * When omitted, derived per-request from `x-forwarded-host` / `host` with `https://`.
   */
  readonly publicOrigin?: string;
  /** Permit loopback/private numeric IPs (for local automated testing only). */
  readonly localTest?: boolean;
  /**
   * Optional reachability probe invoked asynchronously for newly announced or changed endpoints.
   * When omitted, signed announcements are marked verified immediately (HTTP 200).
   */
  readonly probe?: MwnetReachabilityProbe;
  /** Optional path to a standalone `mwnet-probe` executable (`<bin> <ip> <port> <fingerprint>`). */
  readonly probeBinaryPath?: string;
}

const MwnetChallengeRequestSchema = z
  .object({
    publicKey: z.string().length(64),
    operation: z.enum(["announce", "withdraw"]),
  })
  .strict();

const MwnetEnvelopeSchema = z
  .object({
    origin: z.string().min(9).max(300),
    operation: z.enum(["announce", "withdraw"]),
    nonce: z.string().length(64),
    publicKey: z.string().length(64),
    payload: z.string().max(2 * 256 * 1024),
    signature: z.string().length(128),
  })
  .strict();

interface ChallengeRecord {
  readonly publicKey: string;
  readonly operation: "announce" | "withdraw";
  readonly source: string;
  readonly expiresAt: number;
}

interface SignedEntry {
  envelope: MwnetEnvelope;
  listing: MwnetListing;
  fingerprint: string;
  expiresAt: number;
  verified: boolean;
  pending: boolean;
  generation: number;
}

function createBinaryProbe(binaryPath: string, localTest: boolean): MwnetReachabilityProbe {
  return (listing, fingerprint) =>
    new Promise<boolean>((resolve) => {
      const args = [listing.host, String(listing.port), fingerprint];
      if (localTest) args.push("--local-test");
      execFile(binaryPath, args, { timeout: 5_000 }, (error) => {
        resolve(!error);
      });
    });
}

function resolveRequestOrigin(request: FastifyRequest, configuredOrigin?: string): string | null {
  if (configuredOrigin) {
    return isValidMwnetOrigin(configuredOrigin) ? configuredOrigin : null;
  }
  const forwardedHost = request.headers["x-forwarded-host"];
  const rawHost =
    (typeof forwardedHost === "string" ? forwardedHost.split(",")[0]?.trim() : undefined) ||
    request.headers.host?.trim();
  if (!rawHost) return null;
  const candidate = `https://${rawHost}`;
  return isValidMwnetOrigin(candidate) ? candidate : null;
}

function formatEndpointUrl(host: string, port: number): string {
  const formattedHost = isIP(host) === 6 ? `[${host}]` : host;
  return `udp://${formattedHost}:${port}`;
}

function projectToUnifiedHeartbeat(id: string, entry: SignedEntry) {
  const capacity = Math.max(1, Math.min(entry.listing.capacity, 512));
  const players = Math.min(entry.listing.players, capacity);
  const name = entry.listing.name.trim().slice(0, 80) || "MWNet Server";
  const version = entry.listing.version.trim().slice(0, 32) || "1.0.0";
  return CoreServerHeartbeatSchema.parse({
    id,
    arenaId: "public",
    arenaName: "MWNet Public",
    name,
    region: "global",
    endpoint: formatEndpointUrl(entry.listing.host, entry.listing.port),
    transport: "udp",
    gameVersion: version,
    protocolVersion: entry.listing.protocol,
    players,
    bots: 0,
    capacity,
    state: "running",
    privateSession: entry.listing.password,
    ticketsRequired: false,
    tags: entry.listing.password ? ["mwnet", "password"] : ["mwnet"],
    metadata: {
      fingerprint: entry.fingerprint,
      passwordRequired: entry.listing.password,
      content: entry.listing.content.map((c) => ({ name: c.name, hashes: [...c.hashes] })),
      signedDiscovery: true,
    },
  });
}

/**
 * MWNet (TES3MP) plugin for the Unified Multi-Game Master Server.
 *
 * Implements MWNet Public Discovery API v1 (Ed25519 challenge-signed announcements,
 * replay-protected withdrawals, binary payload verification, numeric IP policy, and
 * optional reachability probing) under `/v1/games/mwnet/discovery/*`, while projecting
 * verified servers into the standard `/v1/games/mwnet/directory` and `/v1/games/mwnet/servers`
 * listings.
 */
export function createMwnetPlugin(options: MwnetPluginOptions = {}): MasterGamePlugin {
  const localTest = options.localTest ?? false;
  const probe =
    options.probe ??
    (options.probeBinaryPath ? createBinaryProbe(options.probeBinaryPath, localTest) : undefined);

  return {
    gameId: "mwnet",
    displayName: "MWNet (TES3MP)",
    protocolVersions: [13],
    capabilities: ["directory", "signed-discovery", "chat", "storage", "leaderboards", "tickets"],
    metadataSchema: MwnetMetadataSchema,
    registerRoutes(app, context) {
      const challenges = new Map<string, ChallengeRecord>();
      const entries = new Map<string, SignedEntry>();
      let generation = 0;

      const pruneExpired = (nowMs: number): void => {
        for (const [nonce, record] of challenges) {
          if (record.expiresAt <= nowMs) challenges.delete(nonce);
        }
        for (const [id, entry] of entries) {
          if (entry.expiresAt <= nowMs) {
            entries.delete(id);
            void context.store.deleteServer("mwnet", id).catch(() => {});
          }
        }
      };

      const scheduleProbe = (id: string, entry: SignedEntry): void => {
        if (!probe || entry.pending) return;
        const jobGen = entry.generation;
        entry.pending = true;
        void probe(entry.listing, entry.fingerprint)
          .then(async (reachable) => {
            const current = entries.get(id);
            if (!current || current.generation !== jobGen) return;
            current.pending = false;
            current.verified = reachable;
            if (reachable) {
              await context.store.upsertServer(
                "mwnet",
                projectToUnifiedHeartbeat(id, current),
                context.now(),
                MWNET_LEASE_TTL_MS,
              );
            } else {
              await context.store.deleteServer("mwnet", id);
            }
          })
          .catch(() => {
            const current = entries.get(id);
            if (!current || current.generation !== jobGen) return;
            current.pending = false;
            current.verified = false;
          });
      };

      // POST /v1/games/mwnet/discovery/challenges
      app.post(
        "/v1/games/mwnet/discovery/challenges",
        {
          bodyLimit: MWNET_MAX_BODY_BYTES,
          schema: {
            tags: ["mwnet-discovery"],
            summary: "Issue a single-use Ed25519 discovery challenge nonce for an MWNet server",
          },
        },
        async (request, reply) => {
          const nowMs = context.now();
          pruneExpired(nowMs);

          const parsed = MwnetChallengeRequestSchema.safeParse(request.body);
          if (!parsed.success) {
            return reply.code(400).send({ error: "invalid challenge request" });
          }
          try {
            if (unhexStrict(parsed.data.publicKey, 32).length !== 32) {
              return reply.code(400).send({ error: "invalid challenge request" });
            }
          } catch {
            return reply.code(400).send({ error: "invalid challenge request" });
          }

          const source = canonicalSourceKey(request.ip);
          let perKey = 0;
          let perSource = 0;
          for (const existing of challenges.values()) {
            if (existing.source === source) {
              perSource += 1;
              if (existing.publicKey === parsed.data.publicKey) perKey += 1;
            }
          }
          if (
            challenges.size >= MWNET_MAX_CHALLENGES_GLOBAL ||
            perKey >= MWNET_MAX_CHALLENGES_PER_KEY ||
            perSource >= MWNET_MAX_CHALLENGES_PER_SOURCE
          ) {
            return reply.code(429).send({ error: "challenge limit exceeded" });
          }

          const nonce = randomBytes(32).toString("hex");
          challenges.set(nonce, {
            publicKey: parsed.data.publicKey,
            operation: parsed.data.operation,
            source,
            expiresAt: nowMs + MWNET_CHALLENGE_TTL_MS,
          });
          return reply.code(200).send({ nonce });
        },
      );

      // PUT /v1/games/mwnet/discovery/servers/:id
      app.put(
        "/v1/games/mwnet/discovery/servers/:id",
        {
          bodyLimit: MWNET_MAX_BODY_BYTES,
          schema: {
            tags: ["mwnet-discovery"],
            summary: "Publish or refresh a signed MWNet server announcement envelope",
          },
        },
        async (request, reply) => {
          const nowMs = context.now();
          pruneExpired(nowMs);

          const id = (request.params as { id?: string }).id ?? "";
          if (!isValidMwnetServerId(id)) {
            return reply.code(400).send({ error: "invalid server id" });
          }
          const expectedOrigin = resolveRequestOrigin(request, options.publicOrigin);
          if (!expectedOrigin) {
            return reply.code(400).send({ error: "invalid directory origin" });
          }
          const parsed = MwnetEnvelopeSchema.safeParse(request.body);
          if (!parsed.success) {
            return reply.code(400).send({ error: "invalid discovery envelope" });
          }

          const envelope: MwnetEnvelope = parsed.data;
          let listing: MwnetListing;
          let derivedId: string;
          let fingerprint: string;
          try {
            listing = verifyMwnetEnvelope(envelope, expectedOrigin);
            derivedId = mwnetServerIdFromPublicKey(envelope.publicKey);
            fingerprint = mwnetFingerprintFromPublicKey(envelope.publicKey);
          } catch (error) {
            return reply.code(400).send({
              error: error instanceof MwnetProtocolError ? error.message : "invalid discovery data",
            });
          }

          if (!isPermittedMwnetAddress(listing.host, localTest)) {
            return reply.code(400).send({ error: "a permitted numeric IP address is required" });
          }
          if (derivedId !== id || envelope.operation !== "announce") {
            return reply.code(400).send({ error: "operation or identity mismatch" });
          }

          const source = canonicalSourceKey(request.ip);
          const challenge = challenges.get(envelope.nonce);
          if (
            !challenge ||
            challenge.expiresAt <= nowMs ||
            challenge.publicKey !== envelope.publicKey ||
            challenge.operation !== "announce" ||
            challenge.source !== source
          ) {
            return reply.code(409).send({ error: "expired or consumed challenge" });
          }
          challenges.delete(envelope.nonce);

          const previous = entries.get(id);
          if (!previous && entries.size >= MWNET_MAX_LISTINGS) {
            return reply.code(429).send({ error: "directory full" });
          }
          let totalBytes = envelope.payload.length + 1024;
          for (const [existingId, existing] of entries) {
            if (existingId !== id) totalBytes += existing.envelope.payload.length + 1024;
          }
          if (totalBytes > MWNET_MAX_STORED_BYTES) {
            return reply.code(429).send({ error: "directory byte budget exceeded" });
          }

          const sameEndpoint =
            previous !== undefined &&
            previous.listing.host === listing.host &&
            previous.listing.port === listing.port;
          const entry: SignedEntry = {
            envelope,
            listing,
            fingerprint,
            expiresAt: nowMs + MWNET_LEASE_TTL_MS,
            verified: probe ? (sameEndpoint ? previous.verified : false) : true,
            pending: probe ? (sameEndpoint ? previous.pending : false) : false,
            generation: sameEndpoint ? previous.generation : ++generation,
          };
          entries.set(id, entry);

          if (entry.verified) {
            await context.store.upsertServer(
              "mwnet",
              projectToUnifiedHeartbeat(id, entry),
              nowMs,
              MWNET_LEASE_TTL_MS,
            );
            return reply.code(200).send({});
          }

          scheduleProbe(id, entry);
          return reply.code(202).send({});
        },
      );

      // DELETE /v1/games/mwnet/discovery/servers/:id
      app.delete(
        "/v1/games/mwnet/discovery/servers/:id",
        {
          bodyLimit: MWNET_MAX_BODY_BYTES,
          schema: {
            tags: ["mwnet-discovery"],
            summary: "Withdraw a signed MWNet server announcement",
          },
        },
        async (request, reply) => {
          const nowMs = context.now();
          pruneExpired(nowMs);

          const id = (request.params as { id?: string }).id ?? "";
          if (!isValidMwnetServerId(id)) {
            return reply.code(400).send({ error: "invalid server id" });
          }
          const expectedOrigin = resolveRequestOrigin(request, options.publicOrigin);
          if (!expectedOrigin) {
            return reply.code(400).send({ error: "invalid directory origin" });
          }
          const parsed = MwnetEnvelopeSchema.safeParse(request.body);
          if (!parsed.success) {
            return reply.code(400).send({ error: "invalid discovery envelope" });
          }

          const envelope: MwnetEnvelope = parsed.data;
          let derivedId: string;
          try {
            verifyMwnetEnvelope(envelope, expectedOrigin);
            derivedId = mwnetServerIdFromPublicKey(envelope.publicKey);
          } catch (error) {
            return reply.code(400).send({
              error: error instanceof MwnetProtocolError ? error.message : "invalid discovery data",
            });
          }

          if (derivedId !== id || envelope.operation !== "withdraw") {
            return reply.code(400).send({ error: "operation or identity mismatch" });
          }

          const source = canonicalSourceKey(request.ip);
          const challenge = challenges.get(envelope.nonce);
          if (
            !challenge ||
            challenge.expiresAt <= nowMs ||
            challenge.publicKey !== envelope.publicKey ||
            challenge.operation !== "withdraw" ||
            challenge.source !== source
          ) {
            return reply.code(409).send({ error: "expired or consumed challenge" });
          }
          challenges.delete(envelope.nonce);

          entries.delete(id);
          await context.store.deleteServer("mwnet", id);
          return reply.code(200).send({});
        },
      );

      // GET /v1/games/mwnet/discovery/servers?after={cursor}
      app.get(
        "/v1/games/mwnet/discovery/servers",
        {
          schema: {
            tags: ["mwnet-discovery"],
            summary: "List verified signed MWNet server envelopes with cursor pagination",
          },
        },
        async (request, reply) => {
          const nowMs = context.now();
          pruneExpired(nowMs);

          const query = request.query as { after?: string };
          const after = typeof query.after === "string" ? query.after : "";
          if (after.length > 0 && !isValidMwnetServerId(after)) {
            return reply.code(400).send({ error: "invalid cursor" });
          }

          const sortedIds = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          const servers: MwnetEnvelope[] = [];
          let bytes = 0;
          let last = "";
          let hasMore = false;

          for (const id of sortedIds) {
            if (after.length > 0 && id <= after) continue;
            const entry = entries.get(id);
            if (!entry || !entry.verified || entry.expiresAt <= nowMs) continue;
            const serializedSize = JSON.stringify(entry.envelope).length;
            if (
              servers.length >= MWNET_PAGE_SIZE ||
              bytes + serializedSize > MWNET_MAX_BODY_BYTES - 1024
            ) {
              hasMore = true;
              break;
            }
            servers.push(entry.envelope);
            bytes += serializedSize;
            last = id;
          }

          return reply.code(200).send({
            servers,
            next: hasMore ? last : "",
          });
        },
      );
    },
  };
}

export const mwnetPlugin: MasterGamePlugin = createMwnetPlugin();
