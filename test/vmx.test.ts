/**
 * Tests for lossless `.vmx` parsing/mutating, independent-nonpersistent COW
 * disk configuration, VMware `vmrun` seat cloning, and Proctor HTTP provisioning.
 */
import { test, expect } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VmxDocument } from "../src/vmx";
import {
  cloneAndProvisionSeat,
  discoverMotherVms,
  type VmrunExecutor,
} from "../src/vm-provision";
import {
  ContestProctor,
  createVmwareDriver,
  HypervisorRegistry,
  startProctorServer,
  type HypervisorDriver,
} from "../src/proctor/index";

const SAMPLE_MOTHER_VMX = [
  '.encoding = "UTF-8"',
  'config.version = "8"',
  'displayName = "NOI Linux (Mother)"',
  'guestOS = "ubuntu-64"',
  'numvcpus = "6"',
  'memsize = "6144"',
  'nvme0:0.fileName = "NOI Linux (Mother)-000001.vmdk"',
  'nvme0:0.present = "TRUE"',
  'ethernet0.present = "TRUE"',
  'ethernet0.connectionType = "nat"',
  'ethernet0.startConnected = "TRUE"',
  'isolation.tools.hgfs.disable = "TRUE"',
  'sharedFolder0.present = "TRUE"',
  'sharedFolder0.enabled = "TRUE"',
  'sharedFolder0.hostPath = "D:\\old\\mother-share"',
  'sharedFolder0.guestName = "OLD-SHARE"',
  'sharedFolder1.present = "TRUE"',
  'sharedFolder1.hostPath = "D:\\leak\\other-seat"',
  'sharedFolder1.guestName = "LEAK"',
  'sharedFolder.maxNum = "2"',
  'RemoteDisplay.vnc.enabled = "TRUE"',
  'RemoteDisplay.vnc.port = "5900"',
  'RemoteDisplay.vnc.password = "noipwins"',
  'RemoteDisplay.vnc.ip = "127.0.0.1"',
  'RemoteDisplay.vnc.key = "STALE_OBFUSCATED_KEY_HASH=="',
  "",
].join("\r\n");

test("VmxDocument parses, isolates sharedFolder0, sets non-persistent COW disk, and clears stale vnc.key", () => {
  const doc = VmxDocument.parse(SAMPLE_MOTHER_VMX);
  const before = doc.inspect();
  expect(before.displayName).toBe("NOI Linux (Mother)");
  expect(before.numvcpus).toBe(6);
  expect(before.memsizeMb).toBe(6144);
  expect(before.vnc.port).toBe(5900);
  expect(before.sharedFolders).toHaveLength(2);
  expect(before.disks).toEqual([
    { device: "nvme0:0", fileName: "NOI Linux (Mother)-000001.vmdk", mode: undefined },
  ]);

  doc.configureSeat({
    contestantId: "TST-00007",
    hostSubmissionDir: "D:\\oiaic\\submissions\\TST-00007",
    vncPort: 5907,
    vncPassword: "secret",
    nonPersistent: true,
  });

  const out = doc.serialize();
  // Preserves CRLF line endings.
  expect(out).toContain("\r\n");
  // Stale key cache, leaked sharedFolder1, and all virtual NICs must be gone.
  expect(out).not.toContain("RemoteDisplay.vnc.key");
  expect(out).not.toContain("sharedFolder1");
  expect(out).not.toContain("OLD-SHARE");
  expect(out).not.toContain("ethernet0.");

  const reparsed = VmxDocument.parse(out).inspect();
  expect(reparsed.displayName).toBe("OIAIC - TST-00007");
  expect(reparsed.hgfsDisabled).toBe(false);
  expect(reparsed.vnc).toEqual({
    enabled: true,
    ip: "127.0.0.1",
    port: 5907,
    hasPassword: true,
    password: "secret",
  });
  expect(reparsed.sharedFolders).toEqual([
    {
      index: 0,
      present: true,
      enabled: true,
      readAccess: true,
      writeAccess: true,
      hostPath: "D:\\oiaic\\submissions\\TST-00007",
      guestName: "TST-00007",
      expiration: "never",
    },
  ]);
  expect(reparsed.disks).toEqual([
    {
      device: "nvme0:0",
      fileName: "NOI Linux (Mother)-000001.vmdk",
      mode: "independent-nonpersistent",
    },
  ]);
});

