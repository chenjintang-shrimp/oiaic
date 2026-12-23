# NOI computer-use contest runtime design

## Decision

Do **not** fork pi. Use upstream packages:

- `@earendil-works/pi-agent-core@1.10.0`
- `@earendil-works/pi-ai@1.10.0`

The contest runner composes pi's `Agent` with a custom tool set and custom
system prompt. This gives the strongest possible cheating boundary without
maintaining a fork:

- pi's default file/shell tools are never constructed
- there is no bash, no filesystem, no clipboard, no host IPC channel
- the model's only effectors are hypervisor-level HID events
- the model's only perception channel is the VM framebuffer

## Runner boundary

The contest runner composes pi's `Agent` with a locked-down tool surface,
an asynchronous HID queue over `InputShaper`, an `AsyncEventHub` for timers
and wakeups, and `ContextCompactor` for 80% warning / 90% SnapCompact.

## Contest tools

The contestant's complete vocabulary is ten verbs: screen perception,
asynchronously queued virtual HID effectors, and private cognitive/scheduling
aids (none of which can touch the host filesystem, network, or bypass HID).
All model-facing prompt templates live as standalone Markdown files under
`src/contest/prompts/` (`system.md`, `context-warning.md`,
`context-compacted.md`, `async-events.md`, and `tools/<name>.md`).

```text
contest orchestrator
  ├─ VM lifecycle (snapshot, clone, boot, prepare-vm.sh)
  ├─ pi Agent instance
  │   ├─ system prompt: contest rules + tools + compaction contract
  │   ├─ tools: look / type / click / press / scroll / drag / cancel_input /
  │   │         notepad / timer / wait
  │   ├─ AsyncEventHub (timers + HID drain notifications + wait suspension)
  │   └─ ContextCompactor (80% warning → 90% local SnapCompact PNG frames)
  ├─ HidQueue (single FIFO queue, instant enqueue + remaining/ETA, cancel)
  │   └─ InputShaper (keyboard token bucket, mouse speed/interpolation, safe release)
  └─ RFB client
      └─ VMware built-in VNC
```

### look

Purpose: return a fresh screenshot of the VM framebuffer, plus a one-line
summary of the current HID queue state.

Shape:

- input: `{ reason?: string }`
- output: PNG image content in the tool result, plus dimensions and HID queue status

Rules:

- screenshots must reflect current framebuffer state
- implementation may encode the already-maintained framebuffer after one or more updates complete
- no host paths or implementation details are exposed to the model

### Asynchronous HID queue (`type`, `click`, `press`, `scroll`, `drag`)

All five HID effectors share a single FIFO `HidQueue` backed by `InputShaper`.
Physical rate limits are never relaxed — instead, the tool call boundary is
decoupled from physical execution time:

- every call validates its arguments synchronously before enqueueing (bad
  coordinates, non-typeable characters, or unknown key names fail immediately
  with no partial hardware input)
- valid calls enqueue immediately and return how many logical keys and actions
  remain in the queue plus the estimated remaining drain time
- while the queue drains in the background at human speed, the contestant can
  keep calling `look`, editing `notepad`, setting a `timer`, or cancelling
- when a non-empty queue finishes draining cleanly, an async `[hid queue idle]`
  notification is emitted (waking `wait` immediately or delivered before the
  next turn)

Per-verb shapes and rules:

- **`type`** `{ text: string }`: ASCII text (`\n` Enter, `\t` Tab); Shift-needing
  chars honestly cost 4 HID events in `InputShaper`.
- **`click`** `{ x, y, button?, count?: 1 | 2 | 3 }`: interpolated pointer
  sweep, VMware pre-click motion assertion, ~120 ms multi-click pacing.
- **`press`** `{ key: string[], count?: number }`: special keys and chords
  with implicit Shift for shifted characters (never doubled).
- **`scroll`** `{ direction: "up" | "down", clicks?: number, x?, y? }`: optional
  pointer move first, rate-limited wheel press/release pairs.
- **`drag`** `{ fromX, fromY, toX, toY, button? }`: press at start, sweep with
  button held, release at end.

### cancel_input

Purpose: immediately stop the currently executing HID action and discard every
pending queued action.

Shape:

- input: `{}`
- output: counts of cancelled actions/keys, already-sent keys, and released held keys/buttons

Rules:

- aborts in-flight pacing timers immediately
- releases any currently held modifier keys (`Shift`, `Ctrl`, etc.) and mouse
  buttons immediately without waiting on rate-limit pacing, preventing stuck
  hardware state in the guest
- never fires a spurious `[hid queue idle]` drain notification

### notepad

Purpose: a single in-memory plain-text scratchpad mirroring physical contest
scratch paper.

Shape:

- input: `{ action: "read" | "write" | "append" | "replace" | "clear", content?, old_text?, new_text? }`
- output: scratchpad content or updated character count

Rules:

- strictly in harness memory (isolated from host FS and guest VM; code still
  enters the VM exclusively via virtual HID)
- preserved untouched across context compactions

