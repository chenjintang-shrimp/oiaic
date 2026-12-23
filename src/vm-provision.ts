/**
 * VMware Workstation CLI (`vmrun`) discovery & automated seat VM provisioning.
 *
 * Workflow when creating a seat from a mother VM:
 *   1. Parse the mother `.vmx` and (for linked clones) resolve a clean snapshot.
 *   2. Run `vmrun -T ws clone <mother.vmx> <dest.vmx> linked|full [-snapshot=...] -cloneName=...`.
 *   3. Create an isolated host submission folder for the contestant.
 *   4. Parse and rewrite the cloned `.vmx`:
 *      - `displayName` -> `OIAIC - <contestantId>`
 *      - `sharedFolder0.*` -> isolated submission folder (`guestName = contestantId`),
 *        stripping any leftover `sharedFolderN.*` from the mother VM
 *      - `RemoteDisplay.vnc.*` -> dedicated non-colliding port + password,
 *        clearing any stale `RemoteDisplay.vnc.key` hash
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { VmxDocument, type VmxSummary } from "./vmx.js";

export type VmrunExecutor = (args: string[], timeoutMs?: number) => Promise<string>;
export type CloneMode = "linked" | "full";

export interface MotherVmInfo {
  vmxPath: string;
  displayName: string;
  guestOS?: string;
  numvcpus?: number;
  memsizeMb?: number;
  snapshots: string[];
  vnc: {
    enabled: boolean;
    ip?: string;
    port?: number;
    hasPassword: boolean;
  };
  sharedFolders: VmxSummary["sharedFolders"];
}

export interface ProvisionSeatOptions {
  /** Absolute or relative path to the mother `.vmx` file. */
  motherVmxPath: string;
  /** Contestant / seat ID (used for displayName, folder name, and HGFS guestName). */
  contestantId: string;
  /** Clone mode: "linked" (fast COW, requires snapshot) or "full" (default "linked"). */
  cloneMode?: CloneMode;
  /** Snapshot name on the mother VM; auto-selected when omitted for linked clones. */
  snapshot?: string;
  /** Root directory under which `<contestantId>/<contestantId>.vmx` will be cloned. */
  destRootDir?: string;
  /** Host submission folder mounted into `/mnt/hgfs/<contestantId>`. */
  submissionDir?: string;
  /** Optional host problems/samples directory mounted read-only into `/mnt/hgfs/problems`. */
  problemsDir?: string;
  /** Dedicated VNC port (auto-allocated from 5901+ avoiding `usedPorts` if omitted). */
  vncPort?: number;
  /** VNC bind IP (default "127.0.0.1"). */
  vncHost?: string;
  /** VNC password (defaults to mother `.vmx` password or "noipwins"). */
  vncPassword?: string;
  /** Already-assigned VNC ports to avoid when auto-allocating. */
  usedPorts?: Iterable<number>;
  /** Overwrite an existing cloned seat directory if present (default false). */
  overwrite?: boolean;
  /** Set VMDK disks to `independent-nonpersistent` COW mode (default true). */
  nonPersistent?: boolean;
  /** Optional vmrun executor override (tests / custom path). */
  execVmrun?: VmrunExecutor;
}

export interface ProvisionedSeat {
  contestantId: string;
  vmxPath: string;
  submissionDir: string;
  problemsDir?: string;
  motherVmxPath: string;
  cloneMode: CloneMode;
  snapshot?: string;
  nonPersistent: boolean;
  rfb: {
    host: string;
    port: number;
    password: string;
  };
  summary: VmxSummary;
}

export const DEFAULT_VM_SEARCH_DIRS = [
  process.env.OIAIC_VM_ROOT || "D:\\VMs",
];

const VMRUN_CANDIDATES = [
  process.env.VMRUN_PATH,
  "D:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe",
  "C:\\Program Files (x86)\\VMware\\VMware Workstation\\vmrun.exe",
  "C:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe",
].filter((p): p is string => Boolean(p));

