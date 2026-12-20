import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  type ZodTypeProvider,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { z } from "zod";
import {
  EdDsaTokenAuthority,
  constantTimeTokenMatch,
  extractBearerToken,
  hashPassword,
  verifyPassword,
} from "./auth.ts";
import type { MasterGamePlugin } from "./plugin.ts";
import { InMemoryRateLimiter, type RateLimitRule } from "./rate-limit.ts";
import {
  AccountSchema,
  AccountUpdateSchema,
  AuthResponseSchema,
  ChatMessageCreateSchema,
  ChatRoomCreateSchema,
  ChatRoomStateResponseSchema,
  CoreServerHeartbeatSchema,
  CredentialsSchema,
  DirectoryListResponseSchema,
  DirectoryQuerySchema,
  DirectoryServerSchema,
  ErrorResponseSchema,
  GameListResponseSchema,
  LeaderboardEntrySchema,
  LeaderboardResponseSchema,
  LeaderboardSubmitSchema,
  RefreshRequestSchema,
  RegisterRequestSchema,
  SessionInvitationCreateSchema,
  SlugSchema,
  StorageCollectionResponseSchema,
  StorageDocumentSchema,
  StoragePutRequestSchema,
  TicketRequestSchema,
  TicketResponseSchema,
} from "./schemas.ts";
import { type MasterStore, MasterStoreError, MemoryMasterStore, deriveArenas } from "./store.ts";

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 * 24;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
const TICKET_TTL_SECONDS = 60 * 5;
const DEFAULT_SERVER_TTL_MS = 30_000;

export interface RateLimitOptions {
  readonly enabled?: boolean;
  readonly authMaxPerMinute?: number;
  readonly ticketMaxPerMinute?: number;
  readonly chatMaxPerMinute?: number;
}

export interface MasterServerOptions {
  readonly store?: MasterStore;
  readonly plugins?: readonly MasterGamePlugin[];
  readonly serverAuthToken: string;
  /** Optional per-game server bearer tokens (`gameId -> token`); overrides `serverAuthToken` for that game. */
  readonly serverAuthTokens?: Readonly<Record<string, string>>;
  readonly rateLimit?: RateLimitOptions;
  readonly tokenIssuer?: string;
  readonly signingKeyPem?: string;
  readonly serverTtlMs?: number;
  readonly now?: () => number;
  readonly logger?: boolean;
  readonly trustProxy?: boolean;
}

export interface MasterServerHandle {
  readonly app: FastifyInstance;
  readonly store: MasterStore;
  readonly tokens: EdDsaTokenAuthority;
  close(): Promise<void>;
}

const GameIdParamsSchema = z.object({ gameId: SlugSchema });
const ServerParamsSchema = z.object({ gameId: SlugSchema, serverId: z.string().min(1).max(80) });
const RoomParamsSchema = z.object({ gameId: SlugSchema, roomId: z.string().uuid() });
const StorageCollectionParamsSchema = z.object({ gameId: SlugSchema, collection: SlugSchema });
const StorageKeyParamsSchema = z.object({
  gameId: SlugSchema,
  collection: SlugSchema,
  key: z.string().min(1).max(80),
});
const LeaderboardParamsSchema = z.object({ gameId: SlugSchema, boardId: SlugSchema });

