# Microsoft Hyper-V Support Research for `oiaic`

> **Scope**: Primary-source technical investigation into adding a Microsoft Hyper-V backend (`src/hypervisor/hyperv.ts` + display/HID transport) to `oiaic`, matching or strengthening its existing NOI Linux 2.0 (Ubuntu 20.04, Linux kernel 5.4) computer-use evaluation runtime currently built on VMware Workstation + RFB (VNC) + HGFS shared folders.
>
> **Architecture Baseline**: Audited against `docs/contest-runtime-design.md`, `src/hypervisor/types.ts`, `src/hypervisor/vmware.ts`, `src/hypervisor/index.ts`, `src/rfb.ts`, `src/input.ts`, `src/hid-queue.ts`, `src/keysyms.ts`, `src/vm.ts`, `src/contest/runtime.ts`, `src/contest/tools.ts`, `src/proctor/protocol.ts`, and `src/proctor/worker.ts`.

---

## Executive Summary & Recommended Architecture

Adding first-class Microsoft Hyper-V support to `oiaic` is technically feasible **without weakening the cheating boundary** (no guest agent, no guest IP network, no clipboard/shell channel, strictly hypervisor-level pixels in + virtual HID out), and eliminates VMware Workstation licensing/host-VBS conflicts on Windows 10/11 Pro/Enterprise hosts.

However, Hyper-V differs from VMware Workstation in four foundational ways that shape the design:

1. **No built-in RFB/VNC server**: Hyper-V exposes hypervisor-level console pixels and HID through two native mechanisms — **WMI v2 (`root\virtualization\v2`)** and **VMConnect / RDP over VMBus (`localhost:2179` + MS-RDPEPS Preconnection BLOB)** — neither of which speaks RFB.
2. **No VMware HGFS equivalent**: Hyper-V does not provide a host-to-guest bidirectional shared folder protocol for standard Linux VMs (`Copy-VMFile` / `hv_fcopy` is strictly one-way Host → Guest; Plan 9 / 9P over `hv_sock` is WSL 2-specific).
3. **Host-side `Mount-VHD` exclusive locks & elevation**: An air-gapped per-seat **Submission VHDX** gives an even stronger cheating boundary than VMware HGFS (zero NICs, zero guest daemons), but Windows cannot mount a VHDX while a running VM holds an exclusive lock on it — extraction happens cleanly after graceful ACPI shutdown at cutoff, and requires elevated Administrator privileges.
4. **Linux 5.4 `hyperv_fb` resolution math**: In Linux kernel 5.4 (`drivers/video/fbdev/hyperv_fb.c`), the synthetic framebuffer driver hardcodes an 8 MiB VRAM ceiling (`SYNTHVID_FB_SIZE_WIN8 = 8,388,608` bytes) and ignores `Set-VMVideo` at runtime. Full HD `1920×1080` at 32bpp (`8,294,400` bytes) fits with ~94 KiB to spare, **provided** the kernel boot parameter `video=hyperv_fb:1920x1080` is baked into GRUB alongside host-side `Set-VMVideo -ResolutionType Single`.

### Recommended Target Stack

