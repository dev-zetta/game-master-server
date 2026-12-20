import { randomBytes } from "node:crypto";
import { loadConfiguredGamePlugins, parseServerAuthTokensJson } from "./game-config.ts";
import { createMwnetPlugin } from "./plugins/mwnet.ts";
import { openArcanumPlugin } from "./plugins/openarcanum.ts";
import { openNoxPlugin } from "./plugins/opennox.ts";
import { sbGamePlugin } from "./plugins/sbgame.ts";
import { PostgresMasterStore } from "./postgres-store.ts";
import { createMasterServer } from "./server.ts";
import { MemoryMasterStore } from "./store.ts";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number.parseInt(process.env.PORT ?? "8788", 10);
const databaseUrl = process.env.DATABASE_URL?.trim();
const serverAuthToken = process.env.SERVER_AUTH_TOKEN?.trim() || randomBytes(24).toString("hex");
const serverAuthTokens = parseServerAuthTokensJson(process.env.SERVER_AUTH_TOKENS_JSON);
const tokenIssuer = process.env.TOKEN_ISSUER?.trim() || "game-master-server";
const signingKeyPem = process.env.SIGNING_KEY_PEM?.trim() || undefined;
const trustProxy = process.env.TRUST_PROXY === "true" || process.env.TRUST_PROXY === "1";
const mwnetPlugin = createMwnetPlugin({
  publicOrigin: process.env.MWNET_PUBLIC_ORIGIN?.trim() || undefined,
  localTest: process.env.MWNET_LOCAL_TEST === "true" || process.env.MWNET_LOCAL_TEST === "1",
  probeBinaryPath: process.env.MWNET_PROBE_BIN?.trim() || undefined,
});

const extraGames = await loadConfiguredGamePlugins({
  gamesConfigPath: process.env.GAMES_CONFIG_PATH?.trim() || undefined,
  gamesJson: process.env.GAMES_JSON?.trim() || undefined,
});
const plugins = [sbGamePlugin, openArcanumPlugin, openNoxPlugin, mwnetPlugin, ...extraGames];

const store = databaseUrl ? new PostgresMasterStore(databaseUrl) : new MemoryMasterStore();

const server = await createMasterServer({
  store,
  plugins,
  serverAuthToken,
  serverAuthTokens,
  tokenIssuer,
  signingKeyPem,
  trustProxy,
  logger: true,
});

const address = await server.app.listen({ host, port });
server.app.log.info(
  {
    address,
    storage: databaseUrl ? "postgres" : "memory",
    games: plugins.map((p) => p.gameId),
    perGameTokens: serverAuthTokens ? Object.keys(serverAuthTokens) : [],
  },
  "Unified Game Master Server listening",
);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