export async function createMasterServer(
  options: MasterServerOptions,
): Promise<MasterServerHandle> {
  const store = options.store ?? new MemoryMasterStore();
  await store.init();

  const tokens = new EdDsaTokenAuthority({
    issuer: options.tokenIssuer ?? "game-master-server",
    privateKeyPem: options.signingKeyPem,
  });
  const serverTtlMs = options.serverTtlMs ?? DEFAULT_SERVER_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const rateLimitEnabled = options.rateLimit?.enabled ?? true;
  const rateLimiter = new InMemoryRateLimiter(now);
  const authRateRule: RateLimitRule = {
    windowMs: 60_000,
    maxRequests: options.rateLimit?.authMaxPerMinute ?? 30,
  };
  const ticketRateRule: RateLimitRule = {
    windowMs: 60_000,
    maxRequests: options.rateLimit?.ticketMaxPerMinute ?? 60,
  };
  const chatRateRule: RateLimitRule = {
    windowMs: 60_000,
    maxRequests: options.rateLimit?.chatMaxPerMinute ?? 60,
  };
  const enforceRateLimit = (
    bucketKey: string,
    rule: RateLimitRule,
    reply: FastifyReply,
  ): boolean => {
    if (!rateLimitEnabled) return true;
    const result = rateLimiter.check(bucketKey, rule);
    if (!result.allowed) {
      reply
        .header("retry-after", String(result.retryAfterSeconds))
        .code(429)
        .send({ code: "rate_limited", message: "Too many requests; retry later" });
      return false;
    }
    return true;
  };
  const issueAuthSession = (account: {
    id: string;
    username: string;
    displayName: string;
    roles: string[];
    revision: number;
    createdAt: number;
    updatedAt: number;
  }) => {
    const access = tokens.sign(
      account.id,
      { purpose: "access", username: account.username, displayName: account.displayName },
      ACCESS_TOKEN_TTL_SECONDS,
    );
    const refresh = tokens.sign(account.id, { purpose: "refresh" }, REFRESH_TOKEN_TTL_SECONDS);
    return {
      accessToken: access.token,
      refreshToken: refresh.token,
      tokenType: "Bearer" as const,
      expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
      account,
    };
  };

  const pluginMap = new Map<string, MasterGamePlugin>();
  for (const plugin of options.plugins ?? []) {
    if (pluginMap.has(plugin.gameId)) {
      throw new Error(`Duplicate gameId "${plugin.gameId}" registered on master server`);
    }
    pluginMap.set(plugin.gameId, plugin);
    await store.upsertGame({
      gameId: plugin.gameId,
      displayName: plugin.displayName,
      protocolVersions: plugin.protocolVersions,
      capabilities: plugin.capabilities,
    });
  }

  const rawApp = Fastify({
    logger: options.logger ?? false,
    trustProxy: options.trustProxy ?? false,
  });
  rawApp.setValidatorCompiler(validatorCompiler);
  rawApp.setSerializerCompiler(serializerCompiler);

  await rawApp.register(cors, { origin: true });
  await rawApp.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Unified Multi-Game Master Server API",
        version: "0.1.0",
        description:
          "Game-agnostic master server providing shared EdDSA identity, server directory/heartbeats, arena chat rooms, KV storage, leaderboards, and per-game extension plugins.",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
          serverBearer: {
            type: "http",
            scheme: "bearer",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  rawApp.setErrorHandler((error, _request, reply) => {
    if (error instanceof MasterStoreError) {
      return reply.code(error.statusCode).send({ code: error.code, message: error.message });
    }
    if ((error as { validation?: unknown }).validation) {
      return reply.code(400).send({
        code: "validation_error",
        message: error instanceof Error ? error.message : "Validation error",
      });
    }
    return reply.code(500).send({
      code: "internal_error",
      message: error instanceof Error ? error.message : "Internal server error",
    });
  });

  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  const requireAccount = async (request: FastifyRequest, reply: FastifyReply) => {
    const token = extractBearerToken(request.headers.authorization);
    if (!token) {
      reply.code(401).send({ code: "unauthorized", message: "Missing bearer token" });
      return null;
    }
    const claims = tokens.verify(token);
    if (!claims || claims.purpose !== "access") {
      reply.code(401).send({ code: "unauthorized", message: "Invalid or expired access token" });
      return null;
    }
    const account = await store.findAccountById(claims.sub);
    if (!account) {
      reply.code(401).send({ code: "unauthorized", message: "Account no longer exists" });
      return null;
    }
    return account;
  };

  const serverTokenMap = new Map<string, string>(Object.entries(options.serverAuthTokens ?? {}));

  const verifyServerToken = (gameId: string, token: string): boolean => {
    const expected = serverTokenMap.get(gameId) ?? options.serverAuthToken;
    return constantTimeTokenMatch(token, expected);
  };

  const requireServerAuth = (
    request: FastifyRequest,
    reply: FastifyReply,
    gameId: string,
  ): boolean => {
    const token = extractBearerToken(request.headers.authorization);
    if (!token || !verifyServerToken(gameId, token)) {
      reply.code(401).send({ code: "unauthorized", message: "Valid server bearer token required" });
      return false;
    }
    return true;
  };

  const requireRegisteredGame = (gameId: string, reply: FastifyReply): MasterGamePlugin | null => {
    const plugin = pluginMap.get(gameId);
    if (!plugin) {
      reply.code(404).send({
        code: "unknown_game",
        message: `Game "${gameId}" is not registered on this master server`,
      });
      return null;
    }
    return plugin;
  };

  // --- Discovery & OpenAPI ---
  app.get(
    "/health",
    {
      schema: {
        tags: ["system"],
        summary: "Service health check",
        response: {
          200: z.object({
            status: z.literal("ok"),
            service: z.literal("game-master-server"),
            games: z.array(z.string()),
          }),
        },
      },
    },
    async () => ({
      status: "ok" as const,
      service: "game-master-server" as const,
      games: [...pluginMap.keys()].sort(),
    }),
  );

  app.get(
    "/openapi.json",
    {
      schema: {
        hide: true,
      },
    },
    async () => rawApp.swagger(),
  );

  app.get(
    "/.well-known/jwks.json",
    {
      schema: {
        tags: ["auth"],
        summary: "Public Ed25519 JWKS for offline JWT/ticket verification by game servers",
      },
    },
    async () => tokens.jwks(),
  );

  app.get(
    "/v1/games",
    {
      schema: {
        tags: ["games"],
        summary: "List all games hosted on this master server",
        response: { 200: GameListResponseSchema },
      },
    },
    async () => {
      const games = await store.listGames();
      return {
        games: games.map((g) => ({
          gameId: g.gameId,
          displayName: g.displayName,
          protocolVersions: [...g.protocolVersions],
          capabilities: [...g.capabilities],
        })),
      };
    },
  );

  // --- Shared Identity & Auth ---
  app.post(
    "/v1/auth/register",
    {
      schema: {
        tags: ["auth"],
        summary: "Register a new cross-game player account",
        body: RegisterRequestSchema,
        response: {
          201: AuthResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!enforceRateLimit(`auth:register:${request.ip}`, authRateRule, reply)) return;
      const account = await store.createAccount({
        username: request.body.username,
        displayName: request.body.displayName,
        passwordHash: hashPassword(request.body.password),
      });
      return reply.code(201).send(issueAuthSession(account));
    },
  );

  app.post(
    "/v1/auth/login",
    {
      schema: {
        tags: ["auth"],
        summary: "Authenticate with username and password",
        body: CredentialsSchema,
        response: {
          200: AuthResponseSchema,
          401: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!enforceRateLimit(`auth:login:${request.ip}`, authRateRule, reply)) return;
      const record = await store.findAccountByUsername(request.body.username);
      if (!record || !verifyPassword(request.body.password, record.passwordHash)) {
        return reply
          .code(401)
          .send({ code: "invalid_credentials", message: "Invalid username or password" });
      }
      return issueAuthSession(record.account);
    },
  );

  app.post(
    "/v1/auth/refresh",
    {
      schema: {
        tags: ["auth"],
        summary: "Exchange a valid refresh token for a fresh access token",
        body: RefreshRequestSchema,
        response: {
          200: AuthResponseSchema,
          401: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!enforceRateLimit(`auth:refresh:${request.ip}`, authRateRule, reply)) return;
      const claims = tokens.verify(request.body.refreshToken);
      if (!claims || claims.purpose !== "refresh") {
        return reply
          .code(401)
          .send({ code: "invalid_refresh_token", message: "Invalid or expired refresh token" });
      }
      const account = await store.findAccountById(claims.sub);
      if (!account) {
        return reply.code(401).send({ code: "unauthorized", message: "Account no longer exists" });
      }
      return issueAuthSession(account);
    },
  );

  app.get(
    "/v1/accounts/me",
    {
      schema: {
        tags: ["auth"],
        summary: "Get the authenticated player account",
        security: [{ bearerAuth: [] }],
        response: { 200: AccountSchema, 401: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      return account;
    },
  );

  app.patch(
    "/v1/accounts/me",
    {
      schema: {
        tags: ["auth"],
        summary: "Update display name with optimistic revision check",
        security: [{ bearerAuth: [] }],
        body: AccountUpdateSchema,
        response: { 200: AccountSchema, 401: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      return store.updateAccountDisplayName(
        account.id,
        request.body.displayName,
        request.body.revision,
      );
    },
  );

  // --- Per-Game Server Directory & Heartbeats ---
  app.get(
    "/v1/games/:gameId/directory",
    {
      schema: {
        tags: ["directory"],
        summary: "List active arenas, game servers, and chat rooms for a game",
        params: GameIdParamsSchema,
        querystring: DirectoryQuerySchema,
        response: { 200: DirectoryListResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const nowMs = now();
      const [servers, chatRooms] = await Promise.all([
        store.listActiveServers(plugin.gameId, nowMs, request.query),
        store.listChatRooms(plugin.gameId, request.query.arenaId),
      ]);
      return {
        gameId: plugin.gameId,
        arenas: [...deriveArenas(servers, chatRooms)],
        servers: [...servers],
        chatRooms: [...chatRooms],
      };
    },
  );

  app.get(
    "/v1/games/:gameId/servers",
    {
      schema: {
        tags: ["directory"],
        summary: "List active game servers for a game",
        params: GameIdParamsSchema,
        querystring: DirectoryQuerySchema,
        response: {
          200: z.object({
            gameId: SlugSchema,
            servers: z.array(DirectoryServerSchema),
          }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const servers = await store.listActiveServers(plugin.gameId, now(), request.query);
      return { gameId: plugin.gameId, servers: [...servers] };
    },
  );

  app.post(
    "/v1/games/:gameId/servers/heartbeat",
    {
      schema: {
        tags: ["directory"],
        summary: "Register or refresh a live game server heartbeat",
        security: [{ serverBearer: [] }],
        params: GameIdParamsSchema,
        body: CoreServerHeartbeatSchema,
        response: {
          200: z.object({ ok: z.literal(true), server: DirectoryServerSchema }),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!requireServerAuth(request, reply, request.params.gameId)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const metaCheck = plugin.metadataSchema.safeParse(request.body.metadata);
      if (!metaCheck.success) {
        return reply.code(400).send({
          code: "invalid_game_metadata",
          message: metaCheck.error.issues[0]?.message ?? "Invalid game metadata",
        });
      }
      const server = await store.upsertServer(
        plugin.gameId,
        { ...request.body, metadata: metaCheck.data as Record<string, unknown> },
        now(),
        serverTtlMs,
      );
      return { ok: true as const, server };
    },
  );

  app.delete(
    "/v1/games/:gameId/servers/:serverId",
    {
      schema: {
        tags: ["directory"],
        summary: "Gracefully deregister a game server on shutdown",
        security: [{ serverBearer: [] }],
        params: ServerParamsSchema,
        response: {
          200: z.object({ removed: z.boolean() }),
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!requireServerAuth(request, reply, request.params.gameId)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const removed = await store.deleteServer(plugin.gameId, request.params.serverId);
      return { removed };
    },
  );

  // --- Signed Join Tickets ---
  app.post(
    "/v1/games/:gameId/tickets",
    {
      schema: {
        tags: ["tickets"],
        summary: "Mint a short-lived EdDSA join ticket verifiable offline via JWKS",
        security: [{ bearerAuth: [] }],
        params: GameIdParamsSchema,
        body: TicketRequestSchema,
        response: {
          200: TicketResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`tickets:${account.id}`, ticketRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const signed = tokens.sign(
        account.id,
        {
          purpose: "join-ticket",
          gameId: plugin.gameId,
          displayName: account.displayName,
          ...(request.body.serverId ? { serverId: request.body.serverId } : {}),
          claims: request.body.claims,
        },
        TICKET_TTL_SECONDS,
      );
      return {
        ticket: signed.token,
        expiresAt: signed.expiresAt,
        keyId: tokens.keyId,
      };
    },
  );

  // --- Per-Game Arena Chat Rooms ---
  app.post(
    "/v1/games/:gameId/chat/rooms",
    {
      schema: {
        tags: ["chat"],
        summary: "Create a chat room inside a game arena",
        security: [{ bearerAuth: [] }],
        params: GameIdParamsSchema,
        body: ChatRoomCreateSchema,
        response: {
          201: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const nowMs = now();
      let resolvedArenaName = request.body.arenaName;
      if (!resolvedArenaName) {
        const activeServers = await store.listActiveServers(plugin.gameId, nowMs);
        resolvedArenaName =
          activeServers.find((s) => s.arenaId === request.body.arenaId)?.arenaName ??
          request.body.arenaId;
      }
      const snap = await store.createChatRoom({
        gameId: plugin.gameId,
        arenaId: request.body.arenaId,
        arenaName: resolvedArenaName,
        name: request.body.name,
        ownerId: account.id,
        ownerName: account.displayName,
        capacity: request.body.capacity,
        nowMs,
      });
      return reply.code(201).send({
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      });
    },
  );

  app.post(
    "/v1/games/:gameId/chat/rooms/:roomId/join",
    {
      schema: {
        tags: ["chat"],
        summary: "Join a chat room",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        response: {
          200: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const snap = await store.joinChatRoom(plugin.gameId, request.params.roomId, account.id);
      return {
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      };
    },
  );

  app.delete(
    "/v1/games/:gameId/chat/rooms/:roomId/members/me",
    {
      schema: {
        tags: ["chat"],
        summary: "Leave a chat room",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        response: { 200: z.object({ left: z.literal(true) }), 401: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      await store.leaveChatRoom(plugin.gameId, request.params.roomId, account.id);
      return { left: true as const };
    },
  );

  app.get(
    "/v1/games/:gameId/chat/rooms/:roomId/messages",
    {
      schema: {
        tags: ["chat"],
        summary: "Fetch messages in a joined chat room",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        querystring: z.object({
          afterSequence: z.coerce.number().int().nonnegative().optional(),
        }),
        response: {
          200: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const snap = await store.getChatRoom(
        plugin.gameId,
        request.params.roomId,
        account.id,
        request.query.afterSequence,
      );
      return {
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      };
    },
  );

  app.post(
    "/v1/games/:gameId/chat/rooms/:roomId/messages",
    {
      schema: {
        tags: ["chat"],
        summary: "Post a message to a joined chat room",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        body: ChatMessageCreateSchema,
        response: {
          200: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const snap = await store.postChatMessage({
        gameId: plugin.gameId,
        roomId: request.params.roomId,
        senderId: account.id,
        senderName: account.displayName,
        message: request.body.message,
        nowMs: now(),
      });
      return {
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      };
    },
  );

  app.put(
    "/v1/games/:gameId/chat/rooms/:roomId/invitation",
    {
      schema: {
        tags: ["chat"],
        summary: "Attach a live game server invitation to a chat room (owner only)",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        body: SessionInvitationCreateSchema,
        response: {
          200: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const server = await store.getActiveServer(plugin.gameId, request.body.serverId, now());
      if (!server) {
        return reply
          .code(404)
          .send({ code: "server_not_found", message: "Target server is not online" });
      }
      const snap = await store.setChatRoomInvitation(
        plugin.gameId,
        request.params.roomId,
        account.id,
        {
          serverId: server.id,
          serverName: server.name,
          invitedByName: account.displayName,
          createdAt: now(),
        },
        now(),
      );
      return {
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      };
    },
  );

  app.delete(
    "/v1/games/:gameId/chat/rooms/:roomId/invitation",
    {
      schema: {
        tags: ["chat"],
        summary: "Clear active server invitation on a chat room (owner only)",
        security: [{ bearerAuth: [] }],
        params: RoomParamsSchema,
        response: {
          200: ChatRoomStateResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      if (!enforceRateLimit(`chat:${account.id}`, chatRateRule, reply)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const snap = await store.setChatRoomInvitation(
        plugin.gameId,
        request.params.roomId,
        account.id,
        null,
        now(),
      );
      return {
        room: snap.room,
        messages: [...snap.messages],
        canManage: snap.ownerId === account.id,
        invitation: snap.invitation,
      };
    },
  );

  // --- Per-Game Player KV Storage ---
  app.get(
    "/v1/games/:gameId/storage/:collection",
    {
      schema: {
        tags: ["storage"],
        summary: "List authenticated player documents in a game collection",
        security: [{ bearerAuth: [] }],
        params: StorageCollectionParamsSchema,
        response: {
          200: StorageCollectionResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const documents = await store.listStorageDocuments(
        account.id,
        plugin.gameId,
        request.params.collection,
      );
      return { collection: request.params.collection, documents: [...documents] };
    },
  );

  app.put(
    "/v1/games/:gameId/storage/:collection/:key",
    {
      schema: {
        tags: ["storage"],
        summary: "Upsert a player document with optional optimistic revision check",
        security: [{ bearerAuth: [] }],
        params: StorageKeyParamsSchema,
        body: StoragePutRequestSchema,
        response: {
          200: StorageDocumentSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const account = await requireAccount(request, reply);
      if (!account) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      return store.putStorageDocument({
        accountId: account.id,
        gameId: plugin.gameId,
        collection: request.params.collection,
        key: request.params.key,
        value: request.body.value,
        expectedRevision: request.body.expectedRevision,
        nowMs: now(),
      });
    },
  );

  // --- Per-Game Leaderboards ---
  app.get(
    "/v1/games/:gameId/leaderboards/:boardId",
    {
      schema: {
        tags: ["leaderboards"],
        summary: "Get top ranked entries for a game leaderboard",
        params: LeaderboardParamsSchema,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(25),
        }),
        response: { 200: LeaderboardResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (request, reply) => {
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      const entries = await store.listLeaderboard(
        plugin.gameId,
        request.params.boardId,
        request.query.limit,
      );
      return {
        gameId: plugin.gameId,
        boardId: request.params.boardId,
        entries: [...entries],
      };
    },
  );

  app.post(
    "/v1/games/:gameId/leaderboards/:boardId/entries",
    {
      schema: {
        tags: ["leaderboards"],
        summary: "Submit an authoritative leaderboard score from a verified game server",
        security: [{ serverBearer: [] }],
        params: LeaderboardParamsSchema,
        body: LeaderboardSubmitSchema,
        response: {
          200: LeaderboardEntrySchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!requireServerAuth(request, reply, request.params.gameId)) return;
      const plugin = requireRegisteredGame(request.params.gameId, reply);
      if (!plugin) return;
      return store.submitLeaderboardScore({
        gameId: plugin.gameId,
        boardId: request.params.boardId,
        accountId: request.body.accountId,
        displayName: request.body.displayName,
        score: request.body.score,
        metadata: request.body.metadata,
        nowMs: now(),
      });
    },
  );

  // --- Mount per-game extension plugins ---
  const pluginContext = {
    store,
    tokens,
    serverAuthToken: options.serverAuthToken,
    verifyServerToken,
    serverTtlMs,
    now,
  };
  for (const plugin of pluginMap.values()) {
    plugin.registerRoutes?.(rawApp, pluginContext);
  }

  await rawApp.ready();

  return {
    app: rawApp,
    store,
    tokens,
    async close() {
      await rawApp.close();
      await store.close();
    },
  };
}
