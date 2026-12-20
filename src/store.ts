import { randomUUID } from "node:crypto";
import type {
  AccountRecord,
  ChatMessage,
  CoreServerHeartbeat,
  DirectoryArena,
  DirectoryChatRoom,
  DirectoryServer,
  LeaderboardEntry,
  SessionInvitation,
  StorageDocument,
} from "./schemas.ts";

export class MasterStoreError extends Error {
  public constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RegisteredGameRecord {
  readonly gameId: string;
  readonly displayName: string;
  readonly protocolVersions: readonly number[];
  readonly capabilities: readonly string[];
}

export interface ServerFilter {
  readonly arenaId?: string;
  readonly region?: string;
  readonly hasSlots?: boolean;
  readonly tag?: string;
  readonly protocolVersion?: number;
}

export interface ChatRoomSnapshot {
  readonly room: DirectoryChatRoom;
  readonly messages: readonly ChatMessage[];
  readonly ownerId: string;
  readonly invitation: SessionInvitation | null;
}

export interface MasterStore {
  init(): Promise<void>;
  close(): Promise<void>;

  upsertGame(game: RegisteredGameRecord): Promise<void>;
  listGames(): Promise<readonly RegisteredGameRecord[]>;

  createAccount(input: {
    readonly username: string;
    readonly displayName: string;
    readonly passwordHash: string;
  }): Promise<AccountRecord>;
  findAccountByUsername(
    username: string,
  ): Promise<{ readonly account: AccountRecord; readonly passwordHash: string } | null>;
  findAccountById(accountId: string): Promise<AccountRecord | null>;
  updateAccountDisplayName(
    accountId: string,
    displayName: string,
    expectedRevision: number,
  ): Promise<AccountRecord>;

  upsertServer(
    gameId: string,
    heartbeat: CoreServerHeartbeat,
    nowMs: number,
    ttlMs: number,
  ): Promise<DirectoryServer>;
  deleteServer(gameId: string, serverId: string): Promise<boolean>;
  listActiveServers(
    gameId: string,
    nowMs: number,
    filter?: ServerFilter,
  ): Promise<readonly DirectoryServer[]>;
  getActiveServer(gameId: string, serverId: string, nowMs: number): Promise<DirectoryServer | null>;

  createChatRoom(input: {
    readonly gameId: string;
    readonly arenaId: string;
    readonly arenaName: string;
    readonly name: string;
    readonly ownerId: string;
    readonly ownerName: string;
    readonly capacity: number;
    readonly nowMs: number;
  }): Promise<ChatRoomSnapshot>;
  listChatRooms(gameId: string, arenaId?: string): Promise<readonly DirectoryChatRoom[]>;
  joinChatRoom(gameId: string, roomId: string, accountId: string): Promise<ChatRoomSnapshot>;
  leaveChatRoom(gameId: string, roomId: string, accountId: string): Promise<void>;
  getChatRoom(
    gameId: string,
    roomId: string,
    accountId: string,
    afterSequence?: number,
  ): Promise<ChatRoomSnapshot>;
  postChatMessage(input: {
    readonly gameId: string;
    readonly roomId: string;
    readonly senderId: string;
    readonly senderName: string;
    readonly message: string;
    readonly nowMs: number;
  }): Promise<ChatRoomSnapshot>;
  setChatRoomInvitation(
    gameId: string,
    roomId: string,
    ownerId: string,
    invitation: SessionInvitation | null,
    nowMs: number,
  ): Promise<ChatRoomSnapshot>;

  listStorageDocuments(
    accountId: string,
    gameId: string,
    collection: string,
  ): Promise<readonly StorageDocument[]>;
  putStorageDocument(input: {
    readonly accountId: string;
    readonly gameId: string;
    readonly collection: string;
    readonly key: string;
    readonly value: Record<string, unknown>;
    readonly expectedRevision?: number;
    readonly nowMs: number;
  }): Promise<StorageDocument>;

