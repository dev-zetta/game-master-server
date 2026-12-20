import { writeFile } from "node:fs/promises";
import path from "node:path";
import { mwnetPlugin } from "./plugins/mwnet.ts";
import { openArcanumPlugin } from "./plugins/openarcanum.ts";
import { openNoxPlugin } from "./plugins/opennox.ts";
import { sbGamePlugin } from "./plugins/sbgame.ts";
import { createMasterServer } from "./server.ts";

const server = await createMasterServer({
  plugins: [sbGamePlugin, openArcanumPlugin, openNoxPlugin, mwnetPlugin],
  serverAuthToken: "openapi-export-placeholder",
});
try {
  const spec = server.app.swagger();
  const outPath = path.resolve(process.cwd(), "openapi.json");
  await writeFile(outPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  process.stdout.write(`Exported OpenAPI 3.1 spec to ${outPath}\n`);
} finally {
  await server.close();
}
