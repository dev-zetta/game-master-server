import { randomBytes } from "node:crypto";
import { sbGamePlugin } from "./plugins/sbgame.ts";
import { PostgresMasterStore } from "./postgres-store.ts";
import { createMasterServer } from "./server.ts";
import { MemoryMasterStore } from "./store.ts";

const host = process.env.HOST ?? "0.0.0.0";
const port = Number.parseInt(process.env.PORT ?? "8788", 10);
const databaseUrl = process.env.DATABASE_URL?.trim();
const serverAuthToken = process.env.SERVER_AUTH_TOKEN?.trim() || randomBytes(24).toString("hex");
const tokenIssuer = process.env.TOKEN_ISSUER?.trim() || "game-master-server";
const signingKeyPem = process.env.SIGNING_KEY_PEM?.trim() || undefined;

const store = databaseUrl ? new PostgresMasterStore(databaseUrl) : new MemoryMasterStore();

const server = await createMasterServer({
  store,
  plugins: [sbGamePlugin],
  serverAuthToken,
  tokenIssuer,
  signingKeyPem,
  logger: true,
});

const address = await server.app.listen({ host, port });
server.app.log.info(
  {
    address,
    storage: databaseUrl ? "postgres" : "memory",
    games: [sbGamePlugin.gameId],
  },
  "Unified Game Master Server listening",
);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
