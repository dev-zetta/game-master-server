import { z } from "zod";

export const SlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

export const ErrorResponseSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const CredentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .regex(/^[a-zA-Z0-9_.-]+$/),
  password: z.string().min(8).max(128),
});

export const RegisterRequestSchema = CredentialsSchema.extend({
  displayName: z.string().trim().min(1).max(32),
});

export const AccountSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  displayName: z.string(),
  roles: z.array(z.string()),
  revision: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const AuthResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  tokenType: z.literal("Bearer"),
  expiresInSeconds: z.number().int().positive(),
  account: AccountSchema,
});

export const RefreshRequestSchema = z.object({
  refreshToken: z.string().min(1),
});

export const AccountUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(32),
  revision: z.number().int().nonnegative(),
});

export const GameSummarySchema = z.object({
  gameId: SlugSchema,
  displayName: z.string().min(1).max(80),
  protocolVersions: z.array(z.number().int().positive()),
  capabilities: z.array(z.string()),
});

export const GameListResponseSchema = z.object({
  games: z.array(GameSummarySchema),
});

export const ServerStateSchema = z.enum(["waiting", "countdown", "running", "finished"]);

export const ServerTransportSchema = z.enum(["websocket", "socketio", "udp", "tcp", "webrtc"]);

export const CoreServerHeartbeatSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    arenaId: SlugSchema,
    arenaName: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    region: z.string().trim().min(1).max(32).default("global"),
    endpoint: z
      .string()
      .url()
      .refine(
        (value) =>
          value.startsWith("ws://") ||
          value.startsWith("wss://") ||
          value.startsWith("http://") ||
          value.startsWith("https://") ||
          value.startsWith("udp://") ||
          value.startsWith("tcp://"),
        "server endpoint must use ws://, wss://, http://, https://, udp://, or tcp://",
      ),
    transport: ServerTransportSchema.default("websocket"),
    gameVersion: z.string().trim().min(1).max(32),
    protocolVersion: z.number().int().positive(),
    players: z.number().int().min(0).max(512),
    bots: z.number().int().min(0).max(512).default(0),
    capacity: z.number().int().min(1).max(512),
    state: ServerStateSchema.default("waiting"),
    privateSession: z.boolean().default(false),
    ticketsRequired: z.boolean().default(false),
    tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
    metadata: z.record(z.unknown()).default({}),
  })
  .refine((entry) => entry.players + entry.bots <= entry.capacity, {
    message: "players + bots cannot exceed server capacity",
    path: ["players"],
  });

export const DirectoryServerSchema = z.object({
  gameId: SlugSchema,
  id: z.string(),
  arenaId: SlugSchema,
  arenaName: z.string(),
  name: z.string(),
  region: z.string(),
  endpoint: z.string(),
  transport: ServerTransportSchema,
  gameVersion: z.string(),
  protocolVersion: z.number().int().positive(),
  players: z.number().int().min(0),
  bots: z.number().int().min(0),
  capacity: z.number().int().min(1),
  state: ServerStateSchema,
  privateSession: z.boolean(),
  ticketsRequired: z.boolean(),
  tags: z.array(z.string()),
  metadata: z.record(z.unknown()),
  updatedAt: z.number().int().nonnegative(),
});

export const DirectoryArenaSchema = z.object({
  id: SlugSchema,
  name: z.string(),
  updatedAt: z.number().int().nonnegative(),
});

export const DirectoryChatRoomSchema = z.object({
  id: z.string().uuid(),
  gameId: SlugSchema,
  arenaId: SlugSchema,
  arenaName: z.string(),
  name: z.string().trim().min(1).max(64),
  ownerName: z.string().trim().min(1).max(32),
  participants: z.number().int().min(1).max(64),
  capacity: z.number().int().min(2).max(64),
  updatedAt: z.number().int().nonnegative(),
});

export const DirectoryListResponseSchema = z.object({
  gameId: SlugSchema,
  arenas: z.array(DirectoryArenaSchema),
  servers: z.array(DirectoryServerSchema),
  chatRooms: z.array(DirectoryChatRoomSchema),
});

