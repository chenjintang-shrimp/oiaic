/**
 * Transport layer for executing the OIAIC Linux judge kernel on:
 *   - `wsl://` or `wsl://<distro>` (Windows Subsystem for Linux 2)
 *   - `ssh://[user@]host[:port]`   (any SSH-reachable Linux machine)
 *   - `local://`                   (native Linux host)
 *
 * Contest testdata is synced once per content-hash into `~/.cache/oiaic-judge/`
 * via streaming `tar`, while per-run submission files are placed in a temporary
 * `/tmp/oiaic-judge-run-*` folder that is always cleaned up after execution.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { JudgeTargetSpec } from "./types.js";
import { JUDGE_RUNNER_PY } from "./runner-py.js";

export function parseJudgeTarget(
  raw: string,
  extra?: { sshKey?: string; cpuset?: string; remoteCacheDir?: string },
): JudgeTargetSpec {
  const trimmed = raw.trim();
  const base = {
    raw: trimmed,
    sshKey: extra?.sshKey,
    cpuset: extra?.cpuset,
    remoteCacheDir: extra?.remoteCacheDir ?? "~/.cache/oiaic-judge",
  };

  if (trimmed === "local" || trimmed.startsWith("local://")) {
    return { ...base, kind: "local" };
  }

  if (trimmed === "wsl" || trimmed.startsWith("wsl://")) {
    const distro = trimmed.startsWith("wsl://") ? trimmed.slice("wsl://".length).replace(/\/+$/, "") : "";
    return { ...base, kind: "wsl", distro: distro || undefined };
  }

  if (trimmed.startsWith("ssh://")) {
    const rest = trimmed.slice("ssh://".length).replace(/\/+$/, "");
    if (!rest) throw new Error(`invalid ssh target: ${raw}`);
    let user: string | undefined;
    let hostPort = rest;
    const atIdx = rest.indexOf("@");
    if (atIdx !== -1) {
      user = rest.slice(0, atIdx);
      hostPort = rest.slice(atIdx + 1);
    }
    let host = hostPort;
    let port: number | undefined;
    const colonIdx = hostPort.lastIndexOf(":");
    if (colonIdx !== -1 && /^\d+$/.test(hostPort.slice(colonIdx + 1))) {
      host = hostPort.slice(0, colonIdx);
      port = Number(hostPort.slice(colonIdx + 1));
    }
    if (!host) throw new Error(`invalid ssh host in target: ${raw}`);
    return { ...base, kind: "ssh", user, host, port };
  }

  // Shorthand: treat bare hostname/alias as ssh://<alias>
  return parseJudgeTarget(`ssh://${trimmed}`, extra);
}

function buildRemoteShellCmd(target: JudgeTargetSpec, bashScript: string): string[] {
  if (target.kind === "local") {
    return ["bash", "-lc", bashScript];
  }
  if (target.kind === "wsl") {
    const args = ["wsl.exe"];
    if (target.distro) args.push("-d", target.distro);
    args.push("--", "bash", "-lc", bashScript);
    return args;
  }
  const args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
  if (target.port) args.push("-p", String(target.port));
  if (target.sshKey) args.push("-i", target.sshKey);
  const dest = target.user ? `${target.user}@${target.host}` : target.host!;
  args.push(dest, `bash -lc ${shellQuote(bashScript)}`);
  return args;
}

function shellQuote(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

async function execRemote(
  target: JudgeTargetSpec,
  bashScript: string,
  options?: { stdin?: string | Uint8Array; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cmd = buildRemoteShellCmd(target, bashScript);
  const proc = Bun.spawn(cmd, {
    stdin: options?.stdin !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (options?.stdin !== undefined && proc.stdin) {
    proc.stdin.write(options.stdin);
    proc.stdin.end();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (options?.timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, options.timeoutMs);
  }

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);

  if (timedOut) {
    throw new Error(`remote command timed out after ${options?.timeoutMs}ms on ${target.raw}`);
  }
  return { exitCode, stdout, stderr };
}

/**
 * Compute a lightweight deterministic fingerprint of a local directory
 * (relative paths + file sizes + mtimes) for remote cache invalidation.
 */
