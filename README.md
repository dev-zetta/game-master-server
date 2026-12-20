# Unified Multi-Game Master Server

Game-agnostic master server built on **Fastify 5 + Zod + OpenAPI 3.1 + PostgreSQL 17**, designed to host multiple games under one unified API while keeping game-specific rules isolated in plugins.

## Features
- **Cross-Game Identity & Ed25519 JWKS** (`/v1/auth/register`, `/v1/auth/login`, `/v1/accounts/me`, `/.well-known/jwks.json`)
- **Offline-Verifiable Join Tickets** (`POST /v1/games/:gameId/tickets`)
- **Per-Game Server Directory & TTL Heartbeats** (`GET /v1/games/:gameId/directory`, `POST /v1/games/:gameId/servers/heartbeat`, `DELETE /v1/games/:gameId/servers/:serverId`) with per-game Zod `metadata` validation
- **Per-Game Arena Chat Rooms & Session Invitations** (`/v1/games/:gameId/chat/rooms/*`)
- **Per-Game Player KV Storage** (optimistic concurrency via `expectedRevision`) & **Authoritative Leaderboards**
- **Live OpenAPI 3.1 Spec** (`GET /openapi.json` or `npm run openapi:export`)
- **SBGame Plugin** (`src/plugins/sbgame.ts`) with Speed Busters metadata validation and backward-compatible `/v1/servers` + `/v1/servers/heartbeat` aliases
- **OpenArcanum Plugin** (`src/plugins/openarcanum.ts`) with Socket.IO endpoint support and Arcanum co-op/dedicated metadata validation
- **OpenNox Plugin** (`src/plugins/opennox.ts`) with UDP endpoint support and OpenNox map/mode/Noxworld coordinate metadata validation
- **MWNet (TES3MP) Plugin** (`src/plugins/mwnet.ts`) with Ed25519 challenge-signed Public Discovery API v1 routes under `/v1/games/mwnet/discovery/*`, optional reachability probing (`MWNET_PROBE_BIN`), and unified `/v1/games/mwnet/directory` projection

## Quick Start (Docker + PostgreSQL 17)
```bash
docker compose up --build
```
- Health: `http://localhost:8788/health`
- OpenAPI 3.1: `http://localhost:8788/openapi.json`
- JWKS: `http://localhost:8788/.well-known/jwks.json`

## Production Deployment (NUC / VPS / playit Premium)
See [`deploy/README.md`](deploy/README.md) for the hardened production Compose stack (`deploy/compose.prod.yml`, pinned Caddy TLS proxy, internal-only Postgres, `deploy/compose.playit.yml` loopback overlay, and `deploy/setup-host.sh` Ubuntu 24.04/26.04 bootstrap).

## Local Development
```bash
npm install
npm test
npm run typecheck
npm run lint
npm run dev
```
Set `DATABASE_URL=postgres://...` to use PostgreSQL (migrations in `migrations/*.sql` run automatically on startup and are tracked in `schema_migrations`); when omitted, `cli.ts` falls back to the in-memory store for quick local testing.

## Multi-Game Configuration & Per-Game Server Tokens
Register additional games without writing plugin code using `GAMES_JSON` or `GAMES_CONFIG_PATH`:
```bash
GAMES_JSON='[{"gameId":"my-game","displayName":"My Other Game","protocolVersions":[1]}]' \
SERVER_AUTH_TOKENS_JSON='{"sbgame":"sbgame-secret-token-16ch","my-game":"mygame-secret-token-16ch"}' \
npm run start
```
When a game has an entry in `SERVER_AUTH_TOKENS_JSON`, its dedicated servers must authenticate with that game-specific bearer token (preventing cross-game server spoofing).

## TypeScript SDK (`@zetta/game-master-server/client`)
Zero Node-only dependencies (works in browsers, Electron, and Node.js):
```ts
import { GameMasterClient } from "@zetta/game-master-server/client";

let accessToken: string | null = null;
const master = new GameMasterClient("https://master.example.com", {
  accessToken: () => accessToken,
});

const session = await master.login({ username: "racer", password: "..." });
accessToken = session.accessToken;
const directory = await master.directory("sbgame", { hasSlots: true });
const { ticket } = await master.mintTicket("sbgame", { serverId: directory.servers[0]?.id });
```

## Multi-Language SDK Generation (OpenAPI 3.1)
Export `openapi.json` (`npm run openapi:export`) and generate typed clients for any engine/language:
- **TypeScript**: `npx openapi-typescript openapi.json -o master-api.d.ts`
- **C++ / C# (Unity) / GDScript / Rust**: `openapi-generator-cli generate -i openapi.json -g <generator> -o ./sdk`
