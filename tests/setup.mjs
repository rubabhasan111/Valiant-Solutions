// A throwaway database, and the app's own files, for the tests.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import EmbeddedPostgres from "embedded-postgres";

// Lets Node load the app's own files, which import each other as "@/lib/...".
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier.startsWith("@/") ? pathToFileURL(path.resolve(`${specifier.slice(2)}.ts`)).href : specifier, context),
});

// Sets DATABASE_URL. Returns how to stop it.
export async function startDatabase(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "halfshaft-test-"));
  const server = new EmbeddedPostgres({
    databaseDir: path.join(dir, "db"), user: "postgres", password: "local", port,
    persistent: true, // Deleted below, once it has shut down.
    initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {},
  });
  await server.initialise();
  await server.start();
  process.env.DATABASE_URL = `postgres://postgres:local@localhost:${port}/postgres`;
  return async () => {
    // On Windows the package kills Postgres outright, which can leave a worker holding the port.
    if (process.platform === "win32") {
      const pgCtl = path.resolve("node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe");
      execFileSync(pgCtl, ["stop", "-D", path.join(dir, "db"), "-m", "fast", "-w", "-t", "20"], { stdio: "ignore" });
      server.process = undefined;
    } else await server.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
}
