# Production Deployment (NUC / VPS / playit Premium)

This directory contains a hardened Docker Compose stack for running the Unified Multi-Game Master Server (`postgres` + `master-server` + pinned `Caddy` TLS proxy) on a dedicated Linux host such as an Intel NUC or VPS.

## 1. Host Preparation (Ubuntu Server 24.04 / 26.04 LTS amd64)

Skip this step if Docker Engine, Compose, and Tailscale are already installed on your host.

```bash
bash deploy/setup-host.sh --dry-run
sudo bash deploy/setup-host.sh
sudo tailscale up
tailscale ip -4
```

## 2. Configure Environment

Create a root-owned environment file with strong secrets:

```bash
sudo install -m 0600 deploy/.env.example /etc/game-master-server.env
sudoedit /etc/game-master-server.env
```

Set at minimum:
- `MASTER_HOST`: your public hostname (no scheme or path, e.g. `master.example.com`)
- `POSTGRES_PASSWORD`: strong random password
- `SERVER_AUTH_TOKEN` and `SERVER_AUTH_TOKENS_JSON`: per-game bearer tokens for `sbgame`, `openarcanum`, `opennox`, etc. (MWNet uses self-signed Ed25519 keys and does not need a shared token)
- `SIGNING_KEY_PEM`: persistent Ed25519 private key so player JWTs and `/.well-known/jwks.json` remain valid across restarts

## 3. Start the Stack

### Direct public ports (VPS with ports 80/443 reachable)

```bash
sudo docker compose -p game-master-server \
  --env-file /etc/game-master-server.env \
  -f deploy/compose.prod.yml up --build -d
```

### Home NUC behind CGNAT with playit Premium

Run the playit agent in its own Compose project (if not already running):

```bash
sudo install -d -m 0700 /etc/playit
sudo install -m 0600 deploy/playit.env.example /etc/playit/agent.env
sudoedit /etc/playit/agent.env
sudo docker compose -p playit-agent -f deploy/compose.playit-agent.yml up -d
```

Then start the master server with the loopback-only Caddy overlay (`127.0.0.1:80` / `127.0.0.1:443`):

```bash
sudo docker compose -p game-master-server \
  --env-file /etc/game-master-server.env \
  -f deploy/compose.prod.yml \
  -f deploy/compose.playit.yml up --build -d
```

## 4. Game Client / Server Endpoints

- **Unified API base:** `https://<MASTER_HOST>`
- **JWKS:** `https://<MASTER_HOST>/.well-known/jwks.json`
- **OpenAPI 3.1:** `https://<MASTER_HOST>/openapi.json`
- **MWNet (TES3MP) `Discovery/directoryUrl`:** `https://<MASTER_HOST>/v1/games/mwnet/discovery`

## 5. Backups (PostgreSQL)

```bash
sudo docker compose -p game-master-server -f deploy/compose.prod.yml \
  exec -T postgres pg_dump -U master -d game_master > game-master-backup.sql
```
