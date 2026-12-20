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

## Quick Start (Docker + PostgreSQL 17)
```bash
docker compose up --build
```
- Health: `http://localhost:8788/health`
- OpenAPI 3.1: `http://localhost:8788/openapi.json`
- JWKS: `http://localhost:8788/.well-known/jwks.json`

## Local Development
```bash
npm install
npm test
npm run typecheck
npm run lint
npm run dev
```
Set `DATABASE_URL=postgres://...` to use PostgreSQL; when omitted, `cli.ts` falls back to the in-memory store for quick local testing.