| Subsystem | Recommended Hyper-V Design | Why |
| :--- | :--- | :--- |
| **Seat Provisioning (COW)** | Read-only golden `.vhdx` + fresh per-seat differencing `.vhdx` (`New-VHD -Differencing`) | Instant provisioning, zero double-disk footprint, zero `.avhdx` checkpoint merge overhead, exact analogue to VMware `independent-nonpersistent`. |
| **VM Generation** | **Generation 1 (BIOS)** for unmodified BIOS/MBR NOI Linux 2.0 `.vmdk`; **Generation 2 (UEFI)** if converted to GPT/ESP | Avoids fragile partition conversion on first bring-up; Gen 2 is cleaner long-term with `Set-VMFirmware -SecureBootTemplate "MicrosoftUEFICertificateAuthority"` (or Secure Boot Off). |
| **Network Isolation** | `Remove-VMNetworkAdapter` (zero virtual NICs) | Physically air-gapped guest; stronger than disconnected NIC or isolated switch. |
| **Pinned 1920×1080 Display** | Host `Set-VMVideo -ResolutionType Single -HorizontalResolution 1920 -VerticalResolution 1080` **+** Guest GRUB `video=hyperv_fb:1920x1080` | Pins both UEFI/host display head and Linux 5.4 `hyperv_fb` framebuffer. |
| **Perception & HID (Phase 1)** | Persistent native WMI v2 sidecar (`.NET`/C# over NDJSON stdio) calling `GetVirtualSystemThumbnailImage` + `Msvm_Keyboard` + `Msvm_SyntheticMouse` | Zero guest agent, zero stored Windows credentials, ~200 lines of C#, direct hypervisor access. *(Gate on Phase 0 empirical checks for 1920×1080 RGB565 sharpness and mouse coordinate space.)* |
| **Perception & HID (Phase 2 Upgrade)** | Headless **VMBus RDP (`localhost:2179`) Basic Session** sidecar via **FreeRDP (`libfreerdp3`)** or **IronRDP** using Windows SSPI | Full 24/32-bit color (no RGB565 quantization), incremental dirty-rect updates, unified low-latency HID stream, still zero guest agent / zero guest network. |
| **Submission Channel** | Dedicated per-seat **64 MB dynamic FAT32/exFAT VHDX** attached on SCSI, pre-populated with empty `/<contestantId>` dir, auto-mounted at `/mnt/hgfs` via `fstab` (`LABEL=OIAIC_SUB`, `flush`/`sync`) | 100% air-gapped, zero guest daemon, preserves `/mnt/hgfs/<contestantId>` path compatibility; extracted post-cutoff via `Stop-VM` → `Mount-VHD -ReadOnly` → SHA-256 snapshot → `Dismount-VHD`. |
| **Codebase Integration** | Introduce `DisplayHidClient` interface (`src/display-hid.ts`), generalize `ProvisionedSeatVm` & `WorkerInitConfig`, add `collectSubmission()` hook on `HypervisorDriver`, register `createHypervDriver()` | Keeps `InputShaper`, `HidQueue`, `ContestAgent`, `Proctor`, and `RfbClient` decoupled from transport specifics. |

---

## 1. COW / Differencing Disks & Provisioning

### 1.1 Differencing VHDX Provisioning vs. Checkpoints

Hyper-V natively supports Copy-on-Write (COW) storage through **differencing VHDX disks** created with `New-VHD` [[MS-NewVHD]](#references):

```powershell
# 1. Lock golden parent image at the filesystem level so nothing can mutate it
Set-ItemProperty -Path "D:\oiaic-images\noi-linux-2.0.vhdx" -Name IsReadOnly -Value $true

# 2. Create a tiny (~4 MB initial) COW child VHDX per seat
New-VHD -Path "D:\oiaic-seats\seat-01\os-diff.vhdx" `
        -ParentPath "D:\oiaic-images\noi-linux-2.0.vhdx" `
        -Differencing

# 3. Create the seat VM with NO default disk and NO network switch
New-VM -Name "oiaic-seat-01" `
       -Generation 1 `
       -MemoryStartupBytes 4GB `
       -NoVHD `
       -Path "D:\oiaic-seats\seat-01\vm"

# 4. Strip the default disconnected NIC so the guest has zero network hardware
Remove-VMNetworkAdapter -VMName "oiaic-seat-01"

# 5. Configure CPU, fixed RAM (disable dynamic ballooning for deterministic contest timing), and attach disks
Set-VMProcessor -VMName "oiaic-seat-01" -Count 4
Set-VMMemory    -VMName "oiaic-seat-01" -DynamicMemoryEnabled $false
Add-VMHardDiskDrive -VMName "oiaic-seat-01" -ControllerType IDE -ControllerNumber 0 -ControllerLocation 0 `
                    -Path "D:\oiaic-seats\seat-01\os-diff.vhdx"
```

**Parent VHDX read-only protection**: `New-VHD` does not expose a `-ReadOnly` flag for the parent [[MS-NewVHD]](#references), but Hyper-V requires the parent VHDX in any differencing chain to remain completely unmodified — mounting or booting the parent directly updates its internal header/timestamp and invalidates every child differencing disk. Setting the Windows Read-Only attribute (`IsReadOnly = $true`) and optionally an NTFS deny-write ACL on the golden `.vhdx` enforces immutability at the host OS layer.

**Fresh differencing VHDX per run vs. `Checkpoint-VM` / `Restore-VMSnapshot`**:

| Aspect | Fresh Differencing VHDX per Run (`New-VHD -Differencing`) | `Checkpoint-VM` / `Restore-VMSnapshot` [[MS-CheckpointVM]](#references)[[MS-RestoreVMSnapshot]](#references) |
| :--- | :--- | :--- |
| **Disk footprint** | Zero double-disk copy; each seat starts at ~4 MB and stores only dirty 2 MB/32 MB VHDX blocks. | Creates `.avhdx` differencing chains + VM config/saved-state files (`.vmrs` up to full RAM size if taken while running). |
| **Reset / Teardown** | `Stop-VM` → `Remove-VM -Force` → delete `os-diff.vhdx` (instant; zero VHDX merge I/O). | `Restore-VMSnapshot` is fast, but deleting checkpoints triggers background `.avhdx` merges; Standard vs. Production checkpoints have different semantics (Production uses `hv_vss_daemon` freeze and drops RAM state [[MS-Checkpoints]](#references)). |
| **Multi-seat scaling** | Clean 1-parent → *N*-children fan-out; each seat has an isolated VM GUID and independent child `.vhdx`. | Checkpoints belong to a single VM instance, not cross-VM clones. |
| **Warm-boot advantage** | Cold boot per run (~15–30 s on SSD). | A **Standard Checkpoint** taken after desktop autologin restores RAM + framebuffer state in ~2–4 s (note: clock jump inside guest must be handled). |

**Recommendation**: Use **fresh differencing VHDX per seat** as the default `cloneMode: "linked"` + `nonPersistent: true` implementation (matching VMware's `linked` clone + `independent-nonpersistent` behavior). Optionally support a `Standard` checkpoint on a single-seat local dev loop if sub-5s reset latency is desired later.

### 1.2 Migrating NOI Linux 2.0 (`.vmdk` → `.vhdx`) & Generation 1 vs. Generation 2

**Disk conversion**: `qemu-img` supports direct VMDK-to-VHDX conversion [[QEMU-Img]](#references):

```bash
# If the VMware golden VM has snapshots or split extents, point at the leaf descriptor .vmdk
# (or consolidate snapshots in VMware first). Default subformat is dynamic.
qemu-img convert -p -f vmdk -O vhdx -o subformat=dynamic noi-linux-2.0.vmdk noi-linux-2.0.vhdx
```

**Guest driver & initramfs preparation (before freezing the golden `.vhdx`)**:
- Ubuntu 20.04 LTS ships **built-in Linux Integration Services (LIS)** in kernel 5.4 (`hv_vmbus`, `hv_storvsc`, `hv_utils`, `hyperv_fb`, `hid_hyperv`, `hyperv_keyboard`, `hv_sock`) [[MS-UbuntuLIS]](#references). Microsoft explicitly states **not** to install the legacy downloadable LIS package on Ubuntu.
- **Gotcha — initramfs module pruning**: If the NOI Linux 2.0 VMware image was built with `MODULES=dep` or stripped Hyper-V storage drivers from initramfs, booting on Hyper-V SCSI/VMBus can drop to `(initramfs)` unable to mount root. Before converting (or via a one-time Gen 1 IDE boot), ensure `/etc/initramfs-tools/modules` includes `hv_vmbus`, `hv_storvsc`, `hv_utils`, `hyperv_keyboard`, `hid_hyperv`, `hyperv_fb`, then run `sudo update-initramfs -u`.
- Also bake the `no-blank.desktop` autostart entry (`xset s off; xset -dpms; xset s noblank`), GRUB `video=hyperv_fb:1920x1080`, and the submission VHDX `/etc/fstab` entry into the golden image once, removing the need for runtime guest-shell injection (`vmrun runProgramInGuest`) during seat boot.

**Generation 1 vs. Generation 2** [[MS-Gen1vsGen2]](#references)[[MS-Gen2Sec]](#references):

| Criterion | Generation 1 (BIOS) | Generation 2 (UEFI) |
| :--- | :--- | :--- |
| **Boot firmware & disk** | Legacy PC-AT BIOS; boots MBR/GPT from **IDE** (`ControllerType IDE`, controller 0, location 0). | UEFI 2.3.1+; boots GPT with FAT32 EFI System Partition (ESP) directly from **SCSI**. |
| **Migrating existing BIOS `.vmdk`** | **Drop-in boot** (no partition table or GRUB-EFI rewrite required). | Requires GPT conversion + ESP (`/boot/efi`) + `grub-efi-amd64` + `shim-signed`. |
| **Secure Boot** | Not supported. | Enabled by default with **Microsoft Windows** template — **will block Ubuntu boot** unless switched to `MicrosoftUEFICertificateAuthority` or disabled [[MS-SetVMFirmware]](#references):<br>`Set-VMFirmware -VMName <vm> -EnableSecureBoot On -SecureBootTemplate "MicrosoftUEFICertificateAuthority"` |
| **Synthetic video / HID** | Uses `hyperv_fb` (via PCI device `0x1414:0x5353`) + `hid_hyperv` + `hyperv_keyboard` [[Linux-HypervFB]](#references). | Uses `hyperv_fb` (via UEFI GOP handoff + `vmbus_allocate_mmio`) + `hid_hyperv` + `hyperv_keyboard` [[Linux-HypervFB]](#references). |
| **Secondary disk hot/clean attachment** | Supports SCSI controller alongside IDE boot disk (attach submission VHDX on SCSI). | All disks on SCSI. |

**Recommendation**: Inspect the existing NOI Linux 2.0 VMDK partition layout first. If it is MBR/BIOS (typical for official NOI Linux 2.0 `.ova`/`.vmdk` distributions), start with **Generation 1** (IDE boot disk + SCSI submission disk) to avoid modifying the official image's bootloader; support `generation: 1 | 2` as a driver option so UEFI/Gen 2 images work with `MicrosoftUEFICertificateAuthority` automatically.

### 1.3 Network Isolation

`New-VM` without `-SwitchName` creates a single synthetic network adapter in a disconnected (`Not Connected`) state [[MS-NewVM]](#references). Calling `Remove-VMNetworkAdapter -VMName <seat>` [[MS-RemoveVMNet]](#references) deletes the virtual NIC entirely from the VM hardware configuration, guaranteeing zero Ethernet devices (`eth0`/`ens*`) exist inside the guest kernel.

---

## 2. Hypervisor-Level Perception (Framebuffer) & HID Injection

`oiaic`'s cheating boundary (`docs/contest-runtime-design.md`) requires that the model's **only** input channel is VM screen pixels and its **only** output channel is hypervisor-level virtual HID, with **no guest agent** and **no guest IP network**. We evaluated all three Hyper-V mechanisms against primary sources.

### 2.1 Path A: Hyper-V WMI v2 (`root\virtualization\v2`)

Every Hyper-V VM exposes virtual display, keyboard, and mouse objects in the `root\virtualization\v2` WMI namespace hosted by `vmms.exe` (available since Windows 8 / Server 2012; subject to UAC filtering [[MS-UACWMI]](#references)).

#### Keyboard: `Msvm_Keyboard` [[MS-MsvmKeyboard]](#references)

Always present on every VM (`DeviceID = "Microsoft:<GUID>"`). Exposes two distinct input encodings:

| Method | MOF Signature | Input Vocabulary & Semantics |
| :--- | :--- | :--- |
| **`PressKey`** [[MS-PressKey]](#references) | `uint32 PressKey([in] uint32 keyCode)` | **Win32 Virtual-Key codes** (`VK_*`, e.g., `0x0D` `VK_RETURN`, `0x41` `'A'`, `0xA0` `VK_LSHIFT`) [[MS-VKCodes]](#references). Leaves key down. Automatically remaps generic `VK_SHIFT` (16), `VK_CONTROL` (17), `VK_MENU` (18) → `VK_LSHIFT` (160), `VK_LCONTROL` (162), `VK_LMENU` (164) because generic codes are not physical keys. |
| **`ReleaseKey`** [[MS-ReleaseKey]](#references) | `uint32 ReleaseKey([in] uint32 keyCode)` | **Win32 Virtual-Key codes** (`VK_*`). Releases key. |
| **`TypeKey`** [[MS-TypeKey]](#references) | `uint32 TypeKey([in] uint32 keyCode)` | **Win32 Virtual-Key codes** (`VK_*`). Equivalent to `PressKey` + `ReleaseKey`. |
| **`TypeScancodes`** [[MS-TypeScancodes]](#references) | `uint32 TypeScancodes([in] uint8 Scancodes[])` | **Raw PS/2 Set 1 hardware scan codes** (`uint8[]`), including `0xE0` extended prefixes and `0x80 | make` break codes. |
| **`IsKeyPressed` / `Reset` / `TypeText`** | `IsKeyPressed([in] uint32 keyCode, [out] boolean isPressed)` | Query/reset state. (`TypeText` bypasses per-event pacing and must **not** be used by `InputShaper`.) |

**Key takeaway for `oiaic`**: `PressKey` and `ReleaseKey` take **Windows Virtual-Key codes**, *not* X11 keysyms and *not* PS/2 scan codes. Because `oiaic`'s `InputShaper` (`src/input.ts`) emits individual key-down / key-up events with X11 keysyms (`src/keysyms.ts`) to preserve honest token-bucket accounting (e.g., Shift down → base key down → base key up → Shift up), a WMI v2 transport should maintain a deterministic `keysym → Win32 VK` table (or `keysym → PS/2 Set 1 make/break scancodes` via `TypeScancodes`, which also avoids any host keyboard-layout translation quirks in `vmms.exe` when mapping OEM punctuation keys `VK_OEM_*`).

#### Mouse: `Msvm_SyntheticMouse` [[MS-MsvmMouse]](#references)

Represents the VMBus synthetic HID mouse (`AbsoluteCoordinates = True`, `NumberOfButtons = 5`), bound by Linux's built-in `hid_hyperv` driver (`drivers/hid/hid-hyperv.c` [[Linux-HidHyperv]](#references)):

| Method | MOF Signature | Verified Primary-Source Semantics |
| :--- | :--- | :--- |
| **`SetAbsolutePosition`** [[MS-SetAbsPos]](#references) | `uint32 SetAbsolutePosition([in] sint32 horizontalPosition, [in] sint32 verticalPosition)` | Microsoft Learn states *"in pixels"* (`sint32`). **Critical verification caveat below.** |
| **`SetButtonState`** [[MS-SetBtnState]](#references) | `uint32 SetButtonState([in] uint32 buttonIndex, [in] boolean isDown)` | **1-based** `buttonIndex` (`1` = primary/left, `2` = secondary/right, `3` = middle; verify 2 vs. 3 mapping against Linux `hid_hyperv` in Phase 0). |
| **`SetScrollPosition`** [[MS-SetScrollPos]](#references) | `uint32 SetScrollPosition([in] sint32 scrollPositionDelta)` | Relative `sint32` scroll wheel delta (positive = up/forward, negative = down/backward; verify sign & step magnitude e.g. `±1` vs `±120` on Linux guest in Phase 0). |
| **`ClickButton` / `GetButtonState` / `Reset`** | `uint32 ClickButton([in] uint32 buttonIndex)` | Helpers; `InputShaper` needs `SetButtonState` for drags and `releaseAllHeld()`. |

**Critical Gotcha #1 — `SetAbsolutePosition` Coordinate Space**:
Microsoft Learn's `SetAbsolutePosition` reference literally documents `horizontalPosition` and `verticalPosition` as *"in pixels"* (and notably contains a copy-paste bug in its own return-value description: *"failure to alter the scroll position"*) [[MS-SetAbsPos]](#references). Meanwhile, Hyper-V's underlying VMBus synthetic HID mouse report descriptor operates on a 15-bit normalized logical coordinate space (`0..32767` or `1..32767`). Depending on whether `vmms.exe` scales pixel coordinates internally using `Msvm_VideoHead` (`CurrentHorizontalResolution` × `CurrentVerticalResolution`) or forwards values directly into the HID logical range, passing `1920×1080` pixel coordinates vs. `0..32767` normalized coordinates will either move to the exact pixel, move to the top-left ~6% of the screen, or return `32773` (`Invalid parameter`). **This must be verified empirically in Phase 0** with a 10-line PowerShell test against the booted Linux VM.

**Critical Gotcha #2 — Pre-OS State**:
`Msvm_SyntheticMouse` only becomes active after the Linux kernel loads `hid_hyperv`. During BIOS/UEFI or GRUB, calls return `32775` (`Invalid state for this operation`). `oiaic` only clicks after the 1920×1080 X11 desktop is up, so this is non-blocking, but `connect()`/`prepare()` must tolerate `32775` during boot.

#### Framebuffer Capture: `GetVirtualSystemThumbnailImage` [[MS-GetThumb]](#references)

Exposed on `Msvm_VirtualSystemManagementService`:

```mof
uint32 GetVirtualSystemThumbnailImage(
  [in]  CIM_VirtualSystemSettingData REF TargetSystem,
  [in]  uint16                           WidthPixels,
  [in]  uint16                           HeightPixels,
  [out] uint8                            ImageData[]
);
```

- **Active resolution discovery**: Query `Msvm_VideoHead.CurrentHorizontalResolution` and `Msvm_VideoHead.CurrentVerticalResolution` [[MS-MsvmVideoHead]](#references) associated with the VM's `Msvm_ComputerSystem` to verify the guest has reached `1920×1080`.
- **Pixel format**: Raw little-endian **RGB565** (`uint8[]` of length `WidthPixels * HeightPixels * 2`). Converting RGB565 to RGBA for `oiaic`'s existing `encodePng()` (`src/png.js`) is trivial bit-unpacking (`R = ((p >> 11) & 0x1f) * 255 / 31`, `G = ((p >> 5) & 0x3f) * 255 / 63`, `B = (p & 0x1f) * 255 / 31`) — identical in structure to `RfbClient.framebufferToPng()` (`src/rfb.ts:416-437`).
- **Resolution limits**: Both `WidthPixels` and `HeightPixels` are `uint16` (theoretical ceiling 65,535; `1920×1080` requires 4,147,200 bytes ≈ 3.96 MiB). No documented low-resolution cap exists in the WMI schema, **but** practical sharpness at 1920×1080 (ensuring `vmms.exe` samples the full `Msvm_VideoHead` surface rather than upscaling a smaller internal thumbnail) and per-frame latency must be confirmed in Phase 0.
- **Performance / IPC constraint**: Spawning `powershell.exe` per HID event or screenshot takes 300–800 ms and is **completely unusable** for `InputShaper`'s 60 Hz mouse interpolation (`16.7 ms/step`) and 20 events/s keyboard token bucket. A **persistent WMI v2 sidecar process** (e.g., a small .NET 8 / C# binary using `System.Management` or `Microsoft.Management.Infrastructure` over stdin/stdout NDJSON, keeping open `ManagementObject` handles to `Msvm_Keyboard`, `Msvm_SyntheticMouse`, and `Msvm_VirtualSystemManagementService`) drops WMI method invocation overhead to ~1–5 ms per HID call and avoids repeated PowerShell startup.

---

### 2.2 Path B: Native VMConnect / RDP over VMBus (`localhost:2179`)

Hyper-V's Virtual Machine Management Service (`vmms.exe`) exposes a native RDP listener on **TCP port 2179** on the host, allowing direct out-of-band console access to any VM without any guest network stack or guest RDP server.

#### Wire Protocol & Basic vs. Enhanced Session Mode

1. **Session Selection (`[MS-RDPEPS]`)**: Immediately after opening TCP `127.0.0.1:2179` (within a mandatory 10-second timeout), the client transmits an **`RDP_PRECONNECTION_PDU_V2`** packet before starting the standard `[MS-RDPBCGR]` handshake [[MS-RDPEPS-Overview]](#references)[[MS-RDPEPS-V2]](#references):
   - `cbSize` (`uint32`): `18 + (cchPCB * 2)`
   - `Flags` (`uint32`): `0x00000000`
   - `Version` (`uint32`): `0x00000002`
   - `Id` (`uint32`): `0`
   - `cchPCB` (`uint16`): UTF-16 character count (including null terminator)
   - `wszPCB` (`WCHAR[]`): Target VM GUID string (`(Get-VM -Name <seat>).Id.Guid`)
2. **Authentication & Transport (`[MS-RDPBCGR]`)** [[MS-RDPBCGR]](#references): `vmms.exe` requires **CredSSP / NLA** (TLS + SPNEGO/NTLM/Kerberos) authenticating as a Windows host account in `Hyper-V Administrators` (or local `Administrators`).
3. **Basic Session Mode vs. Enhanced Session Mode** [[MS-VMConnect]](#references):
   - **Basic Session Mode** (`wszPCB = "<VM-GUID>"`, *without* `;EnhancedMode=1`): Operates strictly at the **hypervisor video/HID layer** (`hyperv_fb` + virtual keyboard/mouse). Requires **zero guest XRDP, zero guest agent, zero guest network**, works on Linux guests from BIOS/UEFI through X11, disables clipboard/drive redirection (matching `oiaic`'s cheating boundary!), and streams incremental full-color (24/32-bit) framebuffer updates plus native scancode/pointer input over one socket.
   - **Enhanced Session Mode** (`wszPCB = "<VM-GUID>;EnhancedMode=1"`): Connects over `hv_sock` to an RDP server *inside* the guest (Windows RDS or Linux `xrdp` over `vsock`), enabling clipboard and drive redirection. **Incompatible with `oiaic`'s cheating boundary** (requires guest `xrdp` daemon + exposes clipboard/resource channels) and unnecessary for pinned 1920×1080.

#### Headless Client Feasibility

- **FreeRDP (`libfreerdp` / `xfreerdp` / `wfreerdp`)** natively implements Hyper-V VMConnect via `/vmconnect:<VM-GUID>` (verified in upstream `FreeRDP/client/common/cmdline.c` [[FreeRDP-Cmdline]](#references)), automatically targeting port 2179, sending `RDP_PRECONNECTION_PDU_V2`, and handling CredSSP/NLA + bitmap decoding. A minimal headless C/C++ wrapper using `libfreerdp3` (without any Win32/X11 GUI window) or a Rust helper built on **IronRDP** (`ironrdp-connector` + `ironrdp-graphics` + Windows SSPI via `sspi-rs`) can connect headlessly to `127.0.0.1:2179`, maintain an RGBA framebuffer in memory, inject RDP Fast-Path scancode/pointer events, and either speak `oiaic`'s NDJSON protocol or expose a loopback RFB (VNC) bridge on `127.0.0.1:<port>`!
- **Key trade-off**: Because `vmms.exe` mandates CredSSP/NLA, a pure-TypeScript client (like the 438-line `src/rfb.ts`) is **impractical** to write and maintain from scratch (TLS + ASN.1/DER + SPNEGO/NTLM + RDP MCS/Fast-Path/RLE/RemoteFX decoders). Using `libfreerdp` or `IronRDP` (with Windows SSPI current-user credentials so no plaintext host password is needed) is clean and production-grade, at the cost of a compiled native binary dependency.

---

### 2.3 Path C: Hyper-V Sockets (`hv_sock` / `AF_VSOCK`)

Hyper-V Sockets provide a zero-IP-network, VMBus-backed byte stream (`SOCK_STREAM`) between the Windows host (`AF_HYPERV`) and Linux guests (`AF_VSOCK` with `VMADDR_CID_HOST = 2`) [[MS-HVSocket]](#references).

- **Ubuntu 20.04 / Linux 5.4 support**: Confirmed built into mainline Linux 5.4 (`net/vmw_vsock/hyperv_transport.c`, `CONFIG_VSOCKET=y`, `CONFIG_HYPERV_VSOCKETS=y`, module `hv_sock`) [[Linux-HVSock]](#references).
- **Port-to-GUID mapping**: Windows registers a service GUID under `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Virtualization\GuestCommunicationServices\<GUID>` using the Microsoft Linux template `{00000000-facb-11e6-bd58-64006a7986d3}`, replacing the leading 8 hex digits with the Linux `svm_port` in hex (e.g., port `5900` = `0x0000170c` → `{0000170c-facb-11e6-bd58-64006a7986d3}`) [[MS-HVSocket]](#references).
- **Why NOT recommended for `oiaic` perception/HID**:
  1. **Violates strict zero-guest-agent boundary**: Requires running an X11 VNC server (e.g., `x11vnc` or `tigervnc` wrapped over `socat VSOCK-LISTEN:...`) inside the Linux guest. A contestant with shell access inside the NOI Linux VM can inspect `ps aux`, `/proc`, or kill/tamper with the guest VNC server.
  2. **No boot/pre-X11 visibility**: Blind until Xorg and the guest daemon start.
  3. **XTest vs. hardware HID**: Injects X11 synthetic events rather than kernel-level virtual hardware HID events.
  4. **Microsoft's own limitation note**: Official docs explicitly state *"Data stream only; No block memory (not the best for backup/video)"* [[MS-HVSocket]](#references).

---

### 2.4 Perception & HID Decision Matrix

| Criterion | Path A: WMI v2 (`root\virtualization\v2`) | Path B: VMBus RDP (`localhost:2179` Basic Mode) | Path C: `hv_sock` + Guest VNC |
| :--- | :--- | :--- | :--- |
| **Cheating boundary (zero guest agent)** | **Pass** (pure hypervisor) | **Pass** (pure hypervisor) | **Fail** (guest daemon visible/killable) |
| **Guest network required** | None | None | None (VMBus only) |
| **Boot / BIOS / GDM visibility** | Yes | Yes | No (post-X11 only) |
| **Color fidelity** | 16-bit **RGB565** (slight color quantization) | Full **24/32-bit** RGB | Full 24/32-bit RGB |
| **Frame update model** | Pull/poll full frame (~4 MB raw RGB565 per `look`) | Push incremental dirty rects (like RFB) | Push incremental dirty rects (RFB) |
| **HID fidelity** | `Msvm_Keyboard` (Win32 VK or PS/2 Set 1 scancodes) + `Msvm_SyntheticMouse` | RDP Fast-Path PS/2 scancodes + absolute pointer + wheel | X11 keysyms (XTest, non-hardware) |
| **Host auth / credentials** | Current elevated token (no password prompt) | CredSSP/NLA (host creds or Windows SSPI) | Registry GUID setup (Admin) |
| **Engineering complexity** | **Low** (~200 LOC C# sidecar + TS client) | **Medium–High** (native FreeRDP/IronRDP helper) | Low–Medium (but breaks threat model) |
| **Verdict for `oiaic`** | **Recommended Phase 1** (subject to Phase 0 sharpness/latency verification) | **Recommended Phase 2 / fallback** if RGB565 or WMI polling is insufficient | **Rejected** for perception/HID |

---

## 3. Pinned 1920×1080 Resolution on Linux Guests

A key finding from inspecting Linux 5.4 source code directly (`drivers/video/fbdev/hyperv_fb.c` [[Linux-HypervFB]](#references)) is that **both** host-side and guest-side settings are needed, for different reasons:

1. **Linux 5.4 `hyperv_fb` internals (`drivers/video/fbdev/hyperv_fb.c`)**:
   - Default resolution is hardcoded to `1152×864` (`HVFB_WIDTH`/`HVFB_HEIGHT`, line 33).
   - When negotiating with Windows 8 / Server 2012+ hosts (`SYNTHVID_VERSION_WIN8`, 32-bit color depth), `hvfb_get_option()` enforces a strict 8 MiB framebuffer limit (`SYNTHVID_FB_SIZE_WIN8 = 8 * 1024 * 1024 = 8,388,608` bytes, lines 55 & 657):
     $$1920 \times 1080 \times \frac{32}{8} = 8{,}294{,}400\text{ bytes} \le 8{,}388{,}608\text{ bytes}$$
   - `1920×1080` at 32bpp fits with 94,208 bytes to spare; anything larger (e.g., `1920×1200` = 9,216,000 bytes) is rejected by `hyperv_fb` with `Screen resolution option is out of range: skipped`.
   - Crucially, Linux 5.4 `hyperv_fb` reads the target resolution **exclusively** from the kernel command line `video=hyperv_fb:<width>x<height>` via `fb_get_options()` and pushes it to the host via `SYNTHVID_SITUATION_UPDATE`. It does **not** dynamically adopt resolutions set by `Set-VMVideo`.
2. **Host-side `Set-VMVideo` (`Hyper-V` PowerShell module)** [[MS-SetVMVideo]](#references):
   - `-ResolutionType` accepts `Default`, `Maximum`, or `Single`.
   - Passing `-ResolutionType Single -HorizontalResolution 1920 -VerticalResolution 1080` instructs Hyper-V's synthetic display adapter (and Gen 2 UEFI GOP) to expose `1920×1080` as the **only** supported resolution, locking pre-kernel boot output and preventing accidental mode switches.

### Exact Required Configuration (Golden Image + Provisioner)

**Host (run while seat VM is Off, during `provisionSeat()`):**
```powershell
Set-VMVideo -VMName "oiaic-seat-01" `
            -ResolutionType Single `
            -HorizontalResolution 1920 `
            -VerticalResolution 1080
```

**Guest (`/etc/default/grub` inside the golden NOI Linux 2.0 VHDX):**
```bash
GRUB_CMDLINE_LINUX_DEFAULT="quiet splash video=hyperv_fb:1920x1080"
```
Then run `sudo update-grub` and remove any stale VMware `~/.config/monitors.xml` or `xrandr` autostart scripts that referenced VMware's `Virtual1` output name (under `hyperv_fb`, Xorg runs on `fbdev`/`modesetting` with output `default`/`None-1` fixed at 1920×1080). Also pre-install `/home/<user>/.config/autostart/no-blank.desktop` (`xset s off; xset -dpms; xset s noblank`) in the golden image.

---

## 4. Offline / Air-Gapped Submission Channel (Replacing VMware HGFS)

In `oiaic`, the contestant saves solutions into `/mnt/hgfs/<contestant-id>`, which must be isolated per seat, empty at contest start, never written by the harness during the contest, and frozen/SHA-256 hashed at cutoff (`docs/contest-runtime-design.md`).

### 4.1 Option Comparison

| Option | Air-Gapped (Zero NIC)? | Zero Guest Daemon? | Live Host Reads During Contest? | Path Compat (`/mnt/hgfs/<id>`) | Verdict |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **(a) Dedicated per-seat Submission VHDX** | **Yes** | **Yes** | No (exclusive VMMS lock while running) | **Yes** (mount at `/mnt/hgfs` with pre-created `<id>` dir) | **Recommended Primary** |
| **(b) Isolated Internal Switch + SMB/CIFS** | **No** (adds `hv_netvsc` NIC + IP stack) | Yes (kernel `cifs`) | Yes | Yes | **Not recommended** (expands attack/cheating surface) |
| **(c) `Copy-VMFile` / `hv_fcopy`** | Yes | No (`hv_fcopy_daemon`) | N/A | N/A | **Impossible** — officially Host → Guest **only** |
| **(d) `hv_sock` custom daemon / 9P** | Yes (VMBus) | **No** (custom guest daemon) | Yes (custom) | Custom | **Not recommended** (no built-in 9P for Hyper-V VMs; breaks zero-agent boundary) |

### 4.2 Detailed Primary-Source Findings

#### (a) Dedicated Per-Seat Submission VHDX *(Recommended)*

1. **Provisioning (host, before VM start)**:
   - Create a 64 MB dynamic VHDX (`New-VHD -Path <sub.vhdx> -SizeBytes 64MB -Dynamic`) [[MS-NewVHD]](#references).
   - Temporarily mount it on the host (`Mount-VHD -Path <sub.vhdx> -PassThru`), initialize MBR, create a FAT32 (or exFAT) partition labeled `OIAIC_SUB`, pre-create a single empty directory `<contestantId>` at the root, then cleanly `Dismount-VHD -Path <sub.vhdx>` [[MS-MountVHD]](#references)[[MS-DismountVHD]](#references).
   - Attach it to the seat VM on SCSI Controller 0 (`Add-VMHardDiskDrive -ControllerType SCSI`) [[MS-AddVMHDD]](#references).
2. **Guest auto-mount (baked once into golden VHDX `/etc/fstab`)**:
   ```fstab
   LABEL=OIAIC_SUB  /mnt/hgfs  vfat  defaults,nofail,uid=1000,gid=1000,umask=000,flush,utf8  0  0
   ```
   Using `LABEL=OIAIC_SUB` + pre-creating `<contestantId>` on the host means **zero per-seat guest modification** and **100% path compatibility** with `/mnt/hgfs/<contestantId>`! Using the `vfat` `flush` mount option aggressively flushes dirty pages to the virtual block device soon after `close()`, minimizing data-loss risk even if a VM crashes.
3. **Exclusive lock & post-cutoff extraction**:
   - While the VM is running, Hyper-V VMMS holds an exclusive lock on every attached VHDX; calling `Mount-VHD -ReadOnly` on a running VM's disk fails with sharing violation (`0x80070020`, *"The process cannot access the file because it is being used by another process"*) [[MS-MountVHD]](#references).
   - **Cutoff sequence**:
     1. Cancel HID queue (`hidQueue.cancel()`) and stop contestant agent (physical cutoff).
     2. Issue graceful ACPI shutdown: `Stop-VM -Name <seat>` (uses Hyper-V `Shutdown` integration service / `hv_utils` so Linux unmounts `/mnt/hgfs` cleanly and flushes all buffers; fall back to `Stop-VM -TurnOff` only after timeout) [[MS-StopVM]](#references)[[MS-IntSvc]](#references).
     3. Mount read-only on host: `Mount-VHD -Path <sub.vhdx> -ReadOnly -PassThru | Get-Disk | Get-Partition | Get-Volume` [[MS-MountVHD]](#references).
     4. Copy `/<contestantId>` into the proctor's host `submissionDir` and compute SHA-256 manifest.
     5. `Dismount-VHD -Path <sub.vhdx>` [[MS-DismountVHD]](#references).

#### (b) Isolated Internal Switch + SMB/CIFS
Creating `New-VMSwitch -Name "oiaic-internal" -SwitchType Internal` [[MS-NewVMSwitch]](#references) gives host-to-guest IP connectivity without external internet routing, enabling live mid-contest polling of an SMB share. However, it exposes a live guest network stack and host TCP/445 surface, requires strict host firewall rules + Hyper-V Extended Port ACLs to block inter-seat lateral communication between contestants, and weakens `oiaic`'s "no network" invariant. Only consider if real-time mid-contest submission inspection becomes a mandatory product requirement.

#### (c) `Copy-VMFile` / `hv_fcopy` (`Guest Service Interface`)
Official Microsoft Learn documentation for `Copy-VMFile` lists `-FileSource` accepted values as **`Host` only** [[MS-CopyVMFile]](#references), and the official Ubuntu LIS feature matrix explicitly labels the capability **"File copy from host to guest"** [[MS-UbuntuLIS]](#references). There is no Guest → Host copy path in `Copy-VMFile` or `hv_fcopy_daemon`; it cannot be used for submission collection.

#### (d) Hyper-V Sockets (`hv_sock`) & Plan 9 (9P)
Microsoft Learn WSL documentation confirms that the Windows built-in Plan 9 (`9p`) filesystem server (`\\wsl$`, `/mnt/c`) is an internal **WSL 2** architecture component managed by WSL's `init`/service [[MS-WSLCompare]](#references)[[MS-WSLFS]](#references) — it is **not** available as a host feature for standard Hyper-V VMs. Implementing file sync over `hv_sock` would require authoring and maintaining a custom Linux guest daemon + Windows host service + `HKLM` GUID registration, violating the zero-guest-agent boundary for little gain over a Submission VHDX.

---

## 5. Host Prerequisites, Permissions & VMware Coexistence

### 5.1 `Hyper-V Administrators` Group vs. UAC Elevation

- **Delegation**: The built-in local **`Hyper-V Administrators`** group grants full access to Hyper-V management (Hyper-V Manager, PowerShell `Hyper-V` module, `root\virtualization\v2` WMI, and VMConnect port 2179) without granting full local Administrator privileges [[MS-SecGroups]](#references).
- **UAC Filtering Gotcha**: Per Microsoft's *User Account Control and WMI* documentation [[MS-UACWMI]](#references) and every `Msvm_*` WMI v2 reference page, if a user belongs to the local **`Administrators`** group (the default for single-user developer Windows machines), non-elevated processes run with a **filtered token** that strips administrative privileges — WMI calls to `root\virtualization\v2` and Hyper-V cmdlets return `Access Denied (32769)` unless the process is **elevated ("Run as Administrator")**. (A dedicated non-Admin user placed *only* in `Hyper-V Administrators` does not get UAC-filtered for WMI v2, but still cannot run storage-stack cmdlets.)
- **Hard Elevation Requirement for Storage Ops**: `Mount-VHD`, `Dismount-VHD`, `Initialize-Disk`, `New-Partition`, and `Format-Volume` modify the Windows host storage subsystem and **strictly require an elevated Administrator token** [[MS-MountVHD]](#references).
- **Operational Impact on `oiaic`**: When using the Hyper-V driver with Submission VHDX provisioning/extraction, run `bun src/cli.ts proctor` (or a dedicated privileged Hyper-V/storage worker) from an **elevated** Windows terminal.

### 5.2 Windows Hypervisor Platform (WHP) & VMware Workstation Coexistence

- Enabling the Hyper-V role activates the Windows Type-1 root hypervisor (`bcdedit /enum` shows `hypervisorlaunchtype Auto`), which claims hardware VT-x / AMD-V exclusively.
- Modern VMware Workstation (15.5.5+ / 16 / 17) coexists with Hyper-V via **Host VBS Mode / User-Level Monitor (ULM)** built on the **Windows Hypervisor Platform (WHP)** APIs [[MS-WHP]](#references).
- **Important performance warning for mixed environments**:
  - **Hyper-V VMs** run at native Type-1 speed.
  - **VMware Workstation VMs** automatically downgrade from native kernel **CPL0** mode to **ULM** (confirmable in `vmware.log` under `Monitor Mode: ULM`), incurring measurable CPU/I/O overhead and losing nested virtualization and x86 Performance Monitoring Counters (PMCs).
  - Switching back to native VMware CPL0 speed requires disabling Hyper-V / VBS (`bcdedit /set hypervisorlaunchtype off` + Core Isolation/Memory Integrity off + reboot). Users evaluating Hyper-V alongside VMware on the same machine should benchmark VMware baseline numbers *before* enabling the Hyper-V feature.

---

## 6. Concrete Implementation Blueprint for `oiaic`

### 6.1 Decoupling Display/HID Transport (`src/display-hid.ts`)

Auditing `src/input.ts`, `src/hid-queue.ts`, `src/contest/tools.ts`, `src/contest/runtime.ts`, and `src/proctor/worker.ts` shows that the entire contestant runtime only depends on a tiny surface of `RfbClient`:

- Read-only state: `width`, `height`, `cursorX`, `cursorY`
- Operations: `screenshot()`, `sendKeyEvent(keysym, press)`, `sendPointerEvent(x, y, buttonMask)`, `start()`, `stop()`, `nextUpdate()`

However, `RfbClient` currently has **synchronous** `screenshot(): Buffer`, `sendKeyEvent()`, and `sendPointerEvent()`, and `InputShaper.scroll()` encodes mouse-wheel clicks using RFB-specific button mask bits `8` (up) and `16` (down) (`src/input.ts:367-372`). Introducing a clean `DisplayHidClient` interface solves both cleanly:

```ts
// src/display-hid.ts
export interface DisplayHidClient {
  readonly width: number;
  readonly height: number;
  readonly cursorX: number;
  readonly cursorY: number;

  /** Optional transport quirks (VMware RFB needs a pre-click motion assertion). */
  readonly requirePreClickMotion?: boolean;

  start(): void;
  stop(): void | Promise<void>;
  nextUpdate(): Promise<void>;

  /** Returns a PNG buffer of the current VM framebuffer. */
  screenshot(): Buffer | Promise<Buffer>;

  /** Inject a single key down/up event using X11 keysym vocabulary. */
  sendKeyEvent(keysym: number, press: boolean): void | Promise<void>;

  /** Move absolute pointer and set button bitmask (bit0=L, bit1=M, bit2=R). */
  sendPointerEvent(x: number, y: number, buttonMask: number): void | Promise<void>;

  /**
   * Optional native wheel event (positive = up, negative = down).
   * If omitted, InputShaper falls back to RFB button bits 8/16.
   */
  sendScrollEvent?(direction: "up" | "down"): void | Promise<void>;
}
```

**Minimal touch points in existing runtime**:
1. `src/rfb.ts`: `export class RfbClient extends EventEmitter implements DisplayHidClient` with `readonly requirePreClickMotion = true` — **zero runtime behavior change for VMware**.
2. `src/input.ts`: Accept `DisplayHidClient` instead of `RfbClient`; `await` `client.sendKeyEvent(...)` / `client.sendPointerEvent(...)` in `keyEvent()`, `moveTo()`, `click()`, `drag()`, and call `client.sendScrollEvent?.(direction)` in `scroll()` if present (else keep RFB bits 8/16). Keep `releaseAllHeld()` fire-and-forget safe (calling `void this.client.sendKeyEvent(...)` / queuing immediate release frames on the sidecar stdin) so `cancel_input` remains instantaneous.
3. `src/hid-queue.ts`, `src/contest/tools.ts`, `src/contest/runtime.ts`, `src/proctor/worker.ts`: Replace `RfbClient` type annotations with `DisplayHidClient` and `await` `client.screenshot()` in `createLookTool()` (`src/contest/tools.ts:77`) and `worker.ts:405` (both handlers are already `async`).

### 6.2 Extending `HypervisorDriver` & `WorkerInitConfig`

In `src/hypervisor/types.ts`:

```ts
export type HypervisorKind = "vmware" | "hyperv" | "qemu" | "virtualbox" | (string & {});

export type DisplayTransportConfig =
  | { kind: "rfb"; host: string; port: number; password: string }
  | { kind: "hyperv-wmi"; vmName: string; vmId: string }
  | { kind: "hyperv-rdp"; host: string; port: number; vmId: string };

export interface ProvisionedSeatVm {
  hypervisor: HypervisorKind;
  seatVmId: string;        // VMware: .vmx path | Hyper-V: VM GUID or VMName
  templateId: string;      // Hyper-V: golden .vhdx path
  contestantId: string;
  submissionDir: string;   // Host directory where submissions live (live for VMware, extracted for Hyper-V)
  submissionVhdxPath?: string; // Hyper-V: path to per-seat submission .vhdx
  cloneMode: CloneMode;
  snapshot?: string;
  nonPersistent: boolean;
  /** Generalized display/HID endpoint (preferred). */
  transport?: DisplayTransportConfig;
  /** Retained for backward compatibility with RFB-based drivers/configs. */
  rfb?: { host: string; port: number; password: string };
}

export interface HypervisorDriver {
  // ...existing methods...
  /**
   * Post-cutoff submission extraction hook.
   * No-op for live host folders (VMware HGFS); for Hyper-V, gracefully stops
   * the VM, mounts submission VHDX read-only, copies into `destDir`, dismounts.
   */
  collectSubmission?(seatVmId: string, destDir: string): Promise<void>;
}
```

In `src/proctor/protocol.ts` and `src/proctor/worker.ts`:
- Extend `WorkerInitConfig` to accept `transport?: DisplayTransportConfig` (defaulting to `{ kind: "rfb", ...config.rfb }` when only `rfb` is provided).
- Dispatch transport construction via a factory `connectDisplayHid(transport)` in `src/display-hid.ts`:
  - `"rfb"` → `RfbClient.connect(...)`
  - `"hyperv-wmi"` → `HypervWmiClient.connect({ vmName, vmId })` (spawns one persistent C#/.NET WMI sidecar per seat worker process, preserving `oiaic`'s per-seat OS-process memory isolation!)
  - `"hyperv-rdp"` → `HypervRdpClient.connect(...)` (Phase 2 headless FreeRDP/IronRDP sidecar)

### 6.3 `src/hypervisor/hyperv.ts` Responsibilities

| Method | Hyper-V Implementation |
| :--- | :--- |
| `discoverTemplates()` | Scan configured template directories for `.vhdx` golden images (or Hyper-V VMs tagged/named as templates), reading VHDX metadata via `Get-VHD` and returning `TemplateVmInfo[]`. |
| `provisionSeat(req)` | 1. Verify golden `.vhdx` exists and is Read-Only.<br>2. `New-VHD -Differencing` (`os-diff.vhdx`) for `linked` (or `Copy-Item` for `full`).<br>3. Create + MBR/FAT32-format 64 MB `submission.vhdx` labeled `OIAIC_SUB` with empty `<contestantId>` folder, then `Dismount-VHD`.<br>4. `New-VM -NoVHD` → `Remove-VMNetworkAdapter` → `Set-VMProcessor` / `Set-VMMemory` → `Set-VMVideo -ResolutionType Single -HorizontalResolution 1920 -VerticalResolution 1080` → attach `os-diff.vhdx` (IDE 0:0 for Gen 1 or SCSI 0:0 for Gen 2) + `submission.vhdx` (SCSI).<br>5. If Gen 2, apply `Set-VMFirmware -EnableSecureBoot On -SecureBootTemplate "MicrosoftUEFICertificateAuthority"` (or `Off` per template config). |
| `startSeat(id)` | `Start-VM` (idempotent if already `Running`) + wait for `Msvm_VideoHead` to report `1920×1080`. |
| `stopSeat(id, force)` | `Stop-VM` (graceful ACPI via `hv_utils` Shutdown service; `-TurnOff` if `force` or timeout). |
| `collectSubmission(id, destDir)` | `stopSeat(id, false)` → `Mount-VHD -Path <sub.vhdx> -ReadOnly -PassThru` → copy `<contestantId>` tree into `destDir` → `Dismount-VHD`. |
| `destroySeat(id)` | `Stop-VM -TurnOff` (if running) → `Remove-VM -Force` → delete seat directory (`os-diff.vhdx`, `vm` config; optionally preserve `submission.vhdx` until archived). |

Register in `src/hypervisor/index.ts` inside `createDefaultHypervisorRegistry()` alongside `createVmwareDriver()` (auto-detecting availability or keeping `"vmware"` default unless configured).

---

## 7. Phased Implementation Plan & Phase 0 Experiments

### Phase 0: Host Validation Experiments (Run First on Target Windows Machine)

Before writing production TypeScript, run a 30-minute spike directly on the host with Hyper-V enabled and one converted NOI Linux 2.0 `.vhdx`:

1. **Experiment 0A — Boot & 1920×1080 Pinning**: Convert NOI Linux 2.0 `.vmdk` → `.vhdx` via `qemu-img convert`, boot as Gen 1 (or Gen 2 if UEFI), verify `hv_vmbus`/`hv_storvsc`/`hyperv_fb`/`hid_hyperv` load cleanly, apply `Set-VMVideo -ResolutionType Single` + `video=hyperv_fb:1920x1080`, and verify `Msvm_VideoHead` reports `1920×1080`.
2. **Experiment 0B — `GetVirtualSystemThumbnailImage` Quality & Latency**: Call `GetVirtualSystemThumbnailImage(vssd, 1920, 1080)` from a persistent C#/.NET loop; inspect the resulting PNG of a VS Code / terminal window with 10–12pt monospace code to verify **zero downscaling blur** and acceptable RGB565 readability, and measure p50/p95 capture time (target: <100 ms).
3. **Experiment 0C — `Msvm_SyntheticMouse` Coordinate Space & Button/Scroll Mapping**:
   - Call `SetAbsolutePosition(960, 540)` vs. `SetAbsolutePosition(16384, 16384)` while observing cursor position on the 1920×1080 guest to definitively determine whether `vmms.exe` expects **pixel coordinates (`0..1919`, `0..1079`)** or **normalized HID coordinates (`0..32767`)** on the host Windows build.
   - Verify `SetButtonState(1|2|3, true/false)` left/right/middle mapping and `SetScrollPosition(±1 vs ±120)` scroll direction/step size on Linux `hid_hyperv`.
4. **Experiment 0D — `Msvm_Keyboard` Key Mapping**: Verify `PressKey`/`ReleaseKey` (Win32 VK) vs. `TypeScancodes` (PS/2 Set 1) across every printable ASCII symbol (`!`–`~`, especially OEM punctuation like `` ` ``, `-`, `=`, `[`, `]`, `\`, `;`, `'`, `,`, `.`, `/`) and chords (`Ctrl+Alt+T`, `Ctrl+S`, `Shift+Insert`, `F1`–`F12`) inside the NOI Linux terminal and editor.
5. **Experiment 0E — Submission VHDX Round-Trip**: Create 64 MB dynamic FAT32 VHDX labeled `OIAIC_SUB`, verify auto-mount at `/mnt/hgfs`, write a C++ file inside guest, run `Stop-VM`, `Mount-VHD -ReadOnly`, verify exact SHA-256 match and clean `Dismount-VHD`.

### Phase 1: Transport & Driver Interface Refactor (Zero VMware Regression)
- Add `src/display-hid.ts` (`DisplayHidClient` interface + factory).
- Update `RfbClient`, `InputShaper`, `HidQueue`, `createContestTools`, `createContestAgent`, `WorkerInitConfig`, and `worker.ts` to program against `DisplayHidClient`.
- Extend `HypervisorDriver` / `ProvisionedSeatVm` with `transport`, `submissionVhdxPath`, and `collectSubmission()`.
- Run full existing unit/E2E test suite to confirm 100% VMware compatibility.

### Phase 2: `HypervDriver` Provisioning & Submission VHDX (`src/hypervisor/hyperv.ts`)
- Implement PowerShell/CIM executor wrapper (`execPowerShell` with structured JSON output via `ConvertTo-Json -Compress`, proper escaping, and clear elevation diagnostics).
- Implement `discoverTemplates`, `provisionSeat`, `startSeat`, `stopSeat`, `isRunning`, `collectSubmission`, and `destroySeat`.
- Wire `collectSubmission()` into `ContestProctor`'s cutoff flow before SHA-256 snapshotting.

### Phase 3: Persistent WMI v2 Display/HID Sidecar (`tools/hyperv-bridge/` + `src/hyperv-wmi.ts`)
- Build a small self-contained C#/.NET 8 console helper (`hyperv-bridge.exe`) communicating over NDJSON stdio (one instance per seat worker):
  - Commands: `init { vmName }`, `info`, `screenshot` (returns raw RGB565 or PNG base64), `key { scancodes | vk, down }`, `pointer { x, y, buttons }`, `scroll { delta }`, `close`.
- Implement `HypervWmiClient implements DisplayHidClient` in `src/hyperv-wmi.ts`, including X11 keysym → PS/2 Set 1 scancode (or Win32 VK) translation table.
- End-to-end test with a real NOI Linux 2.0 Hyper-V seat running a full mock contest turn (`look`, `click`, `type`, `press`, `scroll`, `drag`, `cancel_input`, cutoff → Submission VHDX SHA-256).

### Phase 4: Optional VMBus RDP (`localhost:2179`) Upgrade *(Only if Phase 0B/0C fails WMI v2)*
- If Experiment 0B shows `GetVirtualSystemThumbnailImage` downscales or blurs small code text, or if 60 Hz WMI mouse injection introduces unacceptable jitter:
  - Replace only the `hyperv-bridge` sidecar with a headless **FreeRDP (`libfreerdp3`)** or **Rust IronRDP + SSPI** client connecting to `127.0.0.1:2179` with `RDP_PRECONNECTION_PDU_V2` (`<VM-GUID>`, Basic Session Mode).
  - Because `oiaic` already speaks `DisplayHidClient` (and `HypervDriver` handles provisioning + Submission VHDX independently), swapping `hyperv-wmi` → `hyperv-rdp` requires **zero changes** to `InputShaper`, `HidQueue`, `ContestAgent`, or `ContestProctor`.

### Top Risks & Mitigations

| Risk | Severity | Mitigation |
| :--- | :---: | :--- |
| `GetVirtualSystemThumbnailImage` RGB565 quantization or internal downscaling degrades small monospace font OCR/vision | High | Gate on Experiment 0B; fallback cleanly to Phase 4 VMBus RDP Basic Session. |
| `Msvm_SyntheticMouse.SetAbsolutePosition` coordinate space mismatch (pixels vs. `0..32767`) | High | Gate on Experiment 0C; parameterize scaling mode in `HypervWmiClient`. |
| Unflushed submission files if VM is hard-stopped (`Stop-VM -TurnOff`) | Medium | Mount FAT32/exFAT with `flush` option in `/etc/fstab` + always attempt graceful ACPI `Stop-VM` first (`hv_utils` Shutdown service). |
| UAC Access Denied (`32769`) or `Mount-VHD` permission failures | Medium | Preflight-check elevated token & `Hyper-V` module availability at CLI/proctor startup with actionable error message. |
| Enabling Hyper-V silently degrades existing VMware Workstation seats via WHP/ULM | Medium | Document prominently in setup docs; never auto-enable Windows features without explicit operator consent. |

---

## References

All technical claims above are verified against the following primary sources:

- **[MS-NewVHD]** Microsoft Learn — `New-VHD` (Hyper-V PowerShell): https://learn.microsoft.com/en-us/powershell/module/hyper-v/new-vhd
- **[MS-NewVM]** Microsoft Learn — `New-VM` (Hyper-V PowerShell): https://learn.microsoft.com/en-us/powershell/module/hyper-v/new-vm
- **[MS-AddVMHDD]** Microsoft Learn — `Add-VMHardDiskDrive`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/add-vmharddiskdrive
- **[MS-RemoveVMNet]** Microsoft Learn — `Remove-VMNetworkAdapter`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/remove-vmnetworkadapter
- **[MS-NewVMSwitch]** Microsoft Learn — `New-VMSwitch`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/new-vmswitch
- **[MS-CheckpointVM]** Microsoft Learn — `Checkpoint-VM`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/checkpoint-vm
- **[MS-RestoreVMSnapshot]** Microsoft Learn — `Restore-VMSnapshot`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/restore-vmsnapshot
- **[MS-Checkpoints]** Microsoft Learn — *Choose between standard or production checkpoints in Hyper-V*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/manage/choose-between-standard-or-production-checkpoints-in-hyper-v
- **[MS-Gen1vsGen2]** Microsoft Learn — *Should I create a generation 1 or 2 virtual machine in Hyper-V?*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/plan/should-i-create-a-generation-1-or-2-virtual-machine-in-hyper-v
- **[MS-Gen2Sec]** Microsoft Learn — *Hyper-V generation 2 virtual machine security features*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/learn-more/generation-2-virtual-machine-security-settings-for-hyper-v
- **[MS-SetVMFirmware]** Microsoft Learn — `Set-VMFirmware`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/set-vmfirmware
- **[MS-SetVMVideo]** Microsoft Learn — `Set-VMVideo`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/set-vmvideo
- **[MS-CopyVMFile]** Microsoft Learn — `Copy-VMFile`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/copy-vmfile
- **[MS-MountVHD]** Microsoft Learn — `Mount-VHD`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/mount-vhd
- **[MS-DismountVHD]** Microsoft Learn — `Dismount-VHD`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/dismount-vhd
- **[MS-StopVM]** Microsoft Learn — `Stop-VM`: https://learn.microsoft.com/en-us/powershell/module/hyper-v/stop-vm
- **[MS-IntSvc]** Microsoft Learn — *Manage Hyper-V Integration Services*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/manage/manage-hyper-v-integration-services
- **[MS-UbuntuLIS]** Microsoft Learn — *Supported Ubuntu virtual machines on Hyper-V*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/supported-ubuntu-virtual-machines-on-hyper-v
- **[MS-MsvmKeyboard]** Microsoft Learn — `Msvm_Keyboard` class (`root\virtualization\v2`): https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/msvm-keyboard
- **[MS-PressKey]** Microsoft Learn — `Msvm_Keyboard.PressKey`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/presskey-msvm-keyboard
- **[MS-ReleaseKey]** Microsoft Learn — `Msvm_Keyboard.ReleaseKey`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/releasekey-msvm-keyboard
- **[MS-TypeKey]** Microsoft Learn — `Msvm_Keyboard.TypeKey`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/typekey-msvm-keyboard
- **[MS-TypeScancodes]** Microsoft Learn — `Msvm_Keyboard.TypeScancodes`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/msvm-keyboard-typescancodes
- **[MS-VKCodes]** Microsoft Learn — *Virtual-Key Codes*: https://learn.microsoft.com/en-us/windows/win32/inputdev/virtual-key-codes
- **[MS-MsvmMouse]** Microsoft Learn — `Msvm_SyntheticMouse` class (`root\virtualization\v2`): https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/msvm-syntheticmouse
- **[MS-SetAbsPos]** Microsoft Learn — `Msvm_SyntheticMouse.SetAbsolutePosition`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/setabsoluteposition-msvm-syntheticmouse
- **[MS-SetBtnState]** Microsoft Learn — `Msvm_SyntheticMouse.SetButtonState`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/setbuttonstate-msvm-syntheticmouse
- **[MS-SetScrollPos]** Microsoft Learn — `Msvm_SyntheticMouse.SetScrollPosition`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/setscrollposition-msvm-syntheticmouse
- **[MS-MsvmVideoHead]** Microsoft Learn — `Msvm_VideoHead` class (`root\virtualization\v2`): https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/msvm-videohead
- **[MS-GetThumb]** Microsoft Learn — `Msvm_VirtualSystemManagementService.GetVirtualSystemThumbnailImage`: https://learn.microsoft.com/en-us/windows/win32/hyperv_v2/getvirtualsystemthumbnailimage-msvm-virtualsystemmanagementservice
- **[MS-VMConnect]** Microsoft Learn — *Use local resources on Hyper-V virtual machine with VMConnect*: https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/learn-more/use-local-resources-on-hyper-v-virtual-machine-with-vmconnect
- **[MS-RDPBCGR]** Microsoft Learn — `[MS-RDPBCGR]: Remote Desktop Protocol: Basic Connectivity and Graphics Remoting`: https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpbcgr/5073f4ed-1e93-45e1-b039-6e30c385867c
- **[MS-RDPEPS-Overview]** Microsoft Learn — `[MS-RDPEPS]` Section 1.3 Overview: https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpeps/d5f995d4-2cd5-433a-b2c2-a579861b25d1
- **[MS-RDPEPS-V2]** Microsoft Learn — `[MS-RDPEPS]` Section 2.2.1.2 `RDP_PRECONNECTION_PDU_V2`: https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpeps/28daaf3f-d796-41a9-ba9f-995466c268a6
- **[MS-HVSocket]** Microsoft Learn — *Make your own integration services (Hyper-V Sockets)*: https://learn.microsoft.com/en-us/virtualization/hyper-v-on-windows/user-guide/make-integration-service
- **[MS-WSLCompare]** Microsoft Learn — *Comparing WSL Versions* (WSL 2 Plan 9 / 9P): https://learn.microsoft.com/en-us/windows/wsl/compare-versions
- **[MS-WSLFS]** Microsoft Learn — *Working across file systems (WSL 2 9P)*: https://learn.microsoft.com/en-us/windows/wsl/filesystems
- **[MS-SecGroups]** Microsoft Learn — *Understand Active Directory & Builtin Security Groups* (`Hyper-V Administrators`): https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/understand-security-groups
- **[MS-UACWMI]** Microsoft Learn — *User Account Control and WMI*: https://learn.microsoft.com/en-us/windows/win32/wmisdk/user-account-control-and-wmi
- **[MS-WHP]** Microsoft Learn — *Windows Hypervisor Platform*: https://learn.microsoft.com/en-us/virtualization/api/hypervisor-platform/hypervisor-platform
- **[Linux-HypervFB]** Linux Kernel v5.4 — `drivers/video/fbdev/hyperv_fb.c`: https://github.com/torvalds/linux/blob/v5.4/drivers/video/fbdev/hyperv_fb.c
- **[Linux-HidHyperv]** Linux Kernel v5.4 — `drivers/hid/hid-hyperv.c`: https://github.com/torvalds/linux/blob/v5.4/drivers/hid/hid-hyperv.c
- **[Linux-HVSock]** Linux Kernel v5.4 — `net/vmw_vsock/hyperv_transport.c`: https://github.com/torvalds/linux/blob/v5.4/net/vmw_vsock/hyperv_transport.c
- **[FreeRDP-Cmdline]** FreeRDP — `client/common/cmdline.c` (`/vmconnect:<GUID>`): https://github.com/FreeRDP/FreeRDP/blob/master/client/common/cmdline.c
- **[QEMU-Img]** QEMU Documentation — `qemu-img` invocation & VHDX subformats: https://qemu-project.gitlab.io/qemu/tools/qemu-img.html