### timer

Purpose: schedule asynchronous alarms for timeboxing problems or checking back
on long builds/tests.

Shape:

- input: `{ action: "set" | "cancel" | "list", seconds?, label?, id? }`
- output: timer id / active timer list / cancellation confirmation

Rules:

- when a timer fires, it wakes `wait` immediately if suspended, or injects an
  `[Async events]` notification before the next turn

### wait

Purpose: idle suspension until any asynchronous event arrives (a timer firing
or the HID queue draining).

Shape:

- input: `{ seconds?: number }`
- output: woken event details (or timeout summary) plus current HID queue status

Rules:

- returns immediately if unread async events are already pending
- wakes immediately as soon as any async event fires, even if `seconds` is larger
- refuses to hang indefinitely if nothing is pending and `seconds` is omitted

## Context budget & SnapCompact (`src/contest/compaction.ts`)

Checked before every next turn (`prepareNextTurnWithContext`):

- **80% threshold (`warnThreshold`)**: injects a one-shot context warning
  notifying the contestant that automatic compaction is approaching.
- **90% threshold (`compactThreshold`)**: forces a local, deterministic
  **SnapCompact** pass powered by `@oh-my-pi/snapcompact`. Older turns (grouped
  atomically so tool calls and results are never split) are serialized and
  rasterized into dense pixel-font PNG frames re-attached as a user archive
  message, with zero secondary LLM calls. Leading system messages, recent
  turns, and the contestant's `notepad` remain intact; subsequent compactions
  unfold the accumulated archive text cleanly.

## Cheating boundary

The model must not receive:

- shell execution
- file read/write tools
- network tools
- clipboard access
- direct guest process control
- host filesystem visibility

The only output channel is virtual HID input. The only input channel is screen
pixels. Any code transfer into the VM must therefore happen by physically typed
keystrokes.

## Submission flow

The contestant writes code inside the NOI Linux VM and copies it into the shared
folder `/mnt/hgfs/<contestant-id>`.

The harness treats that shared folder as the official submission box:

- one isolated folder per contestant
- empty at contest start
- never written to by the harness during the contest
- frozen/read at contest end for offline judging

## Machine lifecycle (src/vm.ts)

`ContestMachine` owns one VM as a contest seat: `start`/`stop`/`reset`/
`snapshot`/`revertToSnapshot` wrap vmrun, and `connect()` manages the RFB
loop with boot-tolerant retry. The first successful `connect()` of the
machine's lifetime runs **environment preparation** before returning;
later connects skip it, and `revertToSnapshot` resets the flag.

Preparation steps, every one idempotent:

1. `enableSharedFolders` runtime + persistent — the runtime toggle is
   consumed by power-on, so both must be re-asserted
2. poll `/mnt/hgfs` via `listDirectoryInGuest` until the contestant's
   submission folder is visible — this proves guest boot + open-vm-tools
3. write a no-blank autostart entry into the guest (`writeGuestFile`
   through `runProgramInGuest bash -lc`) — see blanking notes below
4. wait for the framebuffer to settle at the pinned 1920×1080 — reaching
   it means the xrandr autostart ran, i.e. autologin completed and the
   desktop is live

## Spectator surface (src/events.ts, src/spectate.ts)

Every observable fact is emitted once at the layer that owns its truth,
into a lightweight synchronous `HarnessBus`. Three semantic layers:

- **hid.key / hid.pointer** — raw injected HID events, the close-up camera
- **hid.type / hid.press / hid.click / hid.scroll / hid.drag** — human-legible
  input intents (full text, humanized summaries)
- **agent.\* / machine.\*** — the decision stream: tool start/end with args
  and results, assistant text and thinking blocks, power and prepare steps

Design invariants:

- observation is opt-in and zero-cost without observers (one branch per
  write, no per-event closures)
- a throwing observer can never corrupt input or starve other observers
  (emission is wrapped per-observer)
- transports are pure subscribers: `startSpectatorServer` fans events out
  as one JSON message per event over WebSocket `/ws` (default port 9595);
  `recordJsonl` appends one line per event for replay/postmortem;
  `streamScreenFrames` optionally adds throttled PNG screen frames for
  consumers that can't poll `look`
- pi's `tool_execution_end` event carries no `args` (only start does),
  so the bus splits tool events into start/end interfaces instead of a
  wishful union

## External Proctor (`src/proctor/`)

Multi-seat orchestration runs in a **master + isolated subprocess** topology:

```text
ContestProctor (master process) + ProctorServer (HTTP/WS dashboard)
  ├─ authoritative contest clock, milestone reminders, hard time-up cutoff
  ├─ broadcast router (all seats or single seat)
  ├─ bounded-memory monitor (O(1) per seat, ring buffer, on-demand screenshots)
  ├─ [值得注意] attention flags (early idle, high RSS, heartbeat timeout, crash)
  ├─ SHA-256 submission snapshotter at cutoff
  └─ NDJSON stdio IPC ──▶ Seat Worker Subprocess × N (src/proctor/worker.ts)
                            ├─ ContestAgent + HidQueue + Notepad + AsyncEventHub
                            ├─ ContextCompactor (80% warning → 90% SnapCompact)
                            └─ RFB client + memory/metrics heartbeats
```

