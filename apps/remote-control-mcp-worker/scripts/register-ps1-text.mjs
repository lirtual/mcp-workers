import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    // Cloudflare resolves this built-in at deployment time. Plain Node tests
    // need only the base class so modules can be imported without emulating RPC.
    if (url === "cloudflare:workers") {
      return {
        format: "module",
        source: "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        shortCircuit: true,
      };
    }
    if (!url.endsWith(".ps1")) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    return {
      format: "module",
      source: `export default ${JSON.stringify(source)};\n`,
      shortCircuit: true,
    };
  },
});
