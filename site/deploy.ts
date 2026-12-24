/**
 * Deploy the live Bun + SQLite OIAIC site to HK (ssh alias `hk`).
 *   bun site/deploy.ts            -> deploy code + public + data.yaml (preserves remote oiaic.db if present)
 *   bun site/deploy.ts --with-db  -> also overwrite remote /srv/oiaic/oiaic.db with local site/oiaic.db
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOST = process.env.OIAIC_HOST ?? "hk";
const APP_DIR = "/srv/oiaic";
const ROOT = import.meta.dir;
const tgz = join(tmpdir(), "oiaic-app.tgz");
const withDb = process.argv.includes("--with-db");

async function run(cmd: string[]) {
  console.log("$", cmd.join(" "));
  const p = Bun.spawn(cmd, { stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`${cmd[0]} exited with ${code}`);
}

const files = ["types.ts", "db.ts", "render.ts", "app.ts", "server.ts", "public"];
if (withDb) {
  // Flush WAL into oiaic.db before archiving so the single file has all rows
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(ROOT, "oiaic.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  files.push("oiaic.db");
}

await run(["tar", "-czf", tgz, "-C", ROOT, ...files]);
await run(["scp", "-q", tgz, `${HOST}:/tmp/oiaic-app.tgz`]);
await run([
  "scp", "-q",
  join(ROOT, "server", "oiaic.nginx.conf"),
  join(ROOT, "server", "setup-app.sh"),
  `${HOST}:/tmp/`,
]);
await run([
  "ssh", HOST,
  [
    "set -e",
    `mkdir -p ${APP_DIR}`,
    `tar -xzf /tmp/oiaic-app.tgz -C ${APP_DIR} --no-same-owner`,
    "rm -f /tmp/oiaic-app.tgz",
    "sed -i 's/\\r$//' /tmp/setup-app.sh /tmp/oiaic.nginx.conf",
    "bash /tmp/setup-app.sh",
  ].join(" && "),
]);

console.log(`[oiaic-site] deployed live Bun+SQLite app to ${HOST}:${APP_DIR}`);
process.exit(0);
