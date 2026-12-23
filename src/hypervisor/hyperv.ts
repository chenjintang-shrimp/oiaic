/**
 * Microsoft Hyper-V implementation of `HypervisorDriver`.
 *
 * Provisioning flow per seat:
 *   1. Validate read-only golden `.vhdx` template.
 *   2. Create a ~4 MB COW differencing disk (`New-VHD -ParentPath ... -Differencing`)
 *      — zero double-disk footprint, instant deletion on teardown.
 *   3. Create an isolated 64 MB dynamic FAT32 submission VHDX (`LABEL=OIAIC_SUB`)
 *      pre-populated with an empty `/<contestantId>` directory so the guest
 *      mounts `/mnt/hgfs/<contestantId>` with zero network adapter.
 *   4. Create the VM (`New-VM -NoVHD`), remove all virtual NICs
 *      (`Remove-VMNetworkAdapter`), disable dynamic memory, pin 1920x1080 via
 *      `Set-VMVideo`, and attach both OS and submission VHDX drives.
 *   5. At cutoff (`collectSubmission`), gracefully stop the VM to release VMMS
 *      file locks, mount `submission.vhdx` read-only on the host, copy files
 *      into `outputDir` for SHA-256 snapshotting, and dismount cleanly.
 */
import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type {
  CloneMode,
  DiscoverTemplatesOptions,
  HypervisorDriver,
  ProvisionedSeatVm,
  ProvisionSeatRequest,
  TemplateVmInfo,
} from "./types.js";
import type { HypervCoordMode } from "./hyperv-wmi-client.js";

export type PowerShellExecutor = (script: string, timeoutMs?: number) => Promise<string>;

export interface HypervDriverOptions {
  searchDirs?: string[];
  destRootDir?: string;
  /** Default VM generation: 1 (BIOS/IDE, default for NOI Linux 2.0 MBR) or 2 (UEFI/SCSI). */
  generation?: 1 | 2;
  /** Default vCPU count per seat (default 4). */
  vcpus?: number;
  /** Default fixed RAM per seat in MB (default 4096). */
  memoryMb?: number;
  /** Default display resolution (default 1920x1080). */
  width?: number;
  height?: number;
  /** Coordinate mode passed to `HypervWmiClient`. */
  coordMode?: HypervCoordMode;
  /** Submission VHDX size in MB (default 64). */
  submissionDiskMb?: number;
  /** PowerShell binary (default `"powershell.exe"` for Windows PowerShell Hyper-V module). */
  powershellPath?: string;
  /** Injectable PowerShell executor for unit testing. */
  execPowerShell?: PowerShellExecutor;
}

interface HypervSeatMeta {
  vmName: string;
  contestantId: string;
  templatePath: string;
  seatDir: string;
  osDiskPath: string;
  submissionVhdxPath: string;
  generation: 1 | 2;
  width: number;
  height: number;
}

const DEFAULT_HYPERV_SEARCH_DIRS = [
  process.env.OIAIC_HYPERV_ROOT || "D:\\VMs",
];

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function createDefaultPowerShellExecutor(binary = "powershell.exe"): PowerShellExecutor {
  return (script: string, timeoutMs = 180_000) =>
    new Promise((resolvePromise, reject) => {
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      execFile(
        binary,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(
              new Error(`Hyper-V PowerShell failed: ${err.message}\n${stdout}${stderr}`.trim()),
            );
            return;
          }
          resolvePromise(stdout);
        },
      );
    });
}

function findMotherVhdxFiles(rootDir: string, maxDepth = 3): string[] {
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
        if (entry.name.toLowerCase() === "oiaic-seats") continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (
          lower.endsWith(".vhdx") &&
          lower !== "os-diff.vhdx" &&
          lower !== "submission.vhdx"
        ) {
          found.push(full);
        }
      }
    }
  };
  walk(rootDir, 0);
  return found.sort();
}

function computeDirSizeBytes(dir: string): number {
  let total = 0;
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        total += statSync(full).size;
      }
    }
  };
  walk(dir);
  return total;
}

function sanitizeIdForName(id: string): string {
  const cleaned = id.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  if (!cleaned) throw new Error("contestantId must contain valid filename characters");
  return cleaned;
}

