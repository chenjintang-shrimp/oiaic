/**
 * Lossless VMware `.vmx` parser and mutator.
 *
 * Preserves comments, blank lines, original key ordering, and line-ending style
 * (CRLF on Windows, LF on POSIX). Key lookups are case-insensitive (matching
 * VMware Workstation semantics) while newly written keys use canonical casing.
 *
 * Includes high-level helpers for contest seat provisioning:
 * - `configureSharedFolder`: replaces all `sharedFolder*` entries with a single
 *   isolated submission folder (`sharedFolder0`) and enables HGFS
 * - `configureVnc`: assigns a dedicated VNC port/IP/password and drops any
 *   stale `RemoteDisplay.vnc.key` cache so VMware honours the new password
 */
import { readFileSync, writeFileSync } from "node:fs";

type VmxLine =
  | { kind: "raw"; text: string }
  | { kind: "kv"; key: string; keyLower: string; value: string };

export interface VmxSharedFolder {
  index: number;
  present: boolean;
  enabled: boolean;
  readAccess: boolean;
  writeAccess: boolean;
  hostPath?: string;
  guestName?: string;
  expiration?: string;
}

export interface VmxDiskInfo {
  device: string;
  fileName: string;
  mode?: string;
}

export interface VmxSummary {
  displayName?: string;
  guestOS?: string;
  numvcpus?: number;
  memsizeMb?: number;
  encoding?: string;
  hgfsDisabled: boolean;
  vnc: {
    enabled: boolean;
    ip?: string;
    port?: number;
    hasPassword: boolean;
    password?: string;
  };
  disks: VmxDiskInfo[];
  sharedFolders: VmxSharedFolder[];
}

