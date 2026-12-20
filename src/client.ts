import type {
  AccountRecord,
  AuthSessionResponse,
  ChatRoomStateResponse,
  CoreServerHeartbeat,
  DirectoryResponse,
  DirectoryServer,
  GameSummary,
  LeaderboardEntry,
  LeaderboardResponse,
  StorageDocument,
  TicketResponse,
} from "./schemas.ts";

export interface GameMasterClientOptions {
  readonly accessToken?: () => string | null;
  readonly fetchImplementation?: typeof fetch;
}

export interface DirectoryFilterParams {
  readonly arenaId?: string;
  readonly region?: string;
  readonly tag?: string;
  readonly hasSlots?: boolean;
  readonly protocolVersion?: number;
}

export class GameMasterClientError extends Error {
  public readonly status: number;
  public readonly code: string;

  public constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "GameMasterClientError";
    this.status = status;
    this.code = code;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function normalizeBaseUrl(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("GameMasterClient endpoint must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("GameMasterClient endpoint cannot contain embedded credentials");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error("remote GameMasterClient endpoint must use HTTPS");
  }
  if (!url.pathname.endsWith("/")) {
    url.pathname += "/";
  }
  return url;
}

function buildFilterSearch(filter?: DirectoryFilterParams): string {
  if (!filter) return "";
  const params = new URLSearchParams();
  if (filter.arenaId) params.set("arenaId", filter.arenaId);
  if (filter.region) params.set("region", filter.region);
  if (filter.tag) params.set("tag", filter.tag);
  if (filter.hasSlots !== undefined) params.set("hasSlots", String(filter.hasSlots));
  if (filter.protocolVersion !== undefined) {
    params.set("protocolVersion", String(filter.protocolVersion));
  }
  const query = params.toString();
  return query.length > 0 ? `?${query}` : "";
}

/**
 * Typed browser & Node.js SDK client for the Unified Multi-Game Master Server API.
 * Uses only standard `fetch` and `URL` (zero Node-specific runtime imports).
 */
export class GameMasterClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly getAccessToken: () => string | null;

  public constructor(endpoint: string, options: GameMasterClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(endpoint);
    this.fetchImpl =
      options.fetchImplementation ?? ((input, init) => globalThis.fetch(input, init));
    this.getAccessToken = options.accessToken ?? (() => null);
  }

  public async health(): Promise<{
    readonly status: string;
    readonly service: string;
    readonly games: readonly string[];
  }> {
    return this.request("GET", "health");
  }

  public async listGames(): Promise<{ readonly games: readonly GameSummary[] }> {
    return this.request("GET", "v1/games");
  }

  public async jwks(): Promise<{
    readonly keys: readonly {
      readonly kty: "OKP";
      readonly crv: "Ed25519";
      readonly alg: "EdDSA";
      readonly use: "sig";
      readonly kid: string;
      readonly x: string;
    }[];
  }> {
    return this.request("GET", ".well-known/jwks.json");
  }

  public async register(input: {
    readonly username: string;
    readonly password: string;
    readonly displayName: string;
  }): Promise<AuthSessionResponse> {
    return this.request("POST", "v1/auth/register", { body: input });
  }

  public async login(input: {
    readonly username: string;
    readonly password: string;
  }): Promise<AuthSessionResponse> {
    return this.request("POST", "v1/auth/login", { body: input });
  }

  public async refresh(refreshToken: string): Promise<AuthSessionResponse> {
    return this.request("POST", "v1/auth/refresh", { body: { refreshToken } });
  }

  public async me(): Promise<AccountRecord> {
    return this.request("GET", "v1/accounts/me", { auth: "player" });
  }

  public async updateMe(input: {
    readonly displayName: string;
    readonly revision: number;
  }): Promise<AccountRecord> {
    return this.request("PATCH", "v1/accounts/me", { auth: "player", body: input });
  }