test("discoverMotherVms and cloneAndProvisionSeat invoke vmrun clone and rewrite clone .vmx", async () => {
  const tmpRoot = join(process.cwd(), ".tmp-vm-provision-test");
  rmSync(tmpRoot, { recursive: true, force: true });
  const motherDir = join(tmpRoot, "Noilinux-mother");
  const motherVmx = join(motherDir, "NOI Linux (Mother).vmx");
  const destRoot = join(tmpRoot, "oiaic-seats");
  const subDir = join(tmpRoot, "submissions", "TST-00002");
  const problemsDir = join(tmpRoot, "noip-problems");
  mkdirSync(motherDir, { recursive: true });
  mkdirSync(problemsDir, { recursive: true });
  writeFileSync(join(problemsDir, "statement.pdf"), "mock-pdf");
  writeFileSync(motherVmx, SAMPLE_MOTHER_VMX, "utf8");

  const vmrunCalls: string[][] = [];
  const fakeVmrun: VmrunExecutor = async (args) => {
    vmrunCalls.push(args);
    if (args[0] === "listSnapshots") {
      return "Total snapshots: 1\nNOI-Mother-Clean\n";
    }
    if (args[0] === "clone") {
      const [, src, dst] = args;
      copyFileSync(src, dst);
      return "";
    }
    return "";
  };

  try {
    const mothers = await discoverMotherVms({
      searchDirs: [tmpRoot],
      execVmrun: fakeVmrun,
    });
    expect(mothers).toHaveLength(1);
    expect(mothers[0].displayName).toBe("NOI Linux (Mother)");
    expect(mothers[0].snapshots).toEqual(["NOI-Mother-Clean"]);

    const provisioned = await cloneAndProvisionSeat({
      motherVmxPath: motherVmx,
      contestantId: "TST-00002",
      destRootDir: destRoot,
      submissionDir: subDir,
      problemsDir,
      usedPorts: [5901], // 5900 (mother) & 5901 taken -> must allocate 5902
      execVmrun: fakeVmrun,
    });

    expect(provisioned.cloneMode).toBe("linked");
    expect(provisioned.snapshot).toBe("NOI-Mother-Clean");
    expect(provisioned.nonPersistent).toBe(true);
    expect(provisioned.problemsDir).toBe(problemsDir);
    expect(provisioned.rfb).toEqual({
      host: "127.0.0.1",
      port: 5902,
      password: "noipwins",
    });
    expect(existsSync(provisioned.vmxPath)).toBe(true);
    expect(existsSync(subDir)).toBe(true);

    const cloneCall = vmrunCalls.find((c) => c[0] === "clone")!;
    expect(cloneCall).toEqual([
      "clone",
      motherVmx,
      provisioned.vmxPath,
      "linked",
      "-snapshot=NOI-Mother-Clean",
      "-cloneName=OIAIC - TST-00002",
    ]);

    const written = VmxDocument.parse(readFileSync(provisioned.vmxPath, "utf8")).inspect();
    expect(written.sharedFolders).toHaveLength(2);
    expect(written.sharedFolders[0]).toMatchObject({
      guestName: "TST-00002",
      hostPath: subDir,
      readAccess: true,
      writeAccess: true,
    });
    expect(written.sharedFolders[1]).toMatchObject({
      guestName: "problems",
      hostPath: problemsDir,
      readAccess: true,
      writeAccess: false,
    });
    expect(written.vnc.port).toBe(5902);
    expect(written.disks[0].mode).toBe("independent-nonpersistent");

    // Verify ProctorServer uses vendor-neutral HypervisorRegistry (VMware + custom driver side-by-side).
    const qemuMockDriver: HypervisorDriver = {
      kind: "qemu",
      label: "QEMU/KVM (mock)",
      async discoverTemplates() {
        return [
          {
            hypervisor: "qemu",
            id: "/vms/noi-linux.qcow2",
            displayName: "NOI Linux QEMU Base",
            vcpus: 4,
            memoryMb: 4096,
            snapshots: ["clean"],
            vnc: { enabled: true, ip: "127.0.0.1", port: 5900, hasPassword: true },
            sharedFolders: [],
          },
        ];
      },
      async provisionSeat(req) {
        return {
          hypervisor: "qemu",
          seatVmId: `/vms/overlays/${req.contestantId}.qcow2`,
          templateId: req.templateId,
          contestantId: req.contestantId,
          submissionDir: req.submissionDir ?? join(tmpRoot, "submissions", req.contestantId),
          cloneMode: req.cloneMode ?? "linked",
          snapshot: req.snapshot,
          nonPersistent: req.nonPersistent !== false,
          rfb: { host: "127.0.0.1", port: req.vncPort ?? 5950, password: "qemupw" },
        };
      },
      async destroySeat() {},
    };

    const registry = new HypervisorRegistry()
      .register(createVmwareDriver({ searchDirs: [tmpRoot], destRootDir: destRoot, execVmrun: fakeVmrun }), {
        asDefault: true,
      })
      .register(qemuMockDriver);

    const proctor = new ContestProctor({ durationSeconds: 3600, problemsDir, seats: [] });
    const server = startProctorServer(proctor, {
      port: 0,
      hypervisors: registry,
    });
    try {
      const mRes = (await (await fetch(`${server.url}/vms/templates`)).json()) as {
        ok: boolean;
        drivers: { kind: string; label: string }[];
        templates: { hypervisor: string; displayName: string; snapshots: string[] }[];
      };
      expect(mRes.ok).toBe(true);
      expect(mRes.drivers.map((d) => d.kind)).toEqual(["vmware", "qemu"]);
      expect(mRes.templates).toHaveLength(2);
      expect(mRes.templates.map((t) => t.hypervisor)).toEqual(["vmware", "qemu"]);

      // Provision one seat via VMware driver...
      const pVmware = (await (
        await fetch(`${server.url}/vms/provision`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hypervisor: "vmware",
            templateId: motherVmx,
            contestantId: "TST-00003",
            model: "auto/claude-sonnet-5-5",
            submissionDir: join(tmpRoot, "submissions", "TST-00003"),
          }),
        })
      ).json()) as { ok: boolean; provisioned: { hypervisor: string; seatVmId: string; nonPersistent: boolean; rfb: { port: number } } };
      expect(pVmware.ok).toBe(true);
      expect(pVmware.provisioned.hypervisor).toBe("vmware");
      expect(pVmware.provisioned.nonPersistent).toBe(true);
      expect(pVmware.provisioned.rfb.port).toBe(5901);
      // Inherited proctor.problemsDir automatically as read-only sharedFolder1.
      const vmwareSeatVmx = VmxDocument.parse(readFileSync(pVmware.provisioned.seatVmId, "utf8")).inspect();
      expect(vmwareSeatVmx.sharedFolders[1]).toMatchObject({
        guestName: "problems",
        hostPath: problemsDir,
        writeAccess: false,
      });

      // ...and another seat via the custom QEMU driver with zero Proctor changes!
      const pQemu = (await (
        await fetch(`${server.url}/vms/provision`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            hypervisor: "qemu",
            templateId: "/vms/noi-linux.qcow2",
            contestantId: "TST-00004",
            model: "auto/gemini-4-carbon",
          }),
        })
      ).json()) as { ok: boolean; provisioned: { hypervisor: string; seatVmId: string; rfb: { port: number } } };
      expect(pQemu.ok).toBe(true);
      expect(pQemu.provisioned.hypervisor).toBe("qemu");
      expect(pQemu.provisioned.seatVmId).toBe("/vms/overlays/TST-00004.qcow2");

      const st = proctor.getStatus();
      expect(st.seats).toHaveLength(2);
      expect(st.seats[0].vm).toMatchObject({
        hypervisor: "vmware",
        seatVmId: pVmware.provisioned.seatVmId,
        nonPersistent: true,
      });
      expect(st.seats[1].vm).toMatchObject({
        hypervisor: "qemu",
        seatVmId: "/vms/overlays/TST-00004.qcow2",
        nonPersistent: true,
      });
    } finally {
      server.close();
      await proctor.dispose();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