const KV_LINE = /^\s*([^\s#=][^=]*?)\s*=\s*"((?:[^"\\]|\\.|"\|)*)"\s*$/;
const KV_LINE_UNQUOTED = /^\s*([^\s#=][^=]*?)\s*=\s*(.*?)\s*$/;

function unescapeVmxValue(raw: string): string {
  // VMware uses `|22` for literal quotes in some versions, or backslash escapes.
  return raw.replace(/\|22/g, '"');
}

function escapeVmxValue(value: string): string {
  // Never emit raw double quotes inside a quoted VMX value; VMware decodes |22.
  return value.replace(/"/g, "|22");
}

function toBool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  return fallback;
}

function toInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

export class VmxDocument {
  private lines: VmxLine[];
  private readonly eol: "\r\n" | "\n";

  private constructor(lines: VmxLine[], eol: "\r\n" | "\n") {
    this.lines = lines;
    this.eol = eol;
  }

  static parse(content: string): VmxDocument {
    const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
    const rawLines = content.split(/\r?\n/);
    // Drop a single trailing empty entry produced by a final newline so
    // round-trip serialization does not keep growing blank lines.
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    const parsed: VmxLine[] = rawLines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        return { kind: "raw", text: line };
      }
      const qm = KV_LINE.exec(line);
      if (qm) {
        const key = qm[1].trim();
        return {
          kind: "kv",
          key,
          keyLower: key.toLowerCase(),
          value: unescapeVmxValue(qm[2]),
        };
      }
      const um = KV_LINE_UNQUOTED.exec(line);
      if (um) {
        const key = um[1].trim();
        return {
          kind: "kv",
          key,
          keyLower: key.toLowerCase(),
          value: um[2].trim(),
        };
      }
      return { kind: "raw", text: line };
    });

    return new VmxDocument(parsed, eol);
  }

  static fromFile(filePath: string): VmxDocument {
    return VmxDocument.parse(readFileSync(filePath, "utf8"));
  }

  get(key: string): string | undefined {
    const target = key.toLowerCase();
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const line = this.lines[i];
      if (line.kind === "kv" && line.keyLower === target) {
        return line.value;
      }
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, value: string): this {
    const target = key.toLowerCase();
    let updated = false;
    const next: VmxLine[] = [];
    for (const line of this.lines) {
      if (line.kind === "kv" && line.keyLower === target) {
        if (!updated) {
          next.push({ kind: "kv", key, keyLower: target, value });
          updated = true;
        }
        // Drop duplicate occurrences of the same key.
        continue;
      }
      next.push(line);
    }
    if (!updated) {
      next.push({ kind: "kv", key, keyLower: target, value });
    }
    this.lines = next;
    return this;
  }

  delete(key: string): boolean {
    const target = key.toLowerCase();
    const before = this.lines.length;
    this.lines = this.lines.filter(
      (line) => !(line.kind === "kv" && line.keyLower === target),
    );
    return this.lines.length !== before;
  }

  deleteByPrefix(prefix: string): number {
    const target = prefix.toLowerCase();
    const before = this.lines.length;
    this.lines = this.lines.filter(
      (line) => !(line.kind === "kv" && line.keyLower.startsWith(target)),
    );
    return before - this.lines.length;
  }

  entries(): [string, string][] {
    const out: [string, string][] = [];
    for (const line of this.lines) {
      if (line.kind === "kv") out.push([line.key, line.value]);
    }
    return out;
  }

  /**
   * Replace all shared-folder declarations with the given isolated list,
   * mounted in Linux under `/mnt/hgfs/<guestName>`.
   */
  configureSharedFolders(
    shares: Array<{
      hostPath: string;
      guestName: string;
      readAccess?: boolean;
      writeAccess?: boolean;
      expiration?: string;
    }>,
  ): this {
    // Strip every pre-existing sharedFolderN.* and sharedFolder.maxNum entry
    // so nothing from the mother VM or another seat can leak into the clone.
    this.deleteByPrefix("sharedFolder");

    this.set("isolation.tools.hgfs.disable", "FALSE");
    shares.forEach((share, idx) => {
      this.set(`sharedFolder${idx}.present`, "TRUE");
      this.set(`sharedFolder${idx}.enabled`, "TRUE");
      this.set(`sharedFolder${idx}.readAccess`, share.readAccess === false ? "FALSE" : "TRUE");
      this.set(`sharedFolder${idx}.writeAccess`, share.writeAccess === false ? "FALSE" : "TRUE");
      this.set(`sharedFolder${idx}.hostPath`, share.hostPath);
      this.set(`sharedFolder${idx}.guestName`, share.guestName);
      this.set(`sharedFolder${idx}.expiration`, share.expiration ?? "never");
    });
    this.set("sharedFolder.maxNum", String(shares.length));
    return this;
  }

  /**
   * Replace all shared-folder declarations with one isolated contest submission
   * share (`sharedFolder0`) pointing at `hostPath`, mounted in Linux under
   * `/mnt/hgfs/<guestName>`.
   */
  configureSharedFolder(options: {
    hostPath: string;
    guestName: string;
    readAccess?: boolean;
    writeAccess?: boolean;
    expiration?: string;
  }): this {
    return this.configureSharedFolders([options]);
  }

  /**
   * Configure VMware's built-in VNC server for this seat and clear any cached
   * `RemoteDisplay.vnc.key` hash so password changes take effect cleanly.
   */
  configureVnc(options: {
    port: number;
    password: string;
    ip?: string;
    enabled?: boolean;
  }): this {
    this.set("RemoteDisplay.vnc.enabled", options.enabled === false ? "FALSE" : "TRUE");
    this.set("RemoteDisplay.vnc.ip", options.ip ?? "127.0.0.1");
    this.set("RemoteDisplay.vnc.port", String(options.port));
    this.set("RemoteDisplay.vnc.password", options.password);
    // VMware caches an obfuscated copy of the password in RemoteDisplay.vnc.key;
    // remove it so the new plaintext password is always honoured on next boot.
    this.delete("RemoteDisplay.vnc.key");
    return this;
  }

  /**
   * Set disk mode on every `.vmdk` disk device in this `.vmx` (nvme/scsi/sata/ide).
   * Using `independent-nonpersistent` keeps writes in a disposable COW redo log
   * discarded on power-off while submissions persist safely via sharedFolder0.
   */
  configureDiskMode(mode: "independent-nonpersistent" | "persistent" = "independent-nonpersistent"): string[] {
    const devices: string[] = [];
    for (const [key, value] of this.entries()) {
      const m = /^((?:nvme|scsi|sata|ide)\d+:\d+)\.filename$/i.exec(key);
      if (!m) continue;
      if (!value.toLowerCase().endsWith(".vmdk")) continue;
      devices.push(m[1]);
    }
    for (const dev of devices) {
      this.set(`${dev}.mode`, mode);
    }
    return devices;
  }

  /**
   * Strip all virtual network adapters (`ethernetN.*`) so the cloned contest VM
   * boots completely air-gapped with zero network hardware (matching Hyper-V's
   * `Remove-VMNetworkAdapter`).
   */
  disableNetworking(): this {
    this.lines = this.lines.filter(
      (line) => !(line.kind === "kv" && /^ethernet\d+\./i.test(line.keyLower)),
    );
    return this;
  }

  /** High-level one-shot helper for configuring a freshly cloned seat `.vmx`. */
  configureSeat(options: {
    contestantId: string;
    hostSubmissionDir: string;
    /** Optional read-only host problem/sample directory mounted at `/mnt/hgfs/problems`. */
    hostProblemsDir?: string;
    vncPort: number;
    vncPassword: string;
    vncIp?: string;
    displayName?: string;
    /** Set all VMDK disks to `independent-nonpersistent` (COW, default true). */
    nonPersistent?: boolean;
    /** Strip all `ethernetN.*` NICs for strict air-gapping (default true). */
    airGapped?: boolean;
  }): this {
    this.set("displayName", options.displayName ?? `OIAIC - ${options.contestantId}`);
    const shares: Array<{
      hostPath: string;
      guestName: string;
      readAccess?: boolean;
      writeAccess?: boolean;
    }> = [
      {
        hostPath: options.hostSubmissionDir,
        guestName: options.contestantId,
        readAccess: true,
        writeAccess: true,
      },
    ];
    if (options.hostProblemsDir) {
      shares.push({
        hostPath: options.hostProblemsDir,
        guestName: "problems",
        readAccess: true,
        writeAccess: false,
      });
    }
    this.configureSharedFolders(shares);
    this.configureVnc({
      port: options.vncPort,
      password: options.vncPassword,
      ip: options.vncIp ?? "127.0.0.1",
      enabled: true,
    });
    if (options.nonPersistent !== false) {
      this.configureDiskMode("independent-nonpersistent");
    }
    if (options.airGapped !== false) {
      this.disableNetworking();
    }
    return this;
  }

  inspect(): VmxSummary {
    const folderMap = new Map<number, Record<string, string>>();
    const disks: VmxDiskInfo[] = [];
    for (const [key, value] of this.entries()) {
      const dm = /^((?:nvme|scsi|sata|ide)\d+:\d+)\.filename$/i.exec(key);
      if (dm && value.toLowerCase().endsWith(".vmdk")) {
        disks.push({
          device: dm[1],
          fileName: value,
          mode: this.get(`${dm[1]}.mode`),
        });
      }
      const m = /^sharedfolder(\d+)\.(.+)$/i.exec(key);
      if (!m) continue;
      const idx = Number.parseInt(m[1], 10);
      const prop = m[2].toLowerCase();
      let rec = folderMap.get(idx);
      if (!rec) {
        rec = {};
        folderMap.set(idx, rec);
      }
      rec[prop] = value;
    }

    const sharedFolders: VmxSharedFolder[] = [...folderMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, rec]) => ({
        index,
        present: toBool(rec.present),
        enabled: toBool(rec.enabled),
        readAccess: toBool(rec.readaccess, true),
        writeAccess: toBool(rec.writeaccess, true),
        hostPath: rec.hostpath,
        guestName: rec.guestname,
        expiration: rec.expiration,
      }));

    const vncPassword = this.get("RemoteDisplay.vnc.password");
    return {
      displayName: this.get("displayName"),
      guestOS: this.get("guestOS"),
      numvcpus: toInt(this.get("numvcpus")),
      memsizeMb: toInt(this.get("memsize")),
      encoding: this.get(".encoding"),
      hgfsDisabled: toBool(this.get("isolation.tools.hgfs.disable"), false),
      vnc: {
        enabled: toBool(this.get("RemoteDisplay.vnc.enabled"), false),
        ip: this.get("RemoteDisplay.vnc.ip"),
        port: toInt(this.get("RemoteDisplay.vnc.port")),
        hasPassword: Boolean(vncPassword || this.get("RemoteDisplay.vnc.key")),
        password: vncPassword,
      },
      disks,
      sharedFolders,
    };
  }

  serialize(): string {
    const body = this.lines
      .map((line) =>
        line.kind === "raw"
          ? line.text
          : `${line.key} = "${escapeVmxValue(line.value)}"`,
      )
      .join(this.eol);
    return body + this.eol;
  }

  saveToFile(filePath: string): void {
    writeFileSync(filePath, this.serialize(), "utf8");
  }
}
