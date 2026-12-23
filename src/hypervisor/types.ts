/**
 * Vendor-neutral hypervisor abstraction for oiaic contest seat provisioning.
 *
 * Proctor, control-plane HTTP APIs, dashboard UI, and CLI talk exclusively to
 * `HypervisorDriver` / `HypervisorRegistry`, never to VMware-specific tools or
 * `.vmx` files directly. Adding QEMU/KVM (qcow2 backing overlays + 9p/virtiofs),
 * VirtualBox, or container-based desktops is just registering another driver.
 */

export type HypervisorKind = "vmware" | "hyperv" | "qemu" | "virtualbox" | (string & {});
export type CloneMode = "linked" | "full";

export type SeatTransportConfig =
  | {
      kind: "rfb";
      host: string;
      port: number;
      password: string;
    }
  | {
      kind: "hyperv-wmi";
      vmName: string;
      width?: number;
      height?: number;
      coordMode?: "logical32767" | "pixels";
    };

export interface TemplateSharedFolder {
  guestName?: string;
  hostPath?: string;
  enabled: boolean;
}

export interface TemplateVmInfo {
  /** Driver kind that owns this template (e.g. "vmware", "qemu"). */
  hypervisor: HypervisorKind;
  /** Opaque driver-specific template identifier (e.g. .vmx path, .qcow2 path, VM UUID). */
  id: string;
  displayName: string;
  guestOS?: string;
  vcpus?: number;
  memoryMb?: number;
  snapshots: string[];
  vnc: {
    enabled: boolean;
    ip?: string;
    port?: number;
    hasPassword: boolean;
  };
  sharedFolders: TemplateSharedFolder[];
}

export interface ProvisionSeatRequest {
  /** Template identifier returned by `discoverTemplates()`. */
  templateId: string;
  /** Contestant / seat ID (used for displayName, folder name, and guest share name). */
  contestantId: string;
  /** Clone mode: "linked" (fast COW) or "full" (default "linked"). */
  cloneMode?: CloneMode;
  /** Optional snapshot name on the template (used for linked clones when required). */
  snapshot?: string;
  /** Use non-persistent COW disk overlay so runtime writes discard on shutdown (default true). */
  nonPersistent?: boolean;
  /** Optional destination root directory for the cloned instance. */
  destRootDir?: string;
  /** Host submission directory mounted into the guest as the contestant's submission box. */
  submissionDir?: string;
  /** Optional host problems/samples directory exposed inside the guest at `/mnt/hgfs/problems`. */
  problemsDir?: string;
  /** Dedicated VNC bind IP (default "127.0.0.1"). */
  vncHost?: string;
  /** Dedicated VNC port (auto-allocated avoiding `usedPorts` if omitted). */
  vncPort?: number;
  /** VNC password (falls back to template password or default). */
  vncPassword?: string;
  /** Already-assigned VNC ports to avoid during auto-allocation. */
  usedPorts?: Iterable<number>;
  /** Overwrite an existing provisioned instance for the same contestantId (default false). */
  overwrite?: boolean;
}

export interface ProvisionedSeatVm {
  hypervisor: HypervisorKind;
  /** Opaque identifier for the newly provisioned seat VM (e.g. cloned .vmx / .qcow2 / UUID). */
  seatVmId: string;
  templateId: string;
  contestantId: string;
  submissionDir: string;
  problemsDir?: string;
  cloneMode: CloneMode;
  snapshot?: string;
  nonPersistent: boolean;
  /** Display & HID transport endpoint (defaults to RFB when omitted). */
  transport?: SeatTransportConfig;
  rfb: {
    host: string;
    port: number;
    password: string;
  };
}

export interface DiscoverTemplatesOptions {
  searchDirs?: string[];
  includeSnapshots?: boolean;
}

export interface HypervisorDriver {
  readonly kind: HypervisorKind;
  readonly label: string;
  discoverTemplates(options?: DiscoverTemplatesOptions): Promise<TemplateVmInfo[]>;
  provisionSeat(request: ProvisionSeatRequest): Promise<ProvisionedSeatVm>;
  destroySeat(seatVmId: string): Promise<void>;
  startSeat?(seatVmId: string): Promise<void>;
  stopSeat?(seatVmId: string, force?: boolean): Promise<void>;
  isRunning?(seatVmId: string): Promise<boolean>;
  /**
   * Optional post-cutoff submission extractor for hypervisors without live
   * host-shared folders (e.g. Hyper-V stopping the VM and mounting the seat's
   * submission VHDX read-only to copy files into `outputDir`).
   */
  collectSubmission?(seatVmId: string, contestantId: string, outputDir: string): Promise<void>;
}

export class HypervisorRegistry {
  private drivers = new Map<HypervisorKind, HypervisorDriver>();
  private defaultKind?: HypervisorKind;

  register(driver: HypervisorDriver, options: { asDefault?: boolean } = {}): this {
    this.drivers.set(driver.kind, driver);
    if (options.asDefault || !this.defaultKind) {
      this.defaultKind = driver.kind;
    }
    return this;
  }

  get(kind?: HypervisorKind): HypervisorDriver {
    const resolved = kind ?? this.defaultKind;
    if (!resolved) {
      throw new Error("no hypervisor driver registered");
    }
    const driver = this.drivers.get(resolved);
    if (!driver) {
      throw new Error(
        `unknown hypervisor "${resolved}" (registered: ${[...this.drivers.keys()].join(", ") || "none"})`,
      );
    }
    return driver;
  }

  listDrivers(): { kind: HypervisorKind; label: string }[] {
    return [...this.drivers.values()].map((d) => ({ kind: d.kind, label: d.label }));
  }

  async discoverAllTemplates(
    options?: DiscoverTemplatesOptions & { kind?: HypervisorKind },
  ): Promise<TemplateVmInfo[]> {
    if (options?.kind) {
      return await this.get(options.kind).discoverTemplates(options);
    }
    const batches = await Promise.all(
      [...this.drivers.values()].map(async (driver) => {
        try {
          return await driver.discoverTemplates(options);
        } catch {
          return [];
        }
      }),
    );
    return batches.flat();
  }
}