export const DirectoryQuerySchema = z.object({
  arenaId: SlugSchema.optional(),
  region: z.string().trim().min(1).max(32).optional(),
  hasSlots: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  tag: z.string().trim().min(1).max(32).optional(),
  protocolVersion: z.coerce.number().int().positive().optional(),
});

export const ChatRoomCreateSchema = z.object({
  arenaId: SlugSchema,
  arenaName: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(64),
  capacity: z.number().int().min(2).max(64).default(16),
});

export const ChatMessageSchema = z.object({
  sequence: z.number().int().positive(),
  senderId: z.string().uuid(),
  senderName: z.string(),
  message: z.string().trim().min(1).max(256),
  sentAt: z.number().int().nonnegative(),
});

export const ChatMessageCreateSchema = z.object({
  message: z.string().trim().min(1).max(256),
});

export const SessionInvitationSchema = z.object({
  serverId: z.string().min(1).max(80),
  serverName: z.string().min(1).max(80),
  invitedByName: z.string().min(1).max(32),
  createdAt: z.number().int().nonnegative(),
});

export const SessionInvitationCreateSchema = z.object({
  serverId: z.string().min(1).max(80),
});

export const ChatRoomStateResponseSchema = z.object({
  room: DirectoryChatRoomSchema,
  messages: z.array(ChatMessageSchema),
  canManage: z.boolean(),
  invitation: SessionInvitationSchema.nullable(),
});

export const TicketRequestSchema = z.object({
  serverId: z.string().trim().min(1).max(80).optional(),
  claims: z.record(z.unknown()).default({}),
});

export const TicketResponseSchema = z.object({
  ticket: z.string(),
  expiresAt: z.number().int().nonnegative(),
  keyId: z.string(),
});

export const StoragePutRequestSchema = z.object({
  value: z.record(z.unknown()),
  expectedRevision: z.number().int().nonnegative().optional(),
});

export const StorageDocumentSchema = z.object({
  collection: SlugSchema,
  key: z.string().min(1).max(80),
  value: z.record(z.unknown()),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const StorageCollectionResponseSchema = z.object({
  collection: SlugSchema,
  documents: z.array(StorageDocumentSchema),
});

export const LeaderboardSubmitSchema = z.object({
  accountId: z.string().uuid(),
  displayName: z.string().trim().min(1).max(32),
  score: z.number().finite(),
  metadata: z.record(z.unknown()).default({}),
});

export const LeaderboardEntrySchema = z.object({
  rank: z.number().int().positive(),
  accountId: z.string().uuid(),
  displayName: z.string(),
  score: z.number().finite(),
  metadata: z.record(z.unknown()),
  updatedAt: z.number().int().nonnegative(),
});

export const LeaderboardResponseSchema = z.object({
  gameId: SlugSchema,
  boardId: SlugSchema,
  entries: z.array(LeaderboardEntrySchema),
});

export type AccountRecord = z.infer<typeof AccountSchema>;
export type AuthSessionResponse = z.infer<typeof AuthResponseSchema>;
export type GameSummary = z.infer<typeof GameSummarySchema>;
export type CoreServerHeartbeat = z.infer<typeof CoreServerHeartbeatSchema>;
export type DirectoryServer = z.infer<typeof DirectoryServerSchema>;
export type DirectoryArena = z.infer<typeof DirectoryArenaSchema>;
export type DirectoryChatRoom = z.infer<typeof DirectoryChatRoomSchema>;
export type DirectoryResponse = z.infer<typeof DirectoryListResponseSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ChatRoomStateResponse = z.infer<typeof ChatRoomStateResponseSchema>;
export type TicketResponse = z.infer<typeof TicketResponseSchema>;
export type SessionInvitation = z.infer<typeof SessionInvitationSchema>;
export type StorageDocument = z.infer<typeof StorageDocumentSchema>;
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;
export type LeaderboardResponse = z.infer<typeof LeaderboardResponseSchema>;
