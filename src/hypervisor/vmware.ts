/**
 * VMware Workstation implementation of `HypervisorDriver`.
 *
 * Uses `vmrun -T ws` for clone/snapshot/power operations and `VmxDocument`
 * for lossless `.vmx` rewriting (isolated `sharedFolder0`, dedicated VNC port,
 * and `independent-nonpersistent` COW disks).
 */
import { resolve } from "node:path";
import {
  cloneAndProvisionSeat,
  createDefaultVmrunExecutor,
  DEFAULT_VM_SEARCH_DIRS,
  destroyProvisionedSeat,
  discoverMotherVms,
  type VmrunExecutor,
} from "../vm-provision.js";
import type {
  DiscoverTemplatesOptions,
  HypervisorDriver,
  ProvisionedSeatVm,
  ProvisionSeatRequest,
  TemplateVmInfo,
} from "./types.js";

export interface VmwareDriverOptions {
  searchDirs?: string[];
  destRootDir?: string;
  execVmrun?: VmrunExecutor;
}

export function createVmwareDriver(options: VmwareDriverOptions = {}): HypervisorDriver {
  const execVmrun = options.execVmrun ?? createDefaultVmrunExecutor();
  const defaultSearchDirs = options.searchDirs ?? DEFAULT_VM_SEARCH_DIRS;

  return {
    kind: "vmware",
    label: "VMware Workstation (vmrun)",

    async discoverTemplates(discoverOpts?: DiscoverTemplatesOptions): Promise<TemplateVmInfo[]> {
      const mothers = await discoverMotherVms({
        searchDirs: discoverOpts?.searchDirs ?? defaultSearchDirs,
        includeSnapshots: discoverOpts?.includeSnapshots,
        execVmrun,
      });
      return mothers.map((m) => ({
        hypervisor: "vmware",
        id: m.vmxPath,
        displayName: m.displayName,
        guestOS: m.guestOS,
        vcpus: m.numvcpus,
        memoryMb: m.memsizeMb,
        snapshots: m.snapshots,
        vnc: m.vnc,
        sharedFolders: m.sharedFolders.map((f) => ({
          guestName: f.guestName,
          hostPath: f.hostPath,
          enabled: f.enabled,
        })),
      }));
    },

    async provisionSeat(request: ProvisionSeatRequest): Promise<ProvisionedSeatVm> {
      const provisioned = await cloneAndProvisionSeat({
        motherVmxPath: request.templateId,
        contestantId: request.contestantId,
        cloneMode: request.cloneMode,
        snapshot: request.snapshot,
        nonPersistent: request.nonPersistent,
        destRootDir: request.destRootDir ?? options.destRootDir,
        submissionDir: request.submissionDir,
        problemsDir: request.problemsDir,
        vncHost: request.vncHost,
        vncPort: request.vncPort,
        vncPassword: request.vncPassword,
        usedPorts: request.usedPorts,
        overwrite: request.overwrite,
        execVmrun,
      });
      return {
        hypervisor: "vmware",
        seatVmId: provisioned.vmxPath,
        templateId: provisioned.motherVmxPath,
        contestantId: provisioned.contestantId,
        submissionDir: provisioned.submissionDir,
        ...(provisioned.problemsDir ? { problemsDir: provisioned.problemsDir } : {}),
        cloneMode: provisioned.cloneMode,
        snapshot: provisioned.snapshot,
        nonPersistent: provisioned.nonPersistent,
        rfb: provisioned.rfb,
      };
    },

    async destroySeat(seatVmId: string): Promise<void> {
      await destroyProvisionedSeat(seatVmId, execVmrun);
    },

    async startSeat(seatVmId: string): Promise<void> {
      const abs = resolve(seatVmId);
      if (!(await this.isRunning?.(abs))) {
        await execVmrun(["start", abs, "nogui"], 90_000);
      }
      // VMware Workstation nogui power-on drops runtime HGFS shares unless re-enabled.
      try {
        await execVmrun(["enableSharedFolders", abs, "runtime"], 30_000);
        await execVmrun(["enableSharedFolders", abs], 30_000);
      } catch {
        // Non-fatal if VMware Tools hasn't finished initializing yet.
      }
    },

    async stopSeat(seatVmId: string, force = false): Promise<void> {
      const abs = resolve(seatVmId);
      if (!(await this.isRunning?.(abs))) return;
      await execVmrun(["stop", abs, force ? "hard" : "soft"], 90_000);
    },

    async isRunning(seatVmId: string): Promise<boolean> {
      const abs = resolve(seatVmId).toLowerCase();
      const out = await execVmrun(["list"], 30_000);
      return out
        .split(/\r?\n/)
        .slice(1)
        .some((line) => line.trim().toLowerCase() === abs);
    },
  };
}
