import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type {
  AccountRecord,
  ChatMessage,
  CoreServerHeartbeat,
  DirectoryChatRoom,
  DirectoryServer,
  LeaderboardEntry,
  SessionInvitation,
  StorageDocument,
} from "./schemas.ts";
import {
  type ChatRoomSnapshot,
  type MasterStore,
  MasterStoreError,
  type RegisteredGameRecord,
  type ServerFilter,
} from "./store.ts";

function toEpochMs(value: Date | string | number): number {
  if (typeof value === "number") return value;
  return new Date(value).getTime();
}

function mapAccountRow(row: {
  id: string;
  username: string;
  display_name: string;
  roles: string[];
  revision: number;
  created_at: Date | string;
  updated_at: Date | string;
}): AccountRecord {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    roles: row.roles,
    revision: row.revision,
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
  };
}

function mapServerRow(row: {
  game_id: string;
  server_id: string;
  arena_id: string;
  arena_name: string;
  name: string;
  region: string;
  endpoint: string;
  transport: DirectoryServer["transport"];
  game_version: string;
  protocol_version: number;
  players: number;
  bots: number;
  capacity: number;
  state: DirectoryServer["state"];
  private_session: boolean;
  tickets_required: boolean;
  tags: string[];
  metadata: Record<string, unknown>;
  updated_at: Date | string;
}): DirectoryServer {
  return {
    gameId: row.game_id,
    id: row.server_id,
    arenaId: row.arena_id,
    arenaName: row.arena_name,
    name: row.name,
    region: row.region,
    endpoint: row.endpoint,
    transport: row.transport,
    gameVersion: row.game_version,
    protocolVersion: row.protocol_version,
    players: row.players,
    bots: row.bots,
    capacity: row.capacity,
    state: row.state,
    privateSession: row.private_session,
    ticketsRequired: row.tickets_required,
    tags: row.tags,
    metadata: row.metadata ?? {},
    updatedAt: toEpochMs(row.updated_at),
  };
}

/** PostgreSQL-backed MasterStore with automatic initial schema migration. */
export class PostgresMasterStore implements MasterStore {
  private readonly pool: Pool;
  private readonly migrationsDir: string;

  public constructor(connectionString: string, migrationsDir?: string) {
    this.pool = new Pool({ connectionString });
    this.migrationsDir =
      migrationsDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
  }

  public async init(): Promise<void> {
    const lockClient = await this.pool.connect();
    try {
      // Serialize concurrent multi-instance startup migrations using a Postgres advisory lock.
      await lockClient.query("SELECT pg_advisory_lock(8788001)");
      await lockClient.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`,
      );
      const entries = await readdir(this.migrationsDir);
      const migrationFiles = entries.filter((name) => name.endsWith(".sql")).sort();
      const appliedRes = await lockClient.query<{ version: string }>(
        "SELECT version FROM schema_migrations",
      );
      const applied = new Set(appliedRes.rows.map((r) => r.version));

      for (const file of migrationFiles) {
        if (applied.has(file)) continue;
        const sql = await readFile(path.join(this.migrationsDir, file), "utf8");
        try {
          await lockClient.query("BEGIN");
          await lockClient.query(sql);
          await lockClient.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
          await lockClient.query("COMMIT");
        } catch (error) {
          await lockClient.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(8788001)").catch(() => undefined);
      lockClient.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }

  public async upsertGame(game: RegisteredGameRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO games (game_id, display_name, protocol_versions, capabilities)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (game_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         protocol_versions = EXCLUDED.protocol_versions,
         capabilities = EXCLUDED.capabilities,
         updated_at = NOW()`,
      [game.gameId, game.displayName, [...game.protocolVersions], [...game.capabilities]],
    );
  }

