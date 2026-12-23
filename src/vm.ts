/**
 * ContestMachine: one VMware VM as a contest seat.
 *
 * Owns the power/RFB lifecycle and, crucially, the first-connect
 * environment preparation — the things that must be true before any
 * contestant logic touches the machine:
 *
 *   1. shared folders runtime-enabled (nogui power-on loses them even
 *      when the .vmx carries sharedFolder0.* — the enableSharedFolders
 *      toggle is idempotent and required after every boot)
 *   2. /mnt/hgfs/<contestantId> visible in the guest (proves open-vm-tools
 *      came up and the submission channel exists)
 *   3. framebuffer settled at the pinned resolution (the xrandr autostart
 *      only runs after autologin, so reaching 1920×1080 is also the
 *      "desktop is up" probe)
 *
 * Power control and guest probing go through vmrun; perception-action
 * goes through RFB. The contestant never sees any of this — vmrun is
 * harness-side machinery, not a contestant channel.
 */
import { execFile } from "node:child_process";
import { RfbClient } from "./rfb.js";
import { InputShaper, type InputLimits } from "./input.js";
import type { HarnessBus } from "./events.js";

const VMRUN = "D:\\Program Files\\VMware\\VMware Workstation\\vmrun.exe";

export interface MachineConfig {
  /** Path to the .vmx file. */
  vmxPath: string;
  /** RFB password as written into RemoteDisplay.vnc.password. */
  vncPassword: string;
  vncHost?: string;
  vncPort?: number;
  /** Guest credentials for vmrun guest operations (open-vm-tools channel). */
  guestUser: string;
  guestPassword: string;
  /** Submission folder name, both on the host share and in /mnt/hgfs. */
  contestantId: string;
  /** Resolution the golden image is pinned to. */
  screenWidth?: number;
  screenHeight?: number;
  inputLimits?: InputLimits;
  /** Spectator bus: machine lifecycle and input events are fanned out here. */
  bus?: HarnessBus;
}