Memory-control invariants:

- each seat runs in its own OS process (`Bun.spawn`) so VNC framebuffers,
  SnapCompact rasterization, and heaps stay isolated and reclaim cleanly on exit
- raw `hid.key` / `hid.pointer` events and `screen.frame` images never stream
  over IPC by default; screenshots are fetched on demand (`GET /seats/:id/screen.png`)
  and discarded after response
- master keeps only latest metrics + a bounded ring buffer (`maxRecentEvents`)
  per seat; optional audit logs stream directly to JSONL on disk
- if a contestant stops early (`idle` while `phase === "running"`), the proctor
  does not nag them — it flags the seat with `[值得注意]` (`提前停止 (idle)`)
  on the monitor until a broadcast, reminder, or timer wakes it again

### Magpie backend (`src/proctor/magpie.ts`, `src/proctor/config.ts`)

Model credentials, subscription pooling, rate-limit failover, and routing are
delegated to a local **Magpie** (`yetone/magpie`) gateway (auto-discovered via
`baseUrl` → `MAGPIE_URL` → `~/.config/magpie/settings.json` port → default
`http://127.0.0.1:3425`):

- Claude models route via native `anthropic-messages` (`<origin>`)
- Gemini models route via native `google-generative-ai` (`<origin>/v1beta`)
- OpenAI models route via native `openai-responses` (`<origin>/v1`)
- Other pooled models route via `openai-completions` (`<origin>/v1`)

Live model metadata (`context_window`, `max_output_tokens`, `modalities`,
`reasoning`, `reasoning_levels`, `tool_call`, `pricing`, and routing groups)
is fetched directly from Magpie's `/v1/models` endpoint via
`resolveMagpieDriver()` so 80%/90% compaction budgets, cost accounting, and
vision/tool preflight checks stay authoritative without duplicating provider
config in `contest.json` (falling back to `@earendil-works/pi-ai`'s static
catalog only if `/v1/models` is unreachable). See `contest.example.json`,
`bun src/cli.ts models`, and `bun src/cli.ts proctor --config contest.json`.

### Hypervisor abstraction & VM provisioning (`src/hypervisor/`, `src/vmx.ts`, `src/vm-provision.ts`)

Virtualization backends sit behind the vendor-neutral `HypervisorDriver`
interface and `HypervisorRegistry` (`src/hypervisor/types.ts`). Proctor,
control-plane HTTP endpoints (`GET /vms/templates`, `POST /vms/provision`),
the web dashboard, and the CLI (`bun src/cli.ts vms`, `bun src/cli.ts provision`)
never talk to VMware-specific commands or `.vmx` files directly — adding
QEMU/KVM, VirtualBox, or container desktops only requires registering another
driver.

The built-in VMware driver (`src/hypervisor/vmware.ts`, backed by `VmxDocument`
and `vmrun -T ws`) supports:

- lossless `.vmx` parsing and rewriting (preserving CRLF and key ordering)
- `linked` (COW, default) or `full` cloning from a mother snapshot, creating
  an empty per-seat submission folder
- isolating `sharedFolder0.*` to the seat's submission folder (`guestName = contestantId`)
  and stripping leftover shares from the mother
- assigning a dedicated non-colliding `RemoteDisplay.vnc.port` + password and
  removing stale `RemoteDisplay.vnc.key`
- setting all `.vmdk` disks to `independent-nonpersistent` (COW) by default so
  runtime writes never duplicate disks and discard cleanly on power-off while
  submissions persist through `sharedFolder0`

## Notes from bring-up

- VMware shared folders may need runtime enablement after every power-on even
  when `sharedFolder0.*` exists in the `.vmx`; use `prepare-vm.sh`.
- `monitors.xml` in the guest can override the intended resolution; keep the
  golden image pinned to 1920×1080.
- `xrandr` on the mother VM needed an explicit 1080p mode plus a GNOME
  autostart entry.
- X DPMS blanks the screen after idle minutes even though the framebuffer
  resolution reads fine — the first machine screenshot was pure black and
  a HID mouse jiggle instantly woke the NOI desktop. Fixed permanently by
  the `no-blank.desktop` autostart entry written during preparation
  (`xset s off; xset -dpms; xset s noblank`); verified live via
  `xset q` showing `DPMS is Disabled`, blanking off, timeout 0.
- `vmrun runProgramInGuest` never returns the guest program's stdout, and
  pipes/complex quoting in the `-lc` command string degrade unpredictably.
  The reliable evidence path: redirect output to a guest file with plain
  redirection, then `copyFileFromGuestToHost` and read it on the host.
- `bun x tsc` on win32: `mkdirSync(".", { recursive: true })` throws EEXIST
  even though recursive is documented as tolerant — guard bare filenames
  (dirname ".") in the JSONL recorder.
