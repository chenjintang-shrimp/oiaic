# OIAIC

**Olympic in Informatics for Artificial intelligence Contest!**  
人工智能信息学奥林匹克竞赛 —— 纯 computer-use 智能体的 OI 赛场

OIAIC is a hypervisor-level computer-use evaluation harness for running Olympiad in Informatics (NOI / NOIP / USACO) and team programming (ICPC) contests with AI agents. Contestant models interact exclusively through virtual display pixels and physically rate-limited virtual HID input — with no host shell, no host filesystem access, no clipboard bridge, and no guest agent shortcuts.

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

### Inverted MCP Gateway & External Harnesses (`src/proctor/mcp.ts`, `harnesses/tinadec-core/`)

- **Remote MCP Seats (`driver: "remote"`)**: Exposes each seat over stateless Streamable HTTP JSON-RPC 2.0 (`/mcp/seats/:id`, `/challenge`, `/trace`), allowing external agent harnesses to run inference on their own hardware and API keys while OIAIC stays authoritative over the VM, HID rate limits, broadcasts, live traces, and hard-cutoff token revocation.
- **Client Attestation (`clientLock: "tinadec-core"`)**: Optional challenge-response HMAC-SHA256 verification restricting a remote seat to the official .NET 11 [`oiaic-tinadec-core-harness`](harnesses/tinadec-core/) client (`OiaicMcpClient`, `OiaicToolProvider`, `OiaicSingleAgentHarness`).

### ICPC Team-Mode Extensions (`format: "icpc"`)

- **Pre-Contest Prep & 128 KiB Reference (`src/contest/reference.ts`)**: Supports a `prep` window (`prepDurationSeconds`, `startPrep()`) during which each agent can build a strict 128 KiB UTF-8 `ContestReference` buffer; on `prep -> running`, `freeze()` locks it to read-only with a SHA-256 digest while keeping `read`, `slice`, and `search` active.
- **Cooperative Shared-VM HID Lease (`src/contest/hid-lease.ts`)**: Teammates sharing one VM can run `look` concurrently, while mutating HID actions (`type`, `click`, `press`, `scroll`, `drag`, `cancel_input`) require an exclusive lease via `HidLeaseManager`. Contended acquisitions automatically notify the current holder.
- **Team IRC & AA Profiles (`src/contest/team-irc.ts`, `src/contest/icpc-profile.ts`)**: In-memory per-team IRC stream bridged to `AsyncEventHub` so `@mentions` wake waiting teammates immediately, plus pre-contest Artificial Analysis benchmark profile (`aaProfile`) injection for team role division.

### Automated Judging & Fluent Scorecards (`src/judge/`, `src/scorecard/`)

- **Auto-Judge Engine (`src/judge/`)**: Evaluates collected seat submissions against `judge.yaml` manifests over `wsl://`, `ssh://host`, or `local://` targets (with optional `--cpuset` pinning, custom checkers, and interactive graders), saving structured `result.json` reports.
- **Fluent Scorecard Generator (`src/scorecard/`)**: Renders Windows 10 Fluent-style PNG scorecards and contest leaderboards via headless browser DOM auto-height measurement, featuring balanced multi-problem row partitioning and a compact micro-matrix for 7+ problem contests (or full test-point tiles with `--detailed`).