export function resolveVmrunBinary(): string {
  for (const candidate of VMRUN_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return "vmrun";
}

export function createDefaultVmrunExecutor(binary = resolveVmrunBinary()): VmrunExecutor {
  return (args: string[], timeoutMs = 180_000) =>
    new Promise((resolvePromise, reject) => {
      execFile(
        binary,
        ["-T", "ws", ...args],
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(
              new Error(`vmrun ${args[0]} failed: ${err.message}\n${stdout}${stderr}`.trim()),
            );
            return;
          }
          resolvePromise(stdout);
        },
      );
    });
}

export async function listVmSnapshots(
  vmxPath: string,
  execVmrun: VmrunExecutor = createDefaultVmrunExecutor(),
): Promise<string[]> {
  const out = await execVmrun(["listSnapshots", vmxPath], 30_000);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("Total"));
}

function findVmxFiles(rootDir: string, maxDepth = 3): string[] {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Skip our own cloned seat staging folder when discovering mother VMs.
        if (entry.name.toLowerCase() === "oiaic-seats") continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".vmx")) {
        found.push(full);
      }
    }
  };
  walk(rootDir, 0);
  return found.sort();
}

/**
 * Scan one or more host directories for candidate mother `.vmx` files, parse
 * each `.vmx`, and query its VMware snapshots via `vmrun listSnapshots`.
 */
export async function discoverMotherVms(options: {
  searchDirs?: string[];
  execVmrun?: VmrunExecutor;
  includeSnapshots?: boolean;
} = {}): Promise<MotherVmInfo[]> {
  const dirs = options.searchDirs?.length ? options.searchDirs : DEFAULT_VM_SEARCH_DIRS;
  const execVmrun = options.execVmrun ?? createDefaultVmrunExecutor();
  const includeSnapshots = options.includeSnapshots !== false;

  const vmxPaths = new Set<string>();
  for (const dir of dirs) {
    for (const p of findVmxFiles(dir)) {
      vmxPaths.add(resolve(p));
    }
  }

  const results: MotherVmInfo[] = [];
  for (const vmxPath of vmxPaths) {
    try {
      const doc = VmxDocument.fromFile(vmxPath);
      const summary = doc.inspect();
      let snapshots: string[] = [];
      if (includeSnapshots) {
        try {
          snapshots = await listVmSnapshots(vmxPath, execVmrun);
        } catch {
          snapshots = [];
        }
      }
      results.push({
        vmxPath,
        displayName: summary.displayName ?? vmxPath,
        guestOS: summary.guestOS,
        numvcpus: summary.numvcpus,
        memsizeMb: summary.memsizeMb,
        snapshots,
        vnc: {
          enabled: summary.vnc.enabled,
          ip: summary.vnc.ip,
          port: summary.vnc.port,
          hasPassword: summary.vnc.hasPassword,
        },
        sharedFolders: summary.sharedFolders,
      });
    } catch {
      // Skip unreadable/corrupt .vmx files cleanly.
    }
  }
  return results;
}

export function allocateVncPort(usedPorts: Iterable<number>, startPort = 5901): number {
  const taken = new Set<number>(usedPorts);
  let port = startPort;
  while (taken.has(port) && port < 65535) {
    port++;
  }
  if (port >= 65535) throw new Error("no free VNC port available");
  return port;
}

function sanitizeIdForPath(id: string): string {
  const cleaned = id.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  if (!cleaned) throw new Error("contestantId must contain valid filename characters");
  return cleaned;
}

/**
 * Clone a mother VM using VMware CLI Tools (`vmrun clone`), create an isolated
 * submission folder, and rewrite the clone's `.vmx` shared folder + VNC settings.
 */