  public async directory(
    gameId: string,
    filter?: DirectoryFilterParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DirectoryResponse> {
    return this.request(
      "GET",
      `v1/games/${encodeURIComponent(gameId)}/directory${buildFilterSearch(filter)}`,
      { signal: options?.signal },
    );
  }

  public async servers(
    gameId: string,
    filter?: DirectoryFilterParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly gameId: string; readonly servers: readonly DirectoryServer[] }> {
    return this.request(
      "GET",
      `v1/games/${encodeURIComponent(gameId)}/servers${buildFilterSearch(filter)}`,
      { signal: options?.signal },
    );
  }

  public async heartbeat(
    gameId: string,
    payload: CoreServerHeartbeat,
    serverToken: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly ok: true; readonly server: DirectoryServer }> {
    return this.request("POST", `v1/games/${encodeURIComponent(gameId)}/servers/heartbeat`, {
      bearerToken: serverToken,
      body: payload,
      signal: options?.signal,
    });
  }

  public async deregisterServer(
    gameId: string,
    serverId: string,
    serverToken: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    await this.request(
      "DELETE",
      `v1/games/${encodeURIComponent(gameId)}/servers/${encodeURIComponent(serverId)}`,
      { bearerToken: serverToken, expectNoContent: true, signal: options?.signal },
    );
  }

  public async mintTicket(
    gameId: string,
    input: { readonly serverId?: string; readonly claims?: Record<string, unknown> } = {},
  ): Promise<TicketResponse> {
    return this.request("POST", `v1/games/${encodeURIComponent(gameId)}/tickets`, {
      auth: "player",
      body: input,
    });
  }

  public async createChatRoom(
    gameId: string,
    input: {
      readonly arenaId: string;
      readonly arenaName?: string;
      readonly name: string;
      readonly capacity?: number;
    },
  ): Promise<ChatRoomStateResponse> {
    return this.request("POST", `v1/games/${encodeURIComponent(gameId)}/chat/rooms`, {
      auth: "player",
      body: input,
    });
  }

  public async joinChatRoom(gameId: string, roomId: string): Promise<ChatRoomStateResponse> {
    return this.request(
      "POST",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/join`,
      { auth: "player" },
    );
  }

  public async leaveChatRoom(gameId: string, roomId: string): Promise<void> {
    await this.request(
      "DELETE",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/members/me`,
      { auth: "player", expectNoContent: true },
    );
  }

  public async chatMessages(
    gameId: string,
    roomId: string,
    afterSequence = 0,
  ): Promise<ChatRoomStateResponse> {
    const seq = Number.isInteger(afterSequence) && afterSequence >= 0 ? afterSequence : 0;
    return this.request(
      "GET",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/messages?afterSequence=${seq}`,
      { auth: "player" },
    );
  }

  public async sendChatMessage(
    gameId: string,
    roomId: string,
    message: string,
  ): Promise<ChatRoomStateResponse> {
    return this.request(
      "POST",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/messages`,
      { auth: "player", body: { message } },
    );
  }

  public async setInvitation(
    gameId: string,
    roomId: string,
    serverId: string,
  ): Promise<ChatRoomStateResponse> {
    return this.request(
      "PUT",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/invitation`,
      { auth: "player", body: { serverId } },
    );
  }

  public async clearInvitation(gameId: string, roomId: string): Promise<ChatRoomStateResponse> {
    return this.request(
      "DELETE",
      `v1/games/${encodeURIComponent(gameId)}/chat/rooms/${encodeURIComponent(roomId)}/invitation`,
      { auth: "player" },
    );
  }

  public async getStorage(
    gameId: string,
    collection: string,
  ): Promise<{ readonly collection: string; readonly documents: readonly StorageDocument[] }> {
    return this.request(
      "GET",
      `v1/games/${encodeURIComponent(gameId)}/storage/${encodeURIComponent(collection)}`,
      { auth: "player" },
    );
  }

  public async putStorage(
    gameId: string,
    collection: string,
    key: string,
    input: { readonly value: Record<string, unknown>; readonly expectedRevision?: number },
  ): Promise<StorageDocument> {
    return this.request(
      "PUT",
      `v1/games/${encodeURIComponent(gameId)}/storage/${encodeURIComponent(collection)}/${encodeURIComponent(key)}`,
      { auth: "player", body: input },
    );
  }

  public async getLeaderboard(
    gameId: string,
    boardId: string,
    limit = 50,
  ): Promise<LeaderboardResponse> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 50;
    return this.request(
      "GET",
      `v1/games/${encodeURIComponent(gameId)}/leaderboards/${encodeURIComponent(boardId)}?limit=${safeLimit}`,
    );
  }

  public async submitLeaderboardScore(
    gameId: string,
    boardId: string,
    input: {
      readonly accountId: string;
      readonly displayName: string;
      readonly score: number;
      readonly metadata?: Record<string, unknown>;
    },
    serverToken: string,
  ): Promise<LeaderboardEntry> {
    return this.request(
      "POST",
      `v1/games/${encodeURIComponent(gameId)}/leaderboards/${encodeURIComponent(boardId)}/entries`,
      { bearerToken: serverToken, body: input },
    );
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      readonly auth?: "player";
      readonly bearerToken?: string;
      readonly body?: unknown;
      readonly expectNoContent?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "cache-control": "no-store",
    };
    if (options.bearerToken) {
      headers.authorization = `Bearer ${options.bearerToken}`;
    } else if (options.auth === "player") {
      const token = this.getAccessToken();
      if (!token) {
        throw new GameMasterClientError("Player access token is required", 401, "unauthorized");
      }
      headers.authorization = `Bearer ${token}`;
    }
    let bodyString: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyString = JSON.stringify(options.body);
    }
    const response = await this.fetchImpl(new URL(path, this.baseUrl), {
      method,
      headers,
      ...(bodyString !== undefined ? { body: bodyString } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      const code =
        payload &&
        typeof payload === "object" &&
        "code" in payload &&
        typeof payload.code === "string" &&
        payload.code.trim().length > 0
          ? payload.code.trim()
          : "master_server_request_failed";
      const message =
        payload &&
        typeof payload === "object" &&
        "message" in payload &&
        typeof payload.message === "string" &&
        payload.message.trim().length > 0
          ? payload.message.trim()
          : `${method} ${path} failed with HTTP ${response.status}`;
      throw new GameMasterClientError(message, response.status, code);
    }
    if (options.expectNoContent || response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return undefined as T;
    }
    return (await response.json()) as T;
  }
}