  public async listGames(): Promise<readonly RegisteredGameRecord[]> {
    const res = await this.pool.query<{
      game_id: string;
      display_name: string;
      protocol_versions: number[];
      capabilities: string[];
    }>(
      "SELECT game_id, display_name, protocol_versions, capabilities FROM games ORDER BY game_id ASC",
    );
    return res.rows.map((r) => ({
      gameId: r.game_id,
      displayName: r.display_name,
      protocolVersions: r.protocol_versions,
      capabilities: r.capabilities,
    }));
  }

  public async createAccount(input: {
    readonly username: string;
    readonly displayName: string;
    readonly passwordHash: string;
  }): Promise<AccountRecord> {
    const id = randomUUID();
    try {
      const res = await this.pool.query(
        `INSERT INTO accounts (id, username, username_lower, display_name, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, username, display_name, roles, revision, created_at, updated_at`,
        [id, input.username, input.username.toLowerCase(), input.displayName, input.passwordHash],
      );
      const row = res.rows[0];
      if (!row) throw new MasterStoreError("account_create_failed", 500, "Account creation failed");
      return mapAccountRow(row);
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === "23505") {
        throw new MasterStoreError("username_exists", 409, "Username is already registered");
      }
      throw error;
    }
  }

  public async findAccountByUsername(
    username: string,
  ): Promise<{ readonly account: AccountRecord; readonly passwordHash: string } | null> {
    const res = await this.pool.query(
      `SELECT id, username, display_name, password_hash, roles, revision, created_at, updated_at
       FROM accounts WHERE username_lower = $1`,
      [username.toLowerCase()],
    );
    const row = res.rows[0];
    if (!row) return null;
    return { account: mapAccountRow(row), passwordHash: row.password_hash };
  }

  public async findAccountById(accountId: string): Promise<AccountRecord | null> {
    const res = await this.pool.query(
      `SELECT id, username, display_name, roles, revision, created_at, updated_at
       FROM accounts WHERE id = $1`,
      [accountId],
    );
    const row = res.rows[0];
    return row ? mapAccountRow(row) : null;
  }

  public async updateAccountDisplayName(
    accountId: string,
    displayName: string,
    expectedRevision: number,
  ): Promise<AccountRecord> {
    const res = await this.pool.query(
      `UPDATE accounts
       SET display_name = $2, revision = revision + 1, updated_at = NOW()
       WHERE id = $1 AND revision = $3
       RETURNING id, username, display_name, roles, revision, created_at, updated_at`,
      [accountId, displayName, expectedRevision],
    );
    if (res.rows[0]) return mapAccountRow(res.rows[0]);
    const exists = await this.findAccountById(accountId);
    if (!exists) throw new MasterStoreError("account_not_found", 404, "Account not found");
    throw new MasterStoreError("revision_conflict", 409, "Account revision conflict");
  }

  public async upsertServer(
    gameId: string,
    heartbeat: CoreServerHeartbeat,
    nowMs: number,
    ttlMs: number,
  ): Promise<DirectoryServer> {
    const now = new Date(nowMs);
    const expires = new Date(nowMs + ttlMs);
    const res = await this.pool.query(
      `INSERT INTO game_servers (
         game_id, server_id, arena_id, arena_name, name, region, endpoint, transport,
         game_version, protocol_version, players, bots, capacity, state,
         private_session, tickets_required, tags, metadata, updated_at, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (game_id, server_id) DO UPDATE SET
         arena_id = EXCLUDED.arena_id,
         arena_name = EXCLUDED.arena_name,
         name = EXCLUDED.name,
         region = EXCLUDED.region,
         endpoint = EXCLUDED.endpoint,
         transport = EXCLUDED.transport,
         game_version = EXCLUDED.game_version,
         protocol_version = EXCLUDED.protocol_version,
         players = EXCLUDED.players,
         bots = EXCLUDED.bots,
         capacity = EXCLUDED.capacity,
         state = EXCLUDED.state,
         private_session = EXCLUDED.private_session,
         tickets_required = EXCLUDED.tickets_required,
         tags = EXCLUDED.tags,
         metadata = EXCLUDED.metadata,
         updated_at = EXCLUDED.updated_at,
         expires_at = EXCLUDED.expires_at
       RETURNING *`,
      [
        gameId,
        heartbeat.id,
        heartbeat.arenaId,
        heartbeat.arenaName,
        heartbeat.name,
        heartbeat.region,
        heartbeat.endpoint,
        heartbeat.transport,
        heartbeat.gameVersion,
        heartbeat.protocolVersion,
        heartbeat.players,
        heartbeat.bots,
        heartbeat.capacity,
        heartbeat.state,
        heartbeat.privateSession,
        heartbeat.ticketsRequired,
        [...heartbeat.tags],
        JSON.stringify(heartbeat.metadata),
        now,
        expires,
      ],
    );
    return mapServerRow(res.rows[0]);
  }

  public async deleteServer(gameId: string, serverId: string): Promise<boolean> {
    const res = await this.pool.query(
      "DELETE FROM game_servers WHERE game_id = $1 AND server_id = $2",
      [gameId, serverId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async listActiveServers(
    gameId: string,
    nowMs: number,
    filter?: ServerFilter,
  ): Promise<readonly DirectoryServer[]> {
    const conditions = ["game_id = $1", "expires_at > $2"];
    const params: unknown[] = [gameId, new Date(nowMs)];
    if (filter?.arenaId) {
      params.push(filter.arenaId);
      conditions.push(`arena_id = $${params.length}`);
    }
    if (filter?.region) {
      params.push(filter.region);
      conditions.push(`region = $${params.length}`);
    }
    if (filter?.hasSlots) {
      conditions.push("(players + bots) < capacity");
    }
    if (filter?.tag) {
      params.push(filter.tag);
      conditions.push(`$${params.length} = ANY(tags)`);
    }
    if (filter?.protocolVersion !== undefined) {
      params.push(filter.protocolVersion);
      conditions.push(`protocol_version = $${params.length}`);
    }
    const res = await this.pool.query(
      `SELECT * FROM game_servers WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC, server_id ASC`,
      params,
    );
    return res.rows.map(mapServerRow);
  }

  public async getActiveServer(
    gameId: string,
    serverId: string,
    nowMs: number,
  ): Promise<DirectoryServer | null> {
    const res = await this.pool.query(
      "SELECT * FROM game_servers WHERE game_id = $1 AND server_id = $2 AND expires_at > $3",
      [gameId, serverId, new Date(nowMs)],
    );
    return res.rows[0] ? mapServerRow(res.rows[0]) : null;
  }

  private async loadChatSnapshot(
    roomId: string,
    afterSequence?: number,
  ): Promise<ChatRoomSnapshot> {
    const roomRes = await this.pool.query(
      `SELECT r.*, (SELECT COUNT(*)::INT FROM chat_room_members m WHERE m.room_id = r.id) AS participants
       FROM chat_rooms r WHERE r.id = $1`,
      [roomId],
    );
    const row = roomRes.rows[0];
    if (!row) throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    const msgRes =
      afterSequence === undefined
        ? await this.pool.query(
            `SELECT sequence, sender_id, sender_name, message, sent_at
             FROM (SELECT * FROM chat_messages WHERE room_id = $1 ORDER BY sequence DESC LIMIT 100) sub
             ORDER BY sequence ASC`,
            [roomId],
          )
        : await this.pool.query(
            `SELECT sequence, sender_id, sender_name, message, sent_at
             FROM chat_messages WHERE room_id = $1 AND sequence > $2
             ORDER BY sequence ASC LIMIT 100`,
            [roomId, afterSequence],
          );
    const messages: ChatMessage[] = msgRes.rows.map((m) => ({
      sequence: m.sequence,
      senderId: m.sender_id,
      senderName: m.sender_name,
      message: m.message,
      sentAt: toEpochMs(m.sent_at),
    }));
    return {
      room: {
        id: row.id,
        gameId: row.game_id,
        arenaId: row.arena_id,
        arenaName: row.arena_name,
        name: row.name,
        ownerName: row.owner_name,
        participants: Math.max(1, Number(row.participants)),
        capacity: row.capacity,
        updatedAt: toEpochMs(row.updated_at),
      },
      messages,
      ownerId: row.owner_id,
      invitation: row.invitation ?? null,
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
    const dup = await this.pool.query(
      "SELECT 1 FROM chat_rooms WHERE game_id = $1 AND arena_id = $2 AND LOWER(name) = LOWER($3)",
      [input.gameId, input.arenaId, input.name],
    );
    if (dup.rowCount && dup.rowCount > 0) {
      throw new MasterStoreError(
        "chat_room_name_exists",
        409,
        "A chat room with this name already exists in this arena",
      );
    }
    const id = randomUUID();
    const now = new Date(input.nowMs);
    await this.pool.query(
      `INSERT INTO chat_rooms (id, game_id, arena_id, arena_name, name, owner_id, owner_name, capacity, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
      [
        id,
        input.gameId,
        input.arenaId,
        input.arenaName,
        input.name,
        input.ownerId,
        input.ownerName,
        input.capacity,
        now,
      ],
    );
    await this.pool.query(
      "INSERT INTO chat_room_members (room_id, account_id, joined_at) VALUES ($1, $2, $3)",
      [id, input.ownerId, now],
    );
    return this.loadChatSnapshot(id);
  }

  public async listChatRooms(
    gameId: string,
    arenaId?: string,
  ): Promise<readonly DirectoryChatRoom[]> {
    const params: unknown[] = [gameId];
    let where = "r.game_id = $1";
    if (arenaId) {
      params.push(arenaId);
      where += ` AND r.arena_id = $${params.length}`;
    }
    const res = await this.pool.query(
      `SELECT r.*, COUNT(m.account_id)::INT AS participants
       FROM chat_rooms r
       JOIN chat_room_members m ON m.room_id = r.id
       WHERE ${where}
       GROUP BY r.id
       ORDER BY r.updated_at DESC`,
      params,
    );
    return res.rows.map((row) => ({
      id: row.id,
      gameId: row.game_id,
      arenaId: row.arena_id,
      arenaName: row.arena_name,
      name: row.name,
      ownerName: row.owner_name,
      participants: Number(row.participants),
      capacity: row.capacity,
      updatedAt: toEpochMs(row.updated_at),
    }));
  }

  public async joinChatRoom(
    gameId: string,
    roomId: string,
    accountId: string,
  ): Promise<ChatRoomSnapshot> {
    const roomRes = await this.pool.query(
      "SELECT capacity FROM chat_rooms WHERE id = $1 AND game_id = $2",
      [roomId, gameId],
    );
    if (!roomRes.rows[0]) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    const memberCheck = await this.pool.query(
      "SELECT 1 FROM chat_room_members WHERE room_id = $1 AND account_id = $2",
      [roomId, accountId],
    );
    if (!memberCheck.rowCount) {
      const countRes = await this.pool.query<{ count: number }>(
        "SELECT COUNT(*)::INT AS count FROM chat_room_members WHERE room_id = $1",
        [roomId],
      );
      if ((countRes.rows[0]?.count ?? 0) >= roomRes.rows[0].capacity) {
        throw new MasterStoreError("chat_room_full", 409, "Chat room is full");
      }
      await this.pool.query(
        "INSERT INTO chat_room_members (room_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [roomId, accountId],
      );
      await this.pool.query("UPDATE chat_rooms SET updated_at = NOW() WHERE id = $1", [roomId]);
    }
    return this.loadChatSnapshot(roomId);
  }

  public async leaveChatRoom(gameId: string, roomId: string, accountId: string): Promise<void> {
    const roomRes = await this.pool.query(
      "SELECT id FROM chat_rooms WHERE id = $1 AND game_id = $2",
      [roomId, gameId],
    );
    if (!roomRes.rows[0]) return;
    await this.pool.query("DELETE FROM chat_room_members WHERE room_id = $1 AND account_id = $2", [
      roomId,
      accountId,
    ]);
    const remaining = await this.pool.query<{ count: number }>(
      "SELECT COUNT(*)::INT AS count FROM chat_room_members WHERE room_id = $1",
      [roomId],
    );
    if ((remaining.rows[0]?.count ?? 0) === 0) {
      await this.pool.query("DELETE FROM chat_rooms WHERE id = $1", [roomId]);
    }
  }

  public async getChatRoom(
    gameId: string,
    roomId: string,
    accountId: string,
    afterSequence?: number,
  ): Promise<ChatRoomSnapshot> {
    const roomRes = await this.pool.query(
      "SELECT id FROM chat_rooms WHERE id = $1 AND game_id = $2",
      [roomId, gameId],
    );
    if (!roomRes.rows[0]) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    const member = await this.pool.query(
      "SELECT 1 FROM chat_room_members WHERE room_id = $1 AND account_id = $2",
      [roomId, accountId],
    );
    if (!member.rowCount) {
      throw new MasterStoreError("chat_membership_required", 403, "Join the chat room first");
    }
    return this.loadChatSnapshot(roomId, afterSequence);
  }

  public async postChatMessage(input: {
    readonly gameId: string;
    readonly roomId: string;
    readonly senderId: string;
    readonly senderName: string;
    readonly message: string;
    readonly nowMs: number;
  }): Promise<ChatRoomSnapshot> {
    await this.getChatRoom(input.gameId, input.roomId, input.senderId);
    const now = new Date(input.nowMs);
    await this.pool.query(
      `INSERT INTO chat_messages (room_id, sequence, sender_id, sender_name, message, sent_at)
       VALUES (
         $1,
         COALESCE((SELECT MAX(sequence) FROM chat_messages WHERE room_id = $1), 0) + 1,
         $2, $3, $4, $5
       )`,
      [input.roomId, input.senderId, input.senderName, input.message, now],
    );
    await this.pool.query("UPDATE chat_rooms SET updated_at = $2 WHERE id = $1", [
      input.roomId,
      now,
    ]);
    return this.loadChatSnapshot(input.roomId);
  }

  public async setChatRoomInvitation(
    gameId: string,
    roomId: string,
    ownerId: string,
    invitation: SessionInvitation | null,
    nowMs: number,
  ): Promise<ChatRoomSnapshot> {
    const roomRes = await this.pool.query(
      "SELECT owner_id FROM chat_rooms WHERE id = $1 AND game_id = $2",
      [roomId, gameId],
    );
    if (!roomRes.rows[0]) {
      throw new MasterStoreError("chat_room_not_found", 404, "Chat room not found");
    }
    if (roomRes.rows[0].owner_id !== ownerId) {
      throw new MasterStoreError(
        "chat_owner_required",
        403,
        "Only the room owner can manage invitations",
      );
    }
    await this.pool.query("UPDATE chat_rooms SET invitation = $2, updated_at = $3 WHERE id = $1", [
      roomId,
      invitation ? JSON.stringify(invitation) : null,
      new Date(nowMs),
    ]);
    return this.loadChatSnapshot(roomId);
  }

  public async listStorageDocuments(
    accountId: string,
    gameId: string,
    collection: string,
  ): Promise<readonly StorageDocument[]> {
    const res = await this.pool.query(
      `SELECT collection, doc_key, value, revision, updated_at
       FROM player_storage
       WHERE account_id = $1 AND game_id = $2 AND collection = $3
       ORDER BY doc_key ASC`,
      [accountId, gameId, collection],
    );
    return res.rows.map((r) => ({
      collection: r.collection,
      key: r.doc_key,
      value: r.value,
      revision: r.revision,
      updatedAt: toEpochMs(r.updated_at),
    }));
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
    const now = new Date(input.nowMs);
    if (input.expectedRevision !== undefined) {
      const res = await this.pool.query(
        `UPDATE player_storage
         SET value = $5, revision = revision + 1, updated_at = $6
         WHERE account_id = $1 AND game_id = $2 AND collection = $3 AND doc_key = $4 AND revision = $7
         RETURNING collection, doc_key, value, revision, updated_at`,
        [
          input.accountId,
          input.gameId,
          input.collection,
          input.key,
          JSON.stringify(input.value),
          now,
          input.expectedRevision,
        ],
      );
      if (res.rows[0]) {
        const r = res.rows[0];
        return {
          collection: r.collection,
          key: r.doc_key,
          value: r.value,
          revision: r.revision,
          updatedAt: toEpochMs(r.updated_at),
        };
      }
      throw new MasterStoreError("revision_conflict", 409, "Storage document revision conflict");
    }
    const res = await this.pool.query(
      `INSERT INTO player_storage (account_id, game_id, collection, doc_key, value, revision, updated_at)
       VALUES ($1, $2, $3, $4, $5, 0, $6)
       ON CONFLICT (account_id, game_id, collection, doc_key) DO UPDATE SET
         value = EXCLUDED.value,
         revision = player_storage.revision + 1,
         updated_at = EXCLUDED.updated_at
       RETURNING collection, doc_key, value, revision, updated_at`,
      [
        input.accountId,
        input.gameId,
        input.collection,
        input.key,
        JSON.stringify(input.value),
        now,
      ],
    );
    const r = res.rows[0];
    return {
      collection: r.collection,
      key: r.doc_key,
      value: r.value,
      revision: r.revision,
      updatedAt: toEpochMs(r.updated_at),
    };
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
    const now = new Date(input.nowMs);
    await this.pool.query(
      `INSERT INTO leaderboard_entries (game_id, board_id, account_id, display_name, score, metadata, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (game_id, board_id, account_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         score = GREATEST(leaderboard_entries.score, EXCLUDED.score),
         metadata = CASE WHEN EXCLUDED.score > leaderboard_entries.score THEN EXCLUDED.metadata ELSE leaderboard_entries.metadata END,
         updated_at = CASE WHEN EXCLUDED.score > leaderboard_entries.score THEN EXCLUDED.updated_at ELSE leaderboard_entries.updated_at END`,
      [
        input.gameId,
        input.boardId,
        input.accountId,
        input.displayName,
        input.score,
        JSON.stringify(input.metadata),
        now,
      ],
    );
    const res = await this.pool.query(
      `SELECT rank, account_id, display_name, score, metadata, updated_at FROM (
         SELECT account_id, display_name, score, metadata, updated_at,
                ROW_NUMBER() OVER (ORDER BY score DESC, updated_at ASC)::INT AS rank
         FROM leaderboard_entries
         WHERE game_id = $1 AND board_id = $2
       ) ranked WHERE account_id = $3`,
      [input.gameId, input.boardId, input.accountId],
    );
    const r = res.rows[0];
    return {
      rank: r.rank,
      accountId: r.account_id,
      displayName: r.display_name,
      score: Number(r.score),
      metadata: r.metadata ?? {},
      updatedAt: toEpochMs(r.updated_at),
    };
  }

  public async listLeaderboard(
    gameId: string,
    boardId: string,
    limit: number,
  ): Promise<readonly LeaderboardEntry[]> {
    const res = await this.pool.query(
      `SELECT ROW_NUMBER() OVER (ORDER BY score DESC, updated_at ASC)::INT AS rank,
              account_id, display_name, score, metadata, updated_at
       FROM leaderboard_entries
       WHERE game_id = $1 AND board_id = $2
       ORDER BY score DESC, updated_at ASC
       LIMIT $3`,
      [gameId, boardId, limit],
    );
    return res.rows.map((r) => ({
      rank: r.rank,
      accountId: r.account_id,
      displayName: r.display_name,
      score: Number(r.score),
      metadata: r.metadata ?? {},
      updatedAt: toEpochMs(r.updated_at),
    }));
  }
}
