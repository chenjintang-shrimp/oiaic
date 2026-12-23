/**
 * Offline unit tests for the Microsoft Hyper-V backend:
 *   - X11 keysym → PS/2 Set 1 make/break scancode translation (incl. 0xE0 extended)
 *   - RGB565 → RGBA PNG thumbnail decoding
 *   - Pointer coordinate scaling (0..32767 logical axis & raw pixel mode)
 *   - HypervWmiClient integrated with InputShaper + HidQueue (typing, clicks, scroll, screenshot)
 *   - Hyper-V HypervisorDriver provisioning (differencing VHDX, 64MB FAT32 submission VHDX,
 *     zero NIC, pinned 1920x1080, post-cutoff read-only submission collection, teardown)
 */
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createHypervDriver,
  HypervWmiClient,
  keysymToPs2Scancodes,
  mapPointerCoords,
  rgb565ToPng,
  type HypervSidecarTransport,
  type PowerShellExecutor,
  type SidecarCommand,
} from "../src/hypervisor/index";
import { InputShaper } from "../src/input";
import { HidQueue } from "../src/hid-queue";
import {
  resolveKeyStroke,
  XK_CONTROL_L,
  XK_DELETE,
  XK_RETURN,
  XK_SHIFT_L,
  XK_SUPER_L,
  XK_SUPER_R,
  XK_UP,
} from "../src/keysyms";

const FAST_LIMITS = {
  keyboardEventsPerSecond: 1000,
  keyboardBurst: 200,
  mousePixelsPerSecond: 20000,
  mouseEmitHz: 60,
  scrollClicksPerSecond: 200,
};

test("keysymToPs2Scancodes produces accurate PS/2 Set 1 make/break & 0xE0 extended codes", () => {
  expect(keysymToPs2Scancodes(0x61, true)).toEqual([0x1e]); // 'a' make
  expect(keysymToPs2Scancodes(0x61, false)).toEqual([0x9e]); // 'a' break
  expect(keysymToPs2Scancodes(XK_SHIFT_L, true)).toEqual([0x2a]);
  expect(keysymToPs2Scancodes(XK_SHIFT_L, false)).toEqual([0xaa]);
  expect(keysymToPs2Scancodes(XK_CONTROL_L, true)).toEqual([0x1d]);
  expect(keysymToPs2Scancodes(XK_RETURN, true)).toEqual([0x1c]);
  // Extended keys carry 0xE0 prefix on both make and break
  expect(keysymToPs2Scancodes(XK_UP, true)).toEqual([0xe0, 0x48]);
  expect(keysymToPs2Scancodes(XK_UP, false)).toEqual([0xe0, 0xc8]);
  expect(keysymToPs2Scancodes(XK_DELETE, true)).toEqual([0xe0, 0x53]);
  expect(keysymToPs2Scancodes(XK_DELETE, false)).toEqual([0xe0, 0xd3]);
  expect(resolveKeyStroke("super").keysym).toBe(XK_SUPER_L);
  expect(resolveKeyStroke("win").keysym).toBe(XK_SUPER_L);
  expect(resolveKeyStroke("meta").keysym).toBe(XK_SUPER_L);
  expect(resolveKeyStroke("super_r").keysym).toBe(XK_SUPER_R);
  expect(keysymToPs2Scancodes(XK_SUPER_L, true)).toEqual([0xe0, 0x5b]);
  expect(keysymToPs2Scancodes(XK_SUPER_L, false)).toEqual([0xe0, 0xdb]);
  expect(keysymToPs2Scancodes(XK_SUPER_R, true)).toEqual([0xe0, 0x5c]);
  expect(keysymToPs2Scancodes(XK_SUPER_R, false)).toEqual([0xe0, 0xdc]);
});

test("rgb565ToPng decodes Hyper-V RGB565 thumbnail bytes into a valid PNG", () => {
  // 2x1 image: pure red (0xF800) + pure green (0x07E0) in little-endian RGB565
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(0xf800, 0);
  buf.writeUInt16LE(0x07e0, 2);
  const png = rgb565ToPng(buf, 2, 1);
  expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
    true,
  );
  // IHDR width=2, height=1
  expect(png.readUInt32BE(16)).toBe(2);
  expect(png.readUInt32BE(20)).toBe(1);
});