function seatMetaPath(seatDir: string): string {
  return join(seatDir, "hyperv-seat.json");
}

function loadSeatMeta(seatVmId: string): HypervSeatMeta | null {
  // seatVmId is either the path to hyperv-seat.json or the seatDir or a bare VM name.
  if (existsSync(seatVmId)) {
    const p = statSync(seatVmId).isDirectory() ? seatMetaPath(seatVmId) : seatVmId;
    if (existsSync(p)) {
      return JSON.parse(readFileSync(p, "utf8")) as HypervSeatMeta;
    }
  }
  return null;
}

interface HypervRegisteredVm {
  Name?: string;
  Gen?: number;
  CPU?: number;
  MemMB?: number;
  Disks?: (string | null)[];
  Snaps?: (string | null)[];
}

async function queryRegisteredHypervVms(
  execPs: PowerShellExecutor,
): Promise<HypervRegisteredVm[]> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Import-Module Hyper-V",
    "$vms = @(Get-VM | Where-Object { $_.Name -notlike 'oiaic-*' } | ForEach-Object {",
    "  $disks = @($_.HardDrives | ForEach-Object { $_.Path } | Where-Object { $_ })",
    "  $snaps = @(Get-VMSnapshot -VMName $_.Name -ErrorAction SilentlyContinue | ForEach-Object { $_.Name } | Where-Object { $_ })",
    "  [pscustomobject]@{",
    "    Name  = $_.Name",
    "    Gen   = [int]$_.Generation",
    "    CPU   = [int]$_.ProcessorCount",
    "    MemMB = [int][math]::Round($_.MemoryStartup / 1MB)",
    "    Disks = $disks",
    "    Snaps = $snaps",
    "  }",
    "})",
    "ConvertTo-Json -InputObject $vms -Depth 4 -Compress",
  ].join("\n");
  try {
    const out = (await execPs(script, 25_000)).trim();
    if (!out) return [];
    const parsed = JSON.parse(out) as HypervRegisteredVm | HypervRegisteredVm[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function findMatchingVm(
  vhdxPath: string,
  vms: HypervRegisteredVm[],
): HypervRegisteredVm | undefined {
  const absLower = resolve(vhdxPath).toLowerCase();
  const baseLower = basename(vhdxPath).replace(/\.vhdx$/i, "").toLowerCase();
  return (
    vms.find((vm) =>
      (vm.Disks ?? []).some((d) => typeof d === "string" && resolve(d).toLowerCase() === absLower),
    ) ?? vms.find((vm) => vm.Name?.toLowerCase() === baseLower)
  );
}

export function createHypervDriver(options: HypervDriverOptions = {}): HypervisorDriver {
  const execPs =
    options.execPowerShell ?? createDefaultPowerShellExecutor(options.powershellPath);
  const defaultSearchDirs = options.searchDirs ?? DEFAULT_HYPERV_SEARCH_DIRS;
  const defaultGeneration: 1 | 2 = options.generation ?? 1;
  const defaultVcpus = options.vcpus ?? 4;
  const defaultMemoryMb = options.memoryMb ?? 4096;
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const submissionDiskMb = options.submissionDiskMb ?? 64;
  const coordMode: HypervCoordMode = options.coordMode ?? "pixels";

  return {
    kind: "hyperv",
    label: "Microsoft Hyper-V (Differencing VHDX + WMI v2)",

    async discoverTemplates(discoverOpts?: DiscoverTemplatesOptions): Promise<TemplateVmInfo[]> {
      const dirs = discoverOpts?.searchDirs?.length ? discoverOpts.searchDirs : defaultSearchDirs;
      const paths = new Set<string>();
      for (const dir of dirs) {
        for (const p of findMotherVhdxFiles(dir)) {
          paths.add(resolve(p));
        }
      }

      const registeredVms = await queryRegisteredHypervVms(execPs);
      // Also include any VHDX attached to a registered non-seat Hyper-V VM.
      for (const vm of registeredVms) {
        for (const d of vm.Disks ?? []) {
          if (typeof d === "string" && d.toLowerCase().endsWith(".vhdx") && existsSync(d)) {
            paths.add(resolve(d));
          }
        }
      }

      return [...paths].map((vhdxPath) => {
        const matched = findMatchingVm(vhdxPath, registeredVms);
        const snaps = (matched?.Snaps ?? []).filter((s): s is string => typeof s === "string" && s.length > 0);
        return {
          hypervisor: "hyperv",
          id: vhdxPath,
          displayName: matched?.Name ?? basename(vhdxPath).replace(/\.vhdx$/i, ""),
          guestOS: matched?.Gen ? `linux (Gen ${matched.Gen})` : "linux",
          vcpus: matched?.CPU && matched.CPU > 0 ? matched.CPU : defaultVcpus,
          memoryMb: matched?.MemMB && matched.MemMB > 0 ? matched.MemMB : defaultMemoryMb,
          snapshots: snaps,
          vnc: {
            enabled: false,
            hasPassword: false,
          },
          sharedFolders: [],
        };
      });
    },

    async provisionSeat(request: ProvisionSeatRequest): Promise<ProvisionedSeatVm> {
      const motherVhdx = resolve(request.templateId);
      if (!existsSync(motherVhdx)) {
        throw new Error(`Hyper-V mother .vhdx not found: ${motherVhdx}`);
      }
      const contestantId = request.contestantId.trim();
      if (!contestantId) throw new Error("contestantId is required");
      const safeName = sanitizeIdForName(contestantId);
      const cloneMode: CloneMode = request.cloneMode ?? "linked";
      const nonPersistent = request.nonPersistent !== false;

      // Inherit real CPU / RAM / Generation from any matching registered Hyper-V mother VM.
      const registeredVms = await queryRegisteredHypervVms(execPs);
      const matched = findMatchingVm(motherVhdx, registeredVms);
      const generation: 1 | 2 =
        options.generation ?? (matched?.Gen === 2 ? 2 : matched?.Gen === 1 ? 1 : defaultGeneration);
      const vcpus = options.vcpus ?? (matched?.CPU && matched.CPU > 0 ? matched.CPU : defaultVcpus);
      const memoryMb =
        options.memoryMb ?? (matched?.MemMB && matched.MemMB > 0 ? matched.MemMB : defaultMemoryMb);

      const destRoot = request.destRootDir
        ? resolve(request.destRootDir)
        : options.destRootDir
          ? resolve(options.destRootDir)
          : join(dirname(dirname(motherVhdx)), "oiaic-seats");
      const seatDir = join(destRoot, safeName);
      const vmDir = join(seatDir, "vm");
      const osDiskPath = join(seatDir, cloneMode === "linked" ? "os-diff.vhdx" : "os-full.vhdx");
      const submissionVhdxPath = join(seatDir, "submission.vhdx");
      const submissionDir = request.submissionDir
        ? resolve(request.submissionDir)
        : resolve("submissions", safeName);

      let problemsDir: string | undefined;
      let effectiveDiskMb = submissionDiskMb;
      if (request.problemsDir?.trim()) {
        problemsDir = resolve(request.problemsDir.trim());
        if (!existsSync(problemsDir) || !statSync(problemsDir).isDirectory()) {
          throw new Error(`problemsDir does not exist or is not a directory: ${problemsDir}`);
        }
        const probBytes = computeDirSizeBytes(problemsDir);
        const requiredMb = Math.ceil(probBytes / (1024 * 1024)) + 64;
        effectiveDiskMb = Math.max(submissionDiskMb, requiredMb);
      }
      const vmName = `oiaic-${safeName}`;
      const metaFile = seatMetaPath(seatDir);

      if (existsSync(metaFile) && !request.overwrite) {
        throw new Error(
          `Hyper-V seat already exists at ${metaFile} (pass overwrite=true to replace)`,
        );
      }
      if (existsSync(metaFile) && request.overwrite) {
        await this.destroySeat(metaFile);
      }

      mkdirSync(vmDir, { recursive: true });
      mkdirSync(submissionDir, { recursive: true });

      if (cloneMode === "full") {
        copyFileSync(motherVhdx, osDiskPath);
      }

      const osController = generation === 1 ? "IDE" : "SCSI";
      const subLocation = generation === 1 ? 0 : 1;

      const psLines = [
        "$ErrorActionPreference = 'Stop'",
        "Import-Module Hyper-V",
        // 1. Protect parent VHDX as Read-Only before creating a differencing child
        ...(cloneMode === "linked"
          ? [
              `Set-ItemProperty -Path ${psQuote(motherVhdx)} -Name IsReadOnly -Value $true`,
              `New-VHD -Path ${psQuote(osDiskPath)} -ParentPath ${psQuote(motherVhdx)} -Differencing | Out-Null`,
            ]
          : []),
        // 2. Create dynamic FAT32 OIAIC_SUB VHDX with empty /<contestantId> folder
        //    (and optional /problems directory copied from problemsDir)
        `New-VHD -Path ${psQuote(submissionVhdxPath)} -Dynamic -SizeBytes (${effectiveDiskMb} * 1MB) | Out-Null`,
        `$subDisk = Mount-VHD -Path ${psQuote(submissionVhdxPath)} -Passthru | Get-Disk`,
        "try {",
        "  Initialize-Disk -Number $subDisk.Number -PartitionStyle MBR | Out-Null",
        "  $part = New-Partition -DiskNumber $subDisk.Number -UseMaximumSize -AssignDriveLetter",
        "  Format-Volume -Partition $part -FileSystem FAT32 -NewFileSystemLabel 'OIAIC_SUB' -Confirm:$false | Out-Null",
        `  New-Item -ItemType Directory -Force -Path ("$($part.DriveLetter):\\" + ${psQuote(contestantId)}) | Out-Null`,
        ...(problemsDir
          ? [
              `  $probDest = "$($part.DriveLetter):\\problems"`,
              "  New-Item -ItemType Directory -Force -Path $probDest | Out-Null",
              `  Copy-Item -Path (Join-Path ${psQuote(problemsDir)} '*') -Destination $probDest -Recurse -Force -ErrorAction SilentlyContinue`,
            ]
          : []),
        "} finally {",
        `  Dismount-VHD -Path ${psQuote(submissionVhdxPath)}`,
        "}",
        // 3. Create air-gapped VM with zero NICs, fixed RAM, pinned 1920x1080 display
        `if (Get-VM -Name ${psQuote(vmName)} -ErrorAction SilentlyContinue) { Stop-VM -Name ${psQuote(vmName)} -TurnOff -Force -ErrorAction SilentlyContinue; Remove-VM -Name ${psQuote(vmName)} -Force }`,
        `New-VM -Name ${psQuote(vmName)} -Generation ${generation} -MemoryStartupBytes (${memoryMb} * 1MB) -NoVHD -Path ${psQuote(vmDir)} | Out-Null`,
        `Remove-VMNetworkAdapter -VMName ${psQuote(vmName)} -ErrorAction SilentlyContinue`,
        `Set-VMProcessor -VMName ${psQuote(vmName)} -Count ${vcpus}`,
        `Set-VMMemory -VMName ${psQuote(vmName)} -DynamicMemoryEnabled $false`,
        ...(generation === 2
          ? [
              `Set-VMFirmware -VMName ${psQuote(vmName)} -EnableSecureBoot On -SecureBootTemplate 'MicrosoftUEFICertificateAuthority'`,
            ]
          : []),
        `Set-VMVideo -VMName ${psQuote(vmName)} -ResolutionType Single -HorizontalResolution ${width} -VerticalResolution ${height}`,
        `Add-VMHardDiskDrive -VMName ${psQuote(vmName)} -ControllerType ${osController} -ControllerNumber 0 -ControllerLocation 0 -Path ${psQuote(osDiskPath)}`,
        `Add-VMHardDiskDrive -VMName ${psQuote(vmName)} -ControllerType SCSI -ControllerNumber 0 -ControllerLocation ${subLocation} -Path ${psQuote(submissionVhdxPath)}`,
      ];

      await execPs(psLines.join("\n"));

      const meta: HypervSeatMeta = {
        vmName,
        contestantId,
        templatePath: motherVhdx,
        seatDir,
        osDiskPath,
        submissionVhdxPath,
        generation,
        width,
        height,
      };
      writeFileSync(metaFile, JSON.stringify(meta, null, 2) + "\n", "utf8");

      return {
        hypervisor: "hyperv",
        seatVmId: metaFile,
        templateId: motherVhdx,
        contestantId,
        submissionDir,
        ...(problemsDir ? { problemsDir } : {}),
        cloneMode,
        nonPersistent,
        transport: {
          kind: "hyperv-wmi",
          vmName,
          width,
          height,
          coordMode,
        },
        // Placeholder RFB struct retained for backward compatibility with RFB-only callers.
        rfb: {
          host: "127.0.0.1",
          port: 0,
          password: "",
        },
      };
    },

    async startSeat(seatVmId: string): Promise<void> {
      const vmName = loadSeatMeta(seatVmId)?.vmName ?? seatVmId;
      await execPs(
        `Import-Module Hyper-V; $vm = Get-VM -Name ${psQuote(vmName)}; if ($vm.State -ne 'Running') { Start-VM -Name ${psQuote(vmName)} }`,
        90_000,
      );
    },

    async stopSeat(seatVmId: string, force = false): Promise<void> {
      const vmName = loadSeatMeta(seatVmId)?.vmName ?? seatVmId;
      const flags = force ? "-TurnOff -Force" : "-Force";
      await execPs(
        `Import-Module Hyper-V; $vm = Get-VM -Name ${psQuote(vmName)} -ErrorAction SilentlyContinue; if ($vm -and $vm.State -ne 'Off') { Stop-VM -Name ${psQuote(vmName)} ${flags} }`,
        90_000,
      );
    },

    async isRunning(seatVmId: string): Promise<boolean> {
      const vmName = loadSeatMeta(seatVmId)?.vmName ?? seatVmId;
      const out = await execPs(
        `Import-Module Hyper-V; $vm = Get-VM -Name ${psQuote(vmName)} -ErrorAction SilentlyContinue; if ($vm) { $vm.State } else { 'Missing' }`,
        30_000,
      );
      return out.trim().toLowerCase() === "running";
    },

    async collectSubmission(
      seatVmId: string,
      contestantId: string,
      outputDir: string,
    ): Promise<void> {
      const meta = loadSeatMeta(seatVmId);
      if (!meta || !existsSync(meta.submissionVhdxPath)) {
        throw new Error(`Hyper-V submission VHDX not found for seat: ${seatVmId}`);
      }
      const absOut = resolve(outputDir);
      mkdirSync(absOut, { recursive: true });

      const script = [
        "$ErrorActionPreference = 'Stop'",
        "Import-Module Hyper-V",
        // Stop gracefully so guest flushes FAT32 and VMMS releases the exclusive VHDX lock.
        `$vm = Get-VM -Name ${psQuote(meta.vmName)} -ErrorAction SilentlyContinue`,
        `if ($vm -and $vm.State -ne 'Off') { Stop-VM -Name ${psQuote(meta.vmName)} -Force }`,
        `$disk = Mount-VHD -Path ${psQuote(meta.submissionVhdxPath)} -ReadOnly -Passthru | Get-Disk`,
        "try {",
        "  $part = Get-Partition -DiskNumber $disk.Number | Where-Object { $_.DriveLetter } | Select-Object -First 1",
        "  if (-not $part) { throw 'Submission VHDX partition has no drive letter' }",
        `  $src = Join-Path ("$($part.DriveLetter):\\") ${psQuote(contestantId)}`,
        `  if (Test-Path $src) { Copy-Item -Path (Join-Path $src '*') -Destination ${psQuote(absOut)} -Recurse -Force -ErrorAction SilentlyContinue }`,
        "} finally {",
        `  Dismount-VHD -Path ${psQuote(meta.submissionVhdxPath)}`,
        "}",
      ].join("\n");

      await execPs(script, 120_000);
    },

    async destroySeat(seatVmId: string): Promise<void> {
      const meta = loadSeatMeta(seatVmId);
      const vmName = meta?.vmName ?? seatVmId;
      await execPs(
        [
          "Import-Module Hyper-V",
          `$vm = Get-VM -Name ${psQuote(vmName)} -ErrorAction SilentlyContinue`,
          `if ($vm) { if ($vm.State -ne 'Off') { Stop-VM -Name ${psQuote(vmName)} -TurnOff -Force }; Remove-VM -Name ${psQuote(vmName)} -Force }`,
        ].join("\n"),
        90_000,
      );
      if (meta && existsSync(meta.seatDir)) {
        rmSync(meta.seatDir, { recursive: true, force: true });
      }
    },
  };
}
