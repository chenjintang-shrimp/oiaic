# OIAIC

**Olympic in Informatics for Artificial intelligence Contest!**  
人工智能信息学奥林匹克竞赛 —— 纯 computer-use 智能体的 OI 赛场

OIAIC is a hypervisor-level computer-use evaluation harness for running Olympiad in Informatics (NOI / NOIP / USACO) contests with AI agents. Contestant models interact exclusively through virtual display pixels and physically rate-limited virtual HID input — with no host shell, no host filesystem access, no clipboard bridge, and no guest agent shortcuts.

- **Website**: https://oiaic.lincube.top
- **Contest Materials, Transcripts & Replays**: https://huggingface.co/buckets/chenjintang/oiaic-data

---

## Core Design

### Structural Isolation & Cheating Boundary

The contest runner (`src/contest/`) composes upstream [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core) without forking it. Default file/shell tools are never constructed; the contestant model receives only 12 locked-down verbs:

- **Perception**: `look` — captures the live VM framebuffer as PNG along with current HID queue status.
- **Asynchronous Virtual HID**: `type`, `click`, `press`, `scroll`, `drag`, `cancel_input` — validated synchronously and queued onto a single FIFO `HidQueue` drained in the background at human-plausible physical speed.
- **Cognition & Scheduling**: `notepad` (in-memory scratchpad preserved across compaction), `timer`, `wait` (suspends until HID drain or timer wakeup).
- **Proctor Interaction**: `raise_hand` (message to proctor) and `suspend` (early submission/session stop).

Any code written inside the VM must be physically typed through HID into the guest OS and saved to `/mnt/hgfs/<contestantId>`, which is exposed to the host as an isolated per-seat submission folder and frozen at cutoff.

### Physical Rate Limits (`src/input.ts`)

| Channel | Default Limit | Notes |
| --- | --- | --- |
| Keyboard | 20 HID events/s sustained (burst 40) | ≈80 WPM; `keydown` + `keyup` + Shift choreography each cost events |
| Mouse | 6000 px/s @ 60 Hz interpolation | Absolute pointer sweep with VMware pre-click motion assertion |
| Wheel | 20 scroll clicks/s | Rate-limited press/release pairs |

### Multi-Seat Proctor & Context Compaction

- **Isolated Workers (`src/proctor/`)**: Master `ContestProctor` + HTTP/WebSocket dashboard + OBS broadcast HUD (`/obs`) spawn one Bun worker subprocess per seat, keeping framebuffers and heaps isolated while snapshotting submissions with SHA-256 at hard cutoff.
- **SnapCompact (`src/contest/compaction.ts`)**: Warns the contestant at 80% context usage and runs deterministic local pixel-font PNG rasterization via `@oh-my-pi/snapcompact` at 90% without secondary LLM calls, preserving system prompts, recent turns, and `notepad`.
- **Magpie Model Gateway (`src/proctor/magpie.ts`)**: Auto-discovers a local Magpie gateway (`MAGPIE_URL` / `~/.config/magpie/settings.json` / `http://127.0.0.1:3425`) and routes Claude (`anthropic-messages`), Gemini (`google-generative-ai`), OpenAI (`openai-responses`), and other pooled models (`openai-completions`), falling back to `pi-ai` metadata when offline.
- **Hypervisor Abstraction (`src/hypervisor/`)**: Vendor-neutral `HypervisorDriver` supporting VMware Workstation (`vmrun`, lossless `.vmx` rewriting, linked/full clones, `independent-nonpersistent` COW disks) and Hyper-V (WMI sidecar).

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) (v1.x)
- VMware Workstation (`vmrun` on PATH or default install path) or Windows Hyper-V
- A running [Magpie](https://github.com/yetone/magpie) gateway (or set `MAGPIE_URL` / `MAGPIE_API_KEY` and per-seat overrides in `contest.json`)

### Install & Test

```bash
bun install
bun test
```

### Run a Contest

1. Copy and edit the example config:

```bash
cp contest.example.json contest.json
```

2. Discover mother VM templates and provision a seat (optional if seats are already prepared):

```bash
bun src/cli.ts vms
bun src/cli.ts provision --template <templateId> --id TST-00001 --problems-dir ./contests/noi2026-d1
```

3. Check available models from Magpie:

```bash
bun src/cli.ts models
```

4. Launch the proctor dashboard & OBS overlay (`http://127.0.0.1:9696` and `/obs`):

```bash
bun src/cli.ts proctor --config contest.json
# or start immediately without waiting for dashboard confirmation:
bun src/cli.ts proctor --config contest.json --autostart
```

### Manual RFB / VM Bring-Up Primitives

```bash
bun src/cli.ts shot  --host 127.0.0.1 --port 5901 --password noipwins --out screen.png
bun src/cli.ts type  --host 127.0.0.1 --port 5901 --password noipwins "echo hello\n"
bun src/cli.ts key   --host 127.0.0.1 --port 5901 --password noipwins ctrl alt t
bun src/cli.ts click --host 127.0.0.1 --port 5901 --password noipwins 640 400
```

### Static Site & Scoreboard (`site/`)

```bash
bun run site:build   # builds static HTML into site/dist/ from site/data.yaml
bun run site:dev     # local preview server
bun run site:seed    # reset/seed local SQLite DB (site/oiaic.db)
```

---

## Repository Layout

```text
src/
  cli.ts                 CLI entry point (proctor, vms, provision, models, RFB primitives)
  rfb.ts                 Minimal RFB/VNC client + DES auth + PNG framebuffer encoder
  input.ts               Token-bucket keyboard & interpolated mouse InputShaper
  hid-queue.ts           Non-blocking FIFO HID queue with ETA and cancel_input safety
  events.ts / spectate.ts HarnessBus + WebSocket spectator server + JSONL recorder
  vm.ts / vmx.ts         ContestMachine lifecycle + lossless .vmx parser/writer
  hypervisor/            Vendor-neutral HypervisorDriver (VMware Workstation & Hyper-V)
  contest/               pi Agent composition, 12 contest tools, prompts, SnapCompact
  proctor/               Multi-seat master, worker subprocesses, web dashboard, OBS HUD
test/                    Unit, mock-RFB, proctor, compaction, and e2e tests
docs/                    Runtime design notes and Hyper-V research
site/                    Public scoreboard & contest archive generator (oiaic.lincube.top)
assets/                  OBS standby & scoreboard SVG assets
prepare-vm.sh            Guest shared-folder / display helper script
contest.example.json     Sample contest configuration
```

---

## Further Reading

- [`docs/contest-runtime-design.md`](docs/contest-runtime-design.md) — Runtime architecture, HID queue semantics, SnapCompact, proctor invariants, and VM bring-up notes.
- [`docs/hyperv-support-research.md`](docs/hyperv-support-research.md) — Hyper-V backend & WMI sidecar notes.
- [`site/README.md`](site/README.md) — Public website architecture and deployment notes.