test("mapPointerCoords scales cleanly between pixel space and 0..32767 logical axis", () => {
  expect(mapPointerCoords(0, 0, 1920, 1080, "logical32767")).toEqual({ x: 0, y: 0 });
  expect(mapPointerCoords(1919, 1079, 1920, 1080, "logical32767")).toEqual({ x: 32767, y: 32767 });
  expect(mapPointerCoords(500, 300, 1920, 1080, "pixels")).toEqual({ x: 500, y: 300 });
});

test("HypervWmiClient integrates with InputShaper & HidQueue for typing, clicks, scroll, and screenshots", async () => {
  const sent: SidecarCommand[] = [];
  const fakeTransport: HypervSidecarTransport = {
    send(cmd) {
      sent.push(cmd);
    },
    async request(cmd) {
      sent.push(cmd);
      if (cmd.type === "screenshot") {
        const rgb565 = Buffer.alloc(cmd.width * cmd.height * 2, 0x1f); // pure blue
        return {
          id: cmd.id,
          ok: true,
          rgb565Base64: rgb565.toString("base64"),
          width: cmd.width,
          height: cmd.height,
        };
      }
      return { id: cmd.id, ok: true };
    },
    close() {},
  };

  const client = new HypervWmiClient({
    vmName: "oiaic-test",
    width: 100,
    height: 50,
    coordMode: "logical32767",
    transport: fakeTransport,
  });

  const shaper = new InputShaper(client, FAST_LIMITS);
  const queue = new HidQueue(client, shaper);

  queue.enqueueType("A\n");
  queue.enqueueClick(50, 25, "left", 1);
  queue.enqueueClick(50, 25, "right", 1);
  queue.enqueueScroll("down", 2);
  await queue.whenIdle();

  // Typing "A\n" => Shift down, a down, a up, Shift up, Enter down, Enter up
  const scancodes = sent
    .filter((c): c is Extract<SidecarCommand, { type: "scancodes" }> => c.type === "scancodes")
    .map((c) => c.bytes);
  expect(scancodes).toEqual([[0x2a], [0x1e], [0x9e], [0xaa], [0x1c], [0x9c]]);

  // Left click emits buttonIndex=1, right click emits buttonIndex=2 (verified on Hyper-V WMI v2)
  const buttons = sent.filter(
    (c): c is Extract<SidecarCommand, { type: "button" }> => c.type === "button",
  );
  expect(buttons).toEqual([
    { type: "button", buttonIndex: 1, isDown: true },
    { type: "button", buttonIndex: 1, isDown: false },
    { type: "button", buttonIndex: 2, isDown: true },
    { type: "button", buttonIndex: 2, isDown: false },
  ]);

  // Native scroll emits two delta=-1 events
  const scrolls = sent.filter(
    (c): c is Extract<SidecarCommand, { type: "scroll" }> => c.type === "scroll",
  );
  expect(scrolls).toEqual([
    { type: "scroll", delta: -1 },
    { type: "scroll", delta: -1 },
  ]);

  // Screenshot returns a valid 100x50 PNG decoded from RGB565
  const png = await client.screenshot();
  expect(png.readUInt32BE(16)).toBe(100);
  expect(png.readUInt32BE(20)).toBe(50);

  client.stop();
});