function vmrun(args: string[], timeoutMs = 90_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(VMRUN, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`vmrun ${args[0]} failed: ${err.message}\n${stdout}${stderr}`));
        return;
      }
      resolve(stdout);
    });
  });
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export class ContestMachine {
  readonly config: MachineConfig;
  rfb?: RfbClient;
  input?: InputShaper;
  private prepared = false;

  constructor(config: MachineConfig) {
    this.config = config;
  }

  private get vmx(): string {
    return this.config.vmxPath;
  }

  async isRunning(): Promise<boolean> {
    const out = await vmrun(["list"]);
    // Output shape: "Total running VMs: N" followed by .vmx paths.
    return out
      .split(/\r?\n/)
      .slice(1)
      .some((line) => line.trim().toLowerCase() === this.vmx.toLowerCase());
  }

  /** Start the VM headless. Already-running is not an error. */
  async start(): Promise<void> {
    if (await this.isRunning()) return;
    this.config.bus?.emit({ type: "machine.power", action: "start", at: Date.now() });
    await vmrun(["start", this.vmx, "nogui"]);
  }

  /** Graceful ACPI shutdown; falls back to hard power-off. */
  async stop(): Promise<void> {
    if (!(await this.isRunning())) return;
    this.config.bus?.emit({ type: "machine.power", action: "stop", at: Date.now() });
    try {
      await vmrun(["stop", this.vmx, "soft"]);
    } catch {
      await vmrun(["stop", this.vmx, "hard"]);
    }
  }

  async snapshot(name: string): Promise<void> {
    await vmrun(["snapshot", this.vmx, name]);
  }

  async listSnapshots(): Promise<string[]> {
    const out = await vmrun(["listSnapshots", this.vmx]);
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("Total"));
  }

  /** Revert the disk to a snapshot: powered off, then reverting is instant. */
  async revertToSnapshot(name: string): Promise<void> {
    this.config.bus?.emit({ type: "machine.power", action: "revert", detail: name, at: Date.now() });
    await vmrun(["revertToSnapshot", this.vmx, name]);
    // A revert invalidates everything prepare() proved about the guest.
    this.prepared = false;
  }

  /**
   * Connect the RFB perception-action loop, retrying while the VM boots,
   * and — on the first successful connect of this machine's lifetime —
   * run the environment preparation to completion before returning.
   *
   * After this resolves, the machine is genuinely usable: screen visible,
   * input live, submission folder present.
   */
  async connect(options: { connectTimeoutMs?: number; prepareTimeoutMs?: number } = {}): Promise<{
    rfb: RfbClient;
    input: InputShaper;
  }> {
    const connectTimeoutMs = options.connectTimeoutMs ?? 90_000;
    const host = this.config.vncHost ?? "127.0.0.1";
    const port = this.config.vncPort ?? 5900;

    const deadline = Date.now() + connectTimeoutMs;
    let lastError: Error | undefined;
    let rfb: RfbClient | undefined;
    while (Date.now() < deadline) {
      try {
        rfb = await RfbClient.connect({ host, port, password: this.config.vncPassword });
        break;
      } catch (err) {
        lastError = err as Error;
        await sleep(1000);
      }
    }
    if (!rfb) {
      throw new Error(
        `RFB connect to ${host}:${port} timed out after ${connectTimeoutMs}ms: ${lastError?.message}`,
      );
    }

    rfb.start();
    await rfb.nextUpdate();
    this.rfb = rfb;
    this.input = new InputShaper(
      rfb,
      this.config.inputLimits,
      this.config.bus ? (event) => this.config.bus!.emit(event) : undefined,
    );

    if (!this.prepared) {
      await this.prepare(options.prepareTimeoutMs ?? 120_000);
      this.prepared = true;
    }
    return { rfb, input: this.input };
  }

  /**
   * First-connect environment preparation. Every step is idempotent, so
   * a retry after a partial failure is safe.
   */
  private async prepare(timeoutMs: number): Promise<void> {
    const bus = this.config.bus;
    bus?.emit({ type: "machine.prepare", step: "shared-folders", at: Date.now() });
    // 1. Shared folders: the runtime toggle is consumed by power-on and
    //    the persistent one re-asserts the .vmx intent. Both idempotent.
    await vmrun(["enableSharedFolders", this.vmx, "runtime"]);
    await vmrun(["enableSharedFolders", this.vmx]);

    // 2. Wait for the submission folder to appear in the guest. This
    //    needs the guest OS booted and open-vm-tools answering, so poll.
    const deadline = Date.now() + timeoutMs;
    const want = this.config.contestantId;
    let visible = false;
    let lastError: Error | undefined;
    while (Date.now() < deadline) {
      try {
        const out = await vmrun([
          "-gu",
          this.config.guestUser,
          "-gp",
          this.config.guestPassword,
          "listDirectoryInGuest",
          this.vmx,
          "/mnt/hgfs",
        ]);
        if (out.split(/\r?\n/).some((line) => line.trim() === want)) {
          visible = true;
          break;
        }
      } catch (err) {
        // Guest not ready yet (tools not up, login pending) — keep polling.
        lastError = err as Error;
      }
      await sleep(2000);
    }
    if (!visible) {
      bus?.emit({ type: "machine.prepare", step: "failed", detail: "hgfs timeout", at: Date.now() });
      throw new Error(
        `/mnt/hgfs/${want} never appeared in the guest within ${timeoutMs}ms` +
          (lastError ? ` (last probe error: ${lastError.message})` : ""),
      );
    }
    bus?.emit({ type: "machine.prepare", step: "hgfs-visible", at: Date.now() });

    // 3. Disable screen blanking permanently. X DPMS would otherwise
    //    black the screen after a few idle minutes — every look the agent
    //    takes then costs a wake-up wiggle it doesn't know it needs.
    //    A login autostart entry survives snapshot reverts (the disk image
    //    keeps it) and re-applies at every login without our help.
    bus?.emit({ type: "machine.prepare", step: "disable-blanking", at: Date.now() });
    await this.writeGuestFile(
      `/home/${this.config.guestUser}/.config/autostart/no-blank.desktop`,
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=No screen blanking",
        "Exec=bash -c 'xset s off; xset -dpms; xset s noblank'",
        "X-GNOME-Autostart-enabled=true",
        "",
      ].join("\n"),
    );

    // 4. Wait for the pinned resolution. Boot starts at whatever the
    //    firmware/BIOS used; autologin runs the xrandr autostart entry,
    //    so hitting the target geometry means the desktop is up.
    if (!this.rfb) throw new Error("prepare() requires an active RFB connection");
    const wantW = this.config.screenWidth ?? 1920;
    const wantH = this.config.screenHeight ?? 1080;
    while (Date.now() < deadline) {
      if (this.rfb.width === wantW && this.rfb.height === wantH) {
        bus?.emit({ type: "machine.prepare", step: "resolution", detail: `${wantW}x${wantH}`, at: Date.now() });
        bus?.emit({ type: "machine.prepare", step: "done", at: Date.now() });
        return;
      }
      await Promise.race([this.rfb.nextUpdate().catch(() => {}), sleep(2000)]);
    }
    bus?.emit({ type: "machine.prepare", step: "failed", detail: "resolution timeout", at: Date.now() });
    throw new Error(
      `framebuffer never settled at ${wantW}x${wantH} (stuck at ${this.rfb.width}x${this.rfb.height})`,
    );
  }

  /**
   * Write a small text file inside the guest via the vmrun guest shell.
   * Parent directories are created; content is printf-escaped single-
   * quoted (inner single quotes close/open around an escaped one).
   */
  private async writeGuestFile(guestPath: string, content: string): Promise<void> {
    const dir = guestPath.slice(0, guestPath.lastIndexOf("/"));
    const quoted = `'${content.replace(/'/g, "'\\''")}'`;
    await vmrun([
      "-gu",
      this.config.guestUser,
      "-gp",
      this.config.guestPassword,
      "runProgramInGuest",
      this.vmx,
      "/bin/bash",
      "-lc",
      `mkdir -p '${dir}' && printf %s ${quoted} > '${guestPath}'`,
    ]);
  }

  /** Graceful disconnect. */
  disconnect(): void {
    this.rfb?.stop();
    this.rfb = undefined;
    this.input = undefined;
  }
}