export function computeDirectoryFingerprint(dir: string): string {
  const hash = createHash("sha256");
  const abs = resolve(dir);
  const walk = (cur: string, rel: string) => {
    for (const entry of readdirSync(cur).sort()) {
      if (entry.startsWith(".") || entry === "__MACOSX") continue;
      const full = join(cur, entry);
      const nextRel = rel ? `${rel}/${entry}` : entry;
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full, nextRel);
      } else if (st.isFile()) {
        hash.update(`${nextRel}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      }
    }
  };
  walk(abs, "");
  return hash.digest("hex").slice(0, 12);
}

/**
 * Stream a local directory to a remote directory using `tar -cf -` piped into
 * `wsl`/`ssh` `tar -xf -`. Works natively on Windows 10/11 (bsdtar) and Linux/macOS.
 */
async function streamDirectoryToRemote(
  target: JudgeTargetSpec,
  localDir: string,
  remoteDir: string,
): Promise<void> {
  const absLocal = resolve(localDir);
  if (!existsSync(absLocal)) {
    throw new Error(`local directory does not exist: ${absLocal}`);
  }

  const tarProc = Bun.spawn(["tar", "-cf", "-", "-C", absLocal, "."], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const remoteCmd = buildRemoteShellCmd(
    target,
    `mkdir -p ${shellQuote(remoteDir)} && tar -xf - -C ${shellQuote(remoteDir)}`,
  );
  const remoteProc = Bun.spawn(remoteCmd, {
    stdin: tarProc.stdout,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [tarStderr, remoteStderr, tarCode, remoteCode] = await Promise.all([
    new Response(tarProc.stderr).text(),
    new Response(remoteProc.stderr).text(),
    tarProc.exited,
    remoteProc.exited,
  ]);

  if (tarCode !== 0) {
    throw new Error(`local tar failed (code ${tarCode}): ${tarStderr.trim()}`);
  }
  if (remoteCode !== 0) {
    throw new Error(`remote tar extract failed on ${target.raw} (code ${remoteCode}): ${remoteStderr.trim()}`);
  }
}

export async function probeJudgeTarget(target: JudgeTargetSpec): Promise<{
  ok: boolean;
  python: string;
  gpp: string;
  uname: string;
}> {
  const res = await execRemote(
    target,
    `python3 --version && g++ --version | head -n 1 && uname -srm`,
    { timeoutMs: 15_000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `judge target ${target.raw} probe failed (code ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }
  const lines = res.stdout.trim().split(/\r?\n/);
  return {
    ok: true,
    python: lines[0] ?? "",
    gpp: lines[1] ?? "",
    uname: lines[2] ?? "",
  };
}

export async function executeRemoteJudgeJob(params: {
  target: JudgeTargetSpec;
  contestId: string;
  contestDir: string;
  submissionDir: string;
  manifest: unknown;
  onlyProblems?: string[];
  forceSyncData?: boolean;
  onProgress?: (msg: string) => void;
}): Promise<{ env: Record<string, unknown>; problems: unknown[] }> {
  const { target, contestId, contestDir, submissionDir, manifest, onlyProblems, forceSyncData, onProgress } = params;

  onProgress?.(`Probing judge target ${target.raw}...`);
  await probeJudgeTarget(target);

  const fingerprint = computeDirectoryFingerprint(contestDir);
  const cacheRoot = target.remoteCacheDir ?? "~/.cache/oiaic-judge";
  const homeRes = await execRemote(target, `printf %s ~`, { timeoutMs: 15_000 });
  if (homeRes.exitCode !== 0 || !homeRes.stdout.trim()) {
    throw new Error(`failed to resolve remote $HOME: ${homeRes.stderr}`);
  }
  const remoteHome = homeRes.stdout.trim().split(/\r?\n/).pop()!;
  const resolvedCacheRoot = cacheRoot.startsWith("~/")
    ? `${remoteHome}/${cacheRoot.slice(2)}`
    : cacheRoot === "~"
      ? remoteHome
      : cacheRoot;
  const resolvedContestCacheDir = `${resolvedCacheRoot}/${contestId}-${fingerprint}`;

  const checkCache = await execRemote(
    target,
    `test -f ${shellQuote(`${resolvedContestCacheDir}/.oiaic-synced`)} && echo HIT || echo MISS`,
    { timeoutMs: 15_000 },
  );

  if (forceSyncData || !checkCache.stdout.includes("HIT")) {
    onProgress?.(`Syncing contest data (${contestId}, hash ${fingerprint}) to ${target.raw}...`);
    const mkCacheRes = await execRemote(
      target,
      `mkdir -p ${shellQuote(resolvedContestCacheDir)}`,
      { timeoutMs: 15_000 },
    );
    if (mkCacheRes.exitCode !== 0) {
      throw new Error(`failed to create remote cache dir: ${mkCacheRes.stderr}`);
    }
    await streamDirectoryToRemote(target, contestDir, resolvedContestCacheDir);
    await execRemote(target, `touch ${shellQuote(`${resolvedContestCacheDir}/.oiaic-synced`)}`, {
      timeoutMs: 10_000,
    });
  } else {
    onProgress?.(`Using cached contest data on ${target.raw} (${contestId}-${fingerprint}).`);
  }

  // Create isolated per-run workspace on remote
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const remoteRunDir = `/tmp/oiaic-judge-run-${runId}`;
  const mkRes = await execRemote(
    target,
    `mkdir -p ${shellQuote(`${remoteRunDir}/sub`)}`,
    { timeoutMs: 15_000 },
  );
  if (mkRes.exitCode !== 0) {
    throw new Error(`failed to initialize remote run directory: ${mkRes.stderr}`);
  }

  try {
    onProgress?.(`Uploading submissions (${basename(submissionDir)})...`);
    await streamDirectoryToRemote(target, submissionDir, `${remoteRunDir}/sub`);

    // Write runner.py onto remote run directory
    const writeRunnerRes = await execRemote(
      target,
      `cat > ${shellQuote(`${remoteRunDir}/runner.py`)}`,
      { stdin: JUDGE_RUNNER_PY, timeoutMs: 15_000 },
    );
    if (writeRunnerRes.exitCode !== 0) {
      throw new Error(`failed to upload runner.py: ${writeRunnerRes.stderr}`);
    }

    const jobPayload = JSON.stringify({
      contestCacheDir: resolvedContestCacheDir,
      submissionDir: `${remoteRunDir}/sub`,
      cpuset: target.cpuset ?? null,
      manifest,
      onlyProblems: onlyProblems ?? [],
    });

    onProgress?.(`Running judge on ${target.raw}...`);
    const runRes = await execRemote(
      target,
      `python3 ${shellQuote(`${remoteRunDir}/runner.py`)}`,
      { stdin: jobPayload, timeoutMs: 30 * 60 * 1000 },
    );

    if (runRes.exitCode !== 0) {
      throw new Error(
        `remote judge runner failed (code ${runRes.exitCode}): ${runRes.stderr.trim() || runRes.stdout.trim()}`,
      );
    }

    const stdoutTrimmed = runRes.stdout.trim();
    const lastLine = stdoutTrimmed.split(/\r?\n/).pop() ?? "";
    try {
      return JSON.parse(lastLine) as { env: Record<string, unknown>; problems: unknown[] };
    } catch {
      throw new Error(`invalid JSON from remote judge runner:\n${stdoutTrimmed.slice(0, 1000)}`);
    }
  } finally {
    // Always remove temporary per-run workspace on remote
    await execRemote(target, `rm -rf ${shellQuote(remoteRunDir)}`, { timeoutMs: 10_000 }).catch(
      () => {},
    );
  }
}