test("createHypervDriver discovers mother VHDX, provisions differencing + submission disks, and collects submissions", async () => {
  const tmpRoot = join(process.cwd(), ".tmp-hyperv-test");
  rmSync(tmpRoot, { recursive: true, force: true });
  const motherDir = join(tmpRoot, "hyperv-mother");
  const motherVhdx = join(motherDir, "NOI-Linux-Mother.vhdx");
  const destRoot = join(tmpRoot, "oiaic-seats");
  const subDir = join(tmpRoot, "submissions", "TST-HV-1");
  const problemsDir = join(tmpRoot, "noip-problems");
  mkdirSync(motherDir, { recursive: true });
  mkdirSync(problemsDir, { recursive: true });
  writeFileSync(join(problemsDir, "a.pdf"), "mock-statement");
  writeFileSync(motherVhdx, "mock-vhdx-parent");

  const scripts: string[] = [];
  const fakePs: PowerShellExecutor = async (script) => {
    scripts.push(script);
    if (script.includes("ConvertTo-Json")) {
      return JSON.stringify([
        {
          Name: "NOI-Linux-Mother",
          Gen: 1,
          CPU: 6,
          MemMB: 6144,
          Disks: [],
          Snaps: ["clean"],
        },
      ]);
    }
    // Simulate creation of submission.vhdx during provision so collectSubmission sees it.
    if (script.includes("submission.vhdx") && script.includes("New-VHD")) {
      const subVhdx = join(destRoot, "TST-HV-1", "submission.vhdx");
      mkdirSync(join(destRoot, "TST-HV-1"), { recursive: true });
      writeFileSync(subVhdx, "mock-submission-vhdx");
    }
    if (script.includes("$vm.State")) return "Running\n";
    return "";
  };

  const driver = createHypervDriver({
    searchDirs: [tmpRoot],
    destRootDir: destRoot,
    execPowerShell: fakePs,
  });

  try {
    const templates = await driver.discoverTemplates();
    expect(templates).toHaveLength(1);
    expect(templates[0].hypervisor).toBe("hyperv");
    expect(templates[0].id).toBe(motherVhdx);
    expect(templates[0].displayName).toBe("NOI-Linux-Mother");
    expect(templates[0].guestOS).toBe("linux (Gen 1)");
    expect(templates[0].vcpus).toBe(6);
    expect(templates[0].memoryMb).toBe(6144);
    expect(templates[0].snapshots).toEqual(["clean"]);

    const provisioned = await driver.provisionSeat({
      templateId: motherVhdx,
      contestantId: "TST-HV-1",
      submissionDir: subDir,
      problemsDir,
    });

    expect(provisioned.hypervisor).toBe("hyperv");
    expect(provisioned.cloneMode).toBe("linked");
    expect(provisioned.nonPersistent).toBe(true);
    expect(provisioned.problemsDir).toBe(problemsDir);
    expect(provisioned.transport).toEqual({
      kind: "hyperv-wmi",
      vmName: "oiaic-TST-HV-1",
      width: 1920,
      height: 1080,
      coordMode: "pixels",
    });
    expect(existsSync(provisioned.seatVmId)).toBe(true);

    const provScript = scripts.find((s) => s.includes("-Differencing")) ?? "";
    expect(provScript).toContain("IsReadOnly -Value $true");
    expect(provScript).toContain("-Differencing");
    expect(provScript).toContain("-Generation 1 -MemoryStartupBytes (6144 * 1MB)");
    expect(provScript).toContain("Set-VMProcessor -VMName 'oiaic-TST-HV-1' -Count 6");
    expect(provScript).toContain("Remove-VMNetworkAdapter");
    expect(provScript).toContain("Set-VMVideo -VMName 'oiaic-TST-HV-1' -ResolutionType Single -HorizontalResolution 1920 -VerticalResolution 1080");
    expect(provScript).toContain("NewFileSystemLabel 'OIAIC_SUB'");
    expect(provScript).toContain("$probDest = \"$($part.DriveLetter):\\problems\"");
    expect(provScript).toContain(problemsDir);

    expect(await driver.isRunning!(provisioned.seatVmId)).toBe(true);

    await driver.collectSubmission!(provisioned.seatVmId, "TST-HV-1", subDir);
    const collectScript = scripts[scripts.length - 1];
    expect(collectScript).toContain("Stop-VM -Name 'oiaic-TST-HV-1' -Force");
    expect(collectScript).toContain("Mount-VHD");
    expect(collectScript).toContain("-ReadOnly");
    expect(collectScript).toContain("Dismount-VHD");

    await driver.destroySeat(provisioned.seatVmId);
    expect(existsSync(join(destRoot, "TST-HV-1"))).toBe(false);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
