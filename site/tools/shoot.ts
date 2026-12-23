/**
 * Headless screenshots of the local preview (needs `bun run site:dev` running).
 *   bun site/tools/shoot.ts [width,height] [suffix] [page]
 * Output: .scratch/site-shots/<page>[-suffix].png
 */
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT = join(import.meta.dir, "..", "..", ".scratch", "site-shots");
const PAGES: Record<string, string> = {
  home: "/",
  rankings: "/rankings/",
  archive: "/archive/",
  rules: "/rules/",
  tech: "/tech/",
  "model-swe": "/models/devin-swe-2-1/",
  "model-claude": "/models/claude-opus-5-5/",
  "contest-d1": "/contests/noi2026-d1/",
  "contest-d2": "/contests/noi2026-d2/",
  downloads: "/downloads/",
};

const [size = "1440,1100", suffixArg, only] = process.argv.slice(2);
const suffix = suffixArg ? `-${suffixArg}` : "";
const profile = join(tmpdir(), `oiaic-shoot-${process.pid}`);
mkdirSync(OUT, { recursive: true });

for (const [name, path] of Object.entries(PAGES)) {
  if (only && name !== only) continue;
  const file = join(OUT, `${name}${suffix}.png`);
  const proc = Bun.spawn(
    [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--disable-extensions",
      "--force-prefers-reduced-motion",
      `--user-data-dir=${profile}`, "--force-device-scale-factor=1", `--window-size=${size}`,
      "--virtual-time-budget=8000", `--screenshot=${file}`, `http://localhost:4173${path}`],
    { stdout: "ignore", stderr: "ignore" },
  );
  const timer = setTimeout(() => proc.kill(), 25_000);
  await proc.exited;
  clearTimeout(timer);
  console.log(name, (await Bun.file(file).exists()) ? file : "FAILED");
}
rmSync(profile, { recursive: true, force: true });
process.exit(0);