  submitLeaderboardScore(input: {
    readonly gameId: string;
    readonly boardId: string;
    readonly accountId: string;
    readonly displayName: string;
    readonly score: number;
    readonly metadata: Record<string, unknown>;
    readonly nowMs: number;
  }): Promise<LeaderboardEntry>;
  listLeaderboard(
    gameId: string,
    boardId: string,
    limit: number,
  ): Promise<readonly LeaderboardEntry[]>;
}

export function deriveArenas(
  servers: readonly DirectoryServer[],
  chatRooms: readonly DirectoryChatRoom[],
): readonly DirectoryArena[] {
  const byId = new Map<string, DirectoryArena>();
  for (const server of servers) {
    const existing = byId.get(server.arenaId);
    if (!existing || server.updatedAt > existing.updatedAt) {
      byId.set(server.arenaId, {
        id: server.arenaId,
        name: server.arenaName,
        updatedAt: server.updatedAt,
      });
    }
  }
  for (const room of chatRooms) {
    const existing = byId.get(room.arenaId);
    if (!existing || room.updatedAt > existing.updatedAt) {
      byId.set(room.arenaId, {
        id: room.arenaId,
        name: room.arenaName,
        updatedAt: room.updatedAt,
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

interface InternalAccount {
  account: AccountRecord;
  passwordHash: string;
}

interface InternalServer {
  server: DirectoryServer;
  expiresAt: number;
}

interface InternalChatRoom {
  id: string;
  gameId: string;
  arenaId: string;
  arenaName: string;
  name: string;
  ownerId: string;
  ownerName: string;
  capacity: number;
  members: Set<string>;
  messages: ChatMessage[];
  nextSequence: number;
  invitation: SessionInvitation | null;
  updatedAt: number;
}

/** Deterministic in-memory MasterStore for unit tests and zero-dependency local runs. */
export class MemoryMasterStore implements MasterStore {
  private readonly games = new Map<string, RegisteredGameRecord>();
  private readonly accountsById = new Map<string, InternalAccount>();
  private readonly accountIdByUsernameLower = new Map<string, string>();
  private readonly servers = new Map<string, InternalServer>();
  private readonly chatRooms = new Map<string, InternalChatRoom>();
  private readonly storage = new Map<string, StorageDocument>();
  private readonly leaderboards = new Map<
    string,
    Map<
      string,
      {
        accountId: string;
        displayName: string;
        score: number;
        metadata: Record<string, unknown>;
        updatedAt: number;
      }
    >
  >();

  public async init(): Promise<void> {}
  public async close(): Promise<void> {}

  public async upsertGame(game: RegisteredGameRecord): Promise<void> {
    this.games.set(game.gameId, game);
  }

  public async listGames(): Promise<readonly RegisteredGameRecord[]> {
    return [...this.games.values()].sort((a, b) => a.gameId.localeCompare(b.gameId));
  }

  public async createAccount(input: {
    readonly username: string;
    readonly displayName: string;
    readonly passwordHash: string;
  }): Promise<AccountRecord> {
    const lower = input.username.toLowerCase();
    if (this.accountIdByUsernameLower.has(lower)) {
      throw new MasterStoreError("username_exists", 409, "Username is already registered");
    }
    const now = Date.now();
    const account: AccountRecord = {
      id: randomUUID(),
      username: input.username,
      displayName: input.displayName,
      roles: ["player"],
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.accountsById.set(account.id, { account, passwordHash: input.passwordHash });
    this.accountIdByUsernameLower.set(lower, account.id);
    return account;
  }

  public async findAccountByUsername(
    username: string,
  ): Promise<{ readonly account: AccountRecord; readonly passwordHash: string } | null> {
    const id = this.accountIdByUsernameLower.get(username.toLowerCase());
    if (!id) return null;
    const found = this.accountsById.get(id);
    return found ? { account: found.account, passwordHash: found.passwordHash } : null;
  }

  public async findAccountById(accountId: string): Promise<AccountRecord | null> {
    return this.accountsById.get(accountId)?.account ?? null;
  }

  public async updateAccountDisplayName(
    accountId: string,
    displayName: string,
    expectedRevision: number,
  ): Promise<AccountRecord> {
    const found = this.accountsById.get(accountId);
    if (!found) throw new MasterStoreError("account_not_found", 404, "Account not found");
    if (found.account.revision !== expectedRevision) {
      throw new MasterStoreError("revision_conflict", 409, "Account revision conflict");
    }
    found.account = {
      ...found.account,
      displayName,
      revision: found.account.revision + 1,
      updatedAt: Date.now(),
    };
    return found.account;
  }

  public async upsertServer(
    gameId: string,
    heartbeat: CoreServerHeartbeat,
    nowMs: number,
    ttlMs: number,
  ): Promise<DirectoryServer> {
    const server: DirectoryServer = {
      gameId,
      id: heartbeat.id,
      arenaId: heartbeat.arenaId,
      arenaName: heartbeat.arenaName,
      name: heartbeat.name,
      region: heartbeat.region,
      endpoint: heartbeat.endpoint,
      transport: heartbeat.transport,
      gameVersion: heartbeat.gameVersion,
      protocolVersion: heartbeat.protocolVersion,
      players: heartbeat.players,
      bots: heartbeat.bots,
      capacity: heartbeat.capacity,
      state: heartbeat.state,
      privateSession: heartbeat.privateSession,
      ticketsRequired: heartbeat.ticketsRequired,
      tags: [...heartbeat.tags],
      metadata: { ...heartbeat.metadata },
      updatedAt: nowMs,
    };
    this.servers.set(`${gameId}:${heartbeat.id}`, { server, expiresAt: nowMs + ttlMs });
    return server;
  }

  public async deleteServer(gameId: string, serverId: string): Promise<boolean> {
    return this.servers.delete(`${gameId}:${serverId}`);
  }

  public async listActiveServers(
    gameId: string,
    nowMs: number,
    filter?: ServerFilter,
  ): Promise<readonly DirectoryServer[]> {
    const results: DirectoryServer[] = [];
    for (const [key, entry] of this.servers) {
      if (entry.expiresAt <= nowMs) {
        this.servers.delete(key);
        continue;
      }
      const s = entry.server;
      if (s.gameId !== gameId) continue;
      if (filter?.arenaId && s.arenaId !== filter.arenaId) continue;
      if (filter?.region && s.region !== filter.region) continue;
      if (filter?.hasSlots && s.players + s.bots >= s.capacity) continue;
      if (filter?.tag && !s.tags.includes(filter.tag)) continue;
      if (filter?.protocolVersion !== undefined && s.protocolVersion !== filter.protocolVersion) {
        continue;
      }
      results.push(s);
    }
    return results.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  public async getActiveServer(
    gameId: string,
    serverId: string,
    nowMs: number,
  ): Promise<DirectoryServer | null> {
    const key = `${gameId}:${serverId}`;
    const entry = this.servers.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.servers.delete(key);
      return null;
    }
    return entry.server;
  }

  private toChatSnapshot(room: InternalChatRoom, afterSequence?: number): ChatRoomSnapshot {
    const messages =
      afterSequence === undefined
        ? room.messages.slice(-100)
        : room.messages.filter((m) => m.sequence > afterSequence).slice(-100);
    return {
      room: {
        id: room.id,
        gameId: room.gameId,
        arenaId: room.arenaId,
        arenaName: room.arenaName,
        name: room.name,
        ownerName: room.ownerName,
        participants: room.members.size,
        capacity: room.capacity,
        updatedAt: room.updatedAt,
      },
      messages,
      ownerId: room.ownerId,
      invitation: room.invitation,
    };
  }

  public async createChatRoom(input: {
    readonly gameId: string;
    readonly arenaId: string;
    readonly arenaName: string;
    readonly name: string;
    readonly ownerId: string;
    readonly ownerName: string;
    readonly capacity: number;
    readonly nowMs: number;
  }): Promise<ChatRoomSnapshot> {
    for (const existing of this.chatRooms.values()) {
      if (
        existing.gameId === input.gameId &&
        existing.arenaId === input.arenaId &&
        existing.name.toLowerCase() === input.name.toLowerCase()
      ) {
        throw new MasterStoreError(
          "chat_room_name_exists",
          409,
          "A chat room with this name already exists in this arena",
        );
      }
    }
    const room: InternalChatRoom = {
      id: randomUUID(),
      gameId: input.gameId,
      arenaId: input.arenaId,
      arenaName: input.arenaName,
      name: input.name,
      ownerId: input.ownerId,
      ownerName: input.ownerName,
      capacity: input.capacity,
      members: new Set([input.ownerId]),
      messages: [],
      nextSequence: 1,
      invitation: null,
      updatedAt: input.nowMs,
    };
    this.chatRooms.set(room.id, room);
    return this.toChatSnapshot(room);
  }

  public async listChatRooms(
    gameId: string,
    arenaId?: string,
  ): Promise<readonly DirectoryChatRoom[]> {
    const rooms: DirectoryChatRoom[] = [];
    for (const room of this.chatRooms.values()) {
      if (room.gameId !== gameId) continue;
      if (arenaId && room.arenaId !== arenaId) continue;
      rooms.push(this.toChatSnapshot(room).room);
    }
    return rooms.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public async joinChatRoom(
    gameId: string,
    roomId: string,
    accountId: string,
  ): Promise<ChatRoomSnapshot> {
    const room = this.chatRooms.get(roomId);
    if (!room || room.gameId !== gameId) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    if (!room.members.has(accountId)) {
      if (room.members.size >= room.capacity) {
        throw new MasterStoreError("chat_room_full", 409, "Chat room is full");
      }
      room.members.add(accountId);
      room.updatedAt = Date.now();
    }
    return this.toChatSnapshot(room);
  }

  public async leaveChatRoom(gameId: string, roomId: string, accountId: string): Promise<void> {
    const room = this.chatRooms.get(roomId);
    if (!room || room.gameId !== gameId) return;
    room.members.delete(accountId);
    if (room.members.size === 0) {
      this.chatRooms.delete(roomId);
    } else {
      room.updatedAt = Date.now();
    }
  }

  public async getChatRoom(
    gameId: string,
    roomId: string,
    accountId: string,
    afterSequence?: number,
  ): Promise<ChatRoomSnapshot> {
    const room = this.chatRooms.get(roomId);
    if (!room || room.gameId !== gameId) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    if (!room.members.has(accountId)) {
      throw new MasterStoreError("chat_membership_required", 403, "Join the chat room first");
    }
    return this.toChatSnapshot(room, afterSequence);
  }

  public async postChatMessage(input: {
    readonly gameId: string;
    readonly roomId: string;
    readonly senderId: string;
    readonly senderName: string;
    readonly message: string;
    readonly nowMs: number;
  }): Promise<ChatRoomSnapshot> {
    const room = this.chatRooms.get(input.roomId);
    if (!room || room.gameId !== input.gameId) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    if (!room.members.has(input.senderId)) {
      throw new MasterStoreError("chat_membership_required", 403, "Join the chat room first");
    }
    room.messages.push({
      sequence: room.nextSequence++,
      senderId: input.senderId,
      senderName: input.senderName,
      message: input.message,
      sentAt: input.nowMs,
    });
    if (room.messages.length > 200) {
      room.messages.splice(0, room.messages.length - 200);
    }
    room.updatedAt = input.nowMs;
    return this.toChatSnapshot(room);
  }

  public async setChatRoomInvitation(
    gameId: string,
    roomId: string,
    ownerId: string,
    invitation: SessionInvitation | null,
    nowMs: number,
  ): Promise<ChatRoomSnapshot> {
    const room = this.chatRooms.get(roomId);
    if (!room || room.gameId !== gameId) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    if (room.ownerId !== ownerId) {
      throw new MasterStoreError(
        "chat_owner_required",
        403,
        "Only the room owner can manage invitations",
      );
    }
    room.invitation = invitation;
    room.updatedAt = nowMs;
    return this.toChatSnapshot(room);
  }

  public async listStorageDocuments(
    accountId: string,
    gameId: string,
    collection: string,
  ): Promise<readonly StorageDocument[]> {
    const prefix = `${accountId}:${gameId}:${collection}:`;
    const docs: StorageDocument[] = [];
    for (const [k, doc] of this.storage) {
      if (k.startsWith(prefix)) docs.push(doc);
    }
    return docs.sort((a, b) => a.key.localeCompare(b.key));
  }

  public async putStorageDocument(input: {
    readonly accountId: string;
    readonly gameId: string;
    readonly collection: string;
    readonly key: string;
    readonly value: Record<string, unknown>;
    readonly expectedRevision?: number;
    readonly nowMs: number;
  }): Promise<StorageDocument> {
    const storageKey = `${input.accountId}:${input.gameId}:${input.collection}:${input.key}`;
    const existing = this.storage.get(storageKey);
    if (input.expectedRevision !== undefined) {
      const currentRevision = existing?.revision ?? -1;
      if (currentRevision !== input.expectedRevision) {
        throw new MasterStoreError("revision_conflict", 409, "Storage document revision conflict");
      }
    }
    const next: StorageDocument = {
      collection: input.collection,
      key: input.key,
      value: { ...input.value },
      revision: existing ? existing.revision + 1 : 0,
      updatedAt: input.nowMs,
    };
    this.storage.set(storageKey, next);
    return next;
  }

  public async submitLeaderboardScore(input: {
    readonly gameId: string;
    readonly boardId: string;
    readonly accountId: string;
    readonly displayName: string;
    readonly score: number;
    readonly metadata: Record<string, unknown>;
    readonly nowMs: number;
  }): Promise<LeaderboardEntry> {
    const boardKey = `${input.gameId}:${input.boardId}`;
    let board = this.leaderboards.get(boardKey);
    if (!board) {
      board = new Map();
      this.leaderboards.set(boardKey, board);
    }
    const existing = board.get(input.accountId);
    if (!existing || input.score > existing.score) {
      board.set(input.accountId, {
        accountId: input.accountId,
        displayName: input.displayName,
        score: input.score,
        metadata: { ...input.metadata },
        updatedAt: input.nowMs,
      });
    }
    const ranked = await this.listLeaderboard(input.gameId, input.boardId, 10_000);
    const entry = ranked.find((item) => item.accountId === input.accountId);
    if (!entry) throw new MasterStoreError("leaderboard_error", 500, "Score submission failed");
    return entry;
  }

  public async listLeaderboard(
    gameId: string,
    boardId: string,
    limit: number,
  ): Promise<readonly LeaderboardEntry[]> {
    const board = this.leaderboards.get(`${gameId}:${boardId}`);
    if (!board) return [];
    return [...board.values()]
      .sort((a, b) => b.score - a.score || a.updatedAt - b.updatedAt)
      .slice(0, limit)
      .map((entry, idx) => ({
        rank: idx + 1,
        ...entry,
      }));
  }
}
