-- Unified Multi-Game Master Server — PostgreSQL 17 Initial Schema

CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  username_lower TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  roles TEXT[] NOT NULL DEFAULT ARRAY['player']::TEXT[],
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS games (
  game_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  protocol_versions INTEGER[] NOT NULL DEFAULT ARRAY[1]::INTEGER[],
  capabilities TEXT[] NOT NULL DEFAULT ARRAY['directory', 'chat', 'storage', 'leaderboards']::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS game_servers (
  game_id TEXT NOT NULL REFERENCES games(game_id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  arena_id TEXT NOT NULL,
  arena_name TEXT NOT NULL,
  name TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'global',
  endpoint TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'websocket',
  game_version TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  players INTEGER NOT NULL CHECK (players >= 0),
  bots INTEGER NOT NULL DEFAULT 0 CHECK (bots >= 0),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND players + bots <= capacity),
  state TEXT NOT NULL,
  private_session BOOLEAN NOT NULL DEFAULT FALSE,
  tickets_required BOOLEAN NOT NULL DEFAULT FALSE,
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (game_id, server_id)
);

CREATE INDEX IF NOT EXISTS idx_game_servers_active
  ON game_servers (game_id, expires_at DESC, arena_id);

CREATE TABLE IF NOT EXISTS chat_rooms (
  id UUID PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(game_id) ON DELETE CASCADE,
  arena_id TEXT NOT NULL,
  arena_name TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  owner_name TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 2 AND capacity <= 64),
  invitation JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_rooms_game_arena
  ON chat_rooms (game_id, arena_id);

CREATE TABLE IF NOT EXISTS chat_room_members (
  room_id UUID NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, account_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  room_id UUID NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  sender_id UUID NOT NULL,
  sender_name TEXT NOT NULL,
  message TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, sequence)
);

CREATE TABLE IF NOT EXISTS player_storage (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL REFERENCES games(game_id) ON DELETE CASCADE,
  collection TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  value JSONB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, game_id, collection, doc_key)
);

CREATE TABLE IF NOT EXISTS leaderboard_entries (
  game_id TEXT NOT NULL REFERENCES games(game_id) ON DELETE CASCADE,
  board_id TEXT NOT NULL,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, board_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_leaderboard_rank
  ON leaderboard_entries (game_id, board_id, score DESC, updated_at ASC);