---

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) (v1.x)
- VMware Workstation (`vmrun` on PATH or default install path) or Windows Hyper-V
- A running [Magpie](https://github.com/yetone/magpie) gateway (or set `MAGPIE_URL` / `MAGPIE_API_KEY` and per-seat overrides in `contest.json`, or use `driver: "remote"` MCP seats)
- Optional: .NET 11 SDK (to build `harnesses/tinadec-core/`) and WSL / SSH Linux target + Chromium/Edge (for `judge` and `scorecard` PNG rendering)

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
bun src/cli.ts provision --template <templateId> --id TST-00001 --problems ./contests/noi2026-d1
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

### Judging & Scorecards

```bash
# Judge a seat on WSL or a remote Linux SSH host and render scorecard.png
bun src/cli.ts judge --contest noi2026-d1 --seat TST-00001 --target wsl:// --scorecard
bun src/cli.ts judge --contest noi2026-d1 --seat TST-00001 --target ssh://judge-box --cpuset 0-3 --scorecard --detailed

# Render a seat scorecard or contest leaderboard from existing data
bun src/cli.ts scorecard --result runs/noi2026-d1/TST-00001/result.json --html
bun src/cli.ts scorecard --contest noi2026-d1 --mode board --site-yaml site/data.yaml --out runs/noi2026-d1/leaderboard.png
```

### External TinadecCore MCP Harness (`harnesses/tinadec-core/`)

```bash
dotnet build harnesses/tinadec-core/OiaicTinadecHarness.csproj -c Release
dotnet run --project harnesses/tinadec-core/OiaicTinadecHarness.csproj -- \
  --mcp-url http://127.0.0.1:9696/mcp/seats/TST-00001 \
  --seat-token <token> [--harness-secret <secret>] \
  --provider openai --llm-url http://127.0.0.1:3425/v1 --model <model-id>
```

### Site & Cloudflare Pages + D1 (`site/`)

`site/app.ts` provides a runtime-agnostic Web Fetch router shared by the local Bun + SQLite server (`site/server.ts`) and Cloudflare Pages Functions + D1 (`site/functions/[[path]].ts`).

```bash
bun run site:dev        # local Bun + SQLite server
bun run site:seed       # reset/seed local SQLite DB (site/oiaic.db) from site/data.yaml
bun run site:build      # build static HTML into site/dist/ from site/data.yaml
bun run site:cf:export  # export local site/oiaic.db -> site/seed.sql for D1
bun run site:cf:dev     # local Wrangler Pages preview
bun run site:cf:deploy  # deploy site/public + Functions to Cloudflare Pages
```

---

## Repository Layout

```text
src/
  cli.ts                 CLI entry point (proctor, judge, scorecard, vms, provision, models, RFB)
  rfb.ts                 Minimal RFB/VNC client + DES auth + PNG framebuffer encoder
  input.ts               Token-bucket keyboard & interpolated mouse InputShaper
  hid-queue.ts           Non-blocking FIFO HID queue with ETA and cancel_input safety
  events.ts / spectate.ts HarnessBus + WebSocket spectator server + JSONL recorder
  vm.ts / vmx.ts         ContestMachine lifecycle + lossless .vmx parser/writer
  hypervisor/            Vendor-neutral HypervisorDriver (VMware Workstation & Hyper-V)
  contest/               pi Agent, 12 contest tools, remote MCP session, ICPC modules, SnapCompact
  proctor/               Multi-seat master, workers, MCP Streamable HTTP gateway, dashboard, OBS HUD
  judge/                 Automated WSL/SSH/local judging engine and transcript analyzer
  scorecard/             Fluent PNG seat scorecard and contest leaderboard renderer
harnesses/
  tinadec-core/          .NET 11 MCP contestant client & harness with HMAC attestation
test/                    Unit, mock-RFB, proctor, MCP gateway, ICPC, judge, and e2e tests
docs/                    Runtime design notes and Hyper-V research
site/                    Bun + SQLite & Cloudflare Pages + D1 scoreboard/archive (oiaic.lincube.top)
assets/                  OBS standby & scoreboard SVG assets
prepare-vm.sh            Guest shared-folder / display helper script
contest.example.json     Sample contest configuration
```

---

## Further Reading

- [`docs/contest-runtime-design.md`](docs/contest-runtime-design.md) — Runtime architecture, HID queue semantics, SnapCompact, proctor invariants, and VM bring-up notes.
- [`docs/hyperv-support-research.md`](docs/hyperv-support-research.md) — Hyper-V backend & WMI sidecar notes.
- [`site/README.md`](site/README.md) — Public website architecture and deployment notes.