export async function cloneAndProvisionSeat(
  options: ProvisionSeatOptions,
): Promise<ProvisionedSeat> {
  const execVmrun = options.execVmrun ?? createDefaultVmrunExecutor();
  const motherVmxPath = resolve(options.motherVmxPath);
  if (!existsSync(motherVmxPath)) {
    throw new Error(`mother .vmx not found: ${motherVmxPath}`);
  }

  const contestantId = options.contestantId.trim();
  if (!contestantId) throw new Error("contestantId is required");
  const safeName = sanitizeIdForPath(contestantId);

  const motherDoc = VmxDocument.fromFile(motherVmxPath);
  const motherSummary = motherDoc.inspect();

  const cloneMode: CloneMode = options.cloneMode ?? "linked";
  let snapshot = options.snapshot?.trim() || undefined;
  if (cloneMode === "linked" && !snapshot) {
    const snapshots = await listVmSnapshots(motherVmxPath, execVmrun);
    if (snapshots.length === 0) {
      throw new Error(
        `linked clone requires a snapshot on mother VM (${motherVmxPath}); ` +
          `create a snapshot or use cloneMode="full"`,
      );
    }
    snapshot = snapshots[snapshots.length - 1];
  }

  const destRoot = options.destRootDir
    ? resolve(options.destRootDir)
    : join(dirname(dirname(motherVmxPath)), "oiaic-seats");
  const seatDir = join(destRoot, safeName);
  const destVmxPath = join(seatDir, `${safeName}.vmx`);

  if (existsSync(destVmxPath)) {
    if (!options.overwrite) {
      throw new Error(
        `target seat VM already exists: ${destVmxPath} (pass overwrite=true to replace)`,
      );
    }
    try {
      await execVmrun(["stop", destVmxPath, "hard"], 30_000);
    } catch {
      // Not running.
    }
    try {
      await execVmrun(["deleteVM", destVmxPath], 60_000);
    } catch {
      rmSync(seatDir, { recursive: true, force: true });
    }
  }

  mkdirSync(seatDir, { recursive: true });

  const submissionDir = options.submissionDir
    ? resolve(options.submissionDir)
    : resolve("submissions", safeName);
  mkdirSync(submissionDir, { recursive: true });

  let problemsDir: string | undefined;
  if (options.problemsDir?.trim()) {
    problemsDir = resolve(options.problemsDir.trim());
    if (!existsSync(problemsDir) || !statSync(problemsDir).isDirectory()) {
      throw new Error(`problemsDir does not exist or is not a directory: ${problemsDir}`);
    }
  }

  const cloneName = `OIAIC - ${contestantId}`;
  const cloneArgs = ["clone", motherVmxPath, destVmxPath, cloneMode];
  if (snapshot) cloneArgs.push(`-snapshot=${snapshot}`);
  cloneArgs.push(`-cloneName=${cloneName}`);

  await execVmrun(cloneArgs, 300_000);

  if (!existsSync(destVmxPath)) {
    throw new Error(`vmrun clone completed but target .vmx was not created: ${destVmxPath}`);
  }

  const takenPorts = new Set<number>(options.usedPorts ?? []);
  if (motherSummary.vnc.port !== undefined) takenPorts.add(motherSummary.vnc.port);
  const vncPort = options.vncPort ?? allocateVncPort(takenPorts, 5901);
  const vncHost = options.vncHost ?? motherSummary.vnc.ip ?? "127.0.0.1";
  const vncPassword = options.vncPassword ?? motherSummary.vnc.password ?? "noipwins";

  const nonPersistent = options.nonPersistent !== false;
  const cloneDoc = VmxDocument.fromFile(destVmxPath);
  cloneDoc.configureSeat({
    contestantId,
    hostSubmissionDir: submissionDir,
    ...(problemsDir ? { hostProblemsDir: problemsDir } : {}),
    vncPort,
    vncPassword,
    vncIp: vncHost,
    displayName: cloneName,
    nonPersistent,
  });
  cloneDoc.saveToFile(destVmxPath);

  return {
    contestantId,
    vmxPath: destVmxPath,
    submissionDir,
    ...(problemsDir ? { problemsDir } : {}),
    motherVmxPath,
    cloneMode,
    snapshot,
    nonPersistent,
    rfb: {
      host: vncHost,
      port: vncPort,
      password: vncPassword,
    },
    summary: cloneDoc.inspect(),
  };
}

/** Stop (if running) and delete a provisioned seat clone via `vmrun deleteVM`. */
export async function destroyProvisionedSeat(
  vmxPath: string,
  execVmrun: VmrunExecutor = createDefaultVmrunExecutor(),
): Promise<void> {
  const abs = resolve(vmxPath);
  if (!existsSync(abs)) return;
  try {
    await execVmrun(["stop", abs, "hard"], 30_000);
  } catch {
    // Already powered off.
  }
  await execVmrun(["deleteVM", abs], 60_000);
}
