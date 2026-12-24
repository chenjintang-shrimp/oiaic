/**
 * Manual-driving CLI for the RFB loop — the same primitives the harness
 * exposes to contestants, usable by hand for the bring-up milestone:
 *
 *   bun src/cli.ts shot  --password secret --out screen.png
 *   bun src/cli.ts type  --password secret "echo hello\n"
 *   bun src/cli.ts key   --password secret enter
 *   bun src/cli.ts click --password secret 640 400
 *
 * The password default matches what we'll write into the .vmx; pass
 * --password to override.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { RfbClient } from "./rfb.js";
import { InputShaper } from "./input.js";
import { ContestMachine } from "./vm.js";
import { HarnessBus } from "./events.js";
import { judgeSeat, type JudgeResult } from "./judge/index.js";
import {
  generateContestBoard,
  generateSeatScorecard,
  loadContestBoardFromSiteYaml,
} from "./scorecard/index.js";
import {
  ContestProctor,
  createDefaultContestConfig,
  createDefaultHypervisorRegistry,
  inferMagpieWireApi,
  loadContestConfig,
  lookupCatalogModel,
  probeMagpie,
  startProctorServer,
  type CloneMode,
  type HypervisorKind,
} from "./proctor/index.js";

interface CliArgs {
  command: string;
  positional: string[];
  host: string;
  port: number;
  password: string;
  out: string;
  config?: string;
  magpieUrl?: string;
  autostart: boolean;
  skipProbe: boolean;
  vmRoot?: string;
  hypervisor?: HypervisorKind;
  mother?: string;
  id?: string;
  snapshot?: string;
  cloneMode: CloneMode;
  subDir?: string;
  problemsDir?: string;
  destRoot?: string;
  nonPersistent: boolean;
  overwrite: boolean;
  explicitHost?: string;
  explicitPort?: number;
  // Judge & scorecard options
  contest?: string;
  contestDir?: string;
  manifest?: string;
  target?: string;
  sshKey?: string;
  cpuset?: string;
  model?: string;
  org?: string;
  thinking?: string;
  problems?: string[];
  transcript?: string;
  autopsy?: string;
  forceSync: boolean;
  scorecard: boolean;
  resultPath?: string;
  boardMode: boolean;
  siteYaml?: string;
  alsoHtml: boolean;
  detailed: boolean;
  width?: number;
  height?: number;
  scale?: number;
  explicitOut?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: argv[0] ?? "help",
    positional: [],
    host: "127.0.0.1",
    port: 5900,
    password: "noipwins",
    out: "screen.png",
    autostart: false,
    skipProbe: false,
    cloneMode: "linked",
    nonPersistent: true,
    overwrite: false,
    forceSync: false,
    scorecard: false,
    boardMode: false,
    alsoHtml: false,
    detailed: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host") {
      args.host = argv[++i];
      args.explicitHost = args.host;
    } else if (arg === "--port") {
      args.port = Number(argv[++i]);
      args.explicitPort = args.port;
    } else if (arg === "--password") args.password = argv[++i];
    else if (arg === "--out") {
      args.out = argv[++i];
      args.explicitOut = args.out;
    }
    else if (arg === "--config") args.config = argv[++i];
    else if (arg === "--magpie-url") args.magpieUrl = argv[++i];
    else if (arg === "--autostart") args.autostart = true;
    else if (arg === "--skip-probe") args.skipProbe = true;
    else if (arg === "--vm-root") args.vmRoot = argv[++i];
    else if (arg === "--hypervisor") args.hypervisor = argv[++i] as HypervisorKind;
    else if (arg === "--mother" || arg === "--template") args.mother = argv[++i];
    else if (arg === "--id" || arg === "--seat") args.id = argv[++i];
    else if (arg === "--snapshot") args.snapshot = argv[++i];
    else if (arg === "--mode") {
      const m = argv[++i];
      if (m === "board") args.boardMode = true;
      else args.cloneMode = m as CloneMode;
    }
    else if (arg === "--sub-dir") args.subDir = argv[++i];
    else if (arg === "--problems") args.problemsDir = argv[++i];
    else if (arg === "--dest-root") args.destRoot = argv[++i];
    else if (arg === "--persistent") args.nonPersistent = false;
    else if (arg === "--overwrite") args.overwrite = true;
    else if (arg === "--contest") args.contest = argv[++i];
    else if (arg === "--contest-dir") args.contestDir = argv[++i];
    else if (arg === "--manifest") args.manifest = argv[++i];
    else if (arg === "--target") args.target = argv[++i];
    else if (arg === "--ssh-key") args.sshKey = argv[++i];
    else if (arg === "--cpuset") args.cpuset = argv[++i];
    else if (arg === "--model") args.model = argv[++i];
    else if (arg === "--org") args.org = argv[++i];
    else if (arg === "--thinking") args.thinking = argv[++i];
    else if (arg === "--problem") {
      args.problems ??= [];
      args.problems.push(...argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    }
    else if (arg === "--transcript") args.transcript = argv[++i];
    else if (arg === "--autopsy") args.autopsy = argv[++i];
    else if (arg === "--force-sync") args.forceSync = true;
    else if (arg === "--scorecard") args.scorecard = true;
    else if (arg === "--result") args.resultPath = argv[++i];
    else if (arg === "--site-yaml") args.siteYaml = argv[++i];
    else if (arg === "--html") args.alsoHtml = true;
    else if (arg === "--detailed") args.detailed = true;
    else if (arg === "--width") args.width = Number(argv[++i]);
    else if (arg === "--height") args.height = Number(argv[++i]);
    else if (arg === "--scale") args.scale = Number(argv[++i]);
    else args.positional.push(arg);
  }
  return args;
}

async function connect(args: CliArgs): Promise<RfbClient> {
  const rfb = await RfbClient.connect({
    host: args.host,
    port: args.port,
    password: args.password,
  });
  rfb.start();
  // Let the first full update land before we act on the framebuffer.
  await rfb.nextUpdate();
  return rfb;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  switch (args.command) {
    case "shot": {
      const rfb = await connect(args);
      // connect() already waited for the initial full update. The client
      // keeps the framebuffer current through incremental updates, so
      // encoding it here avoids requesting and transferring the same
      // multi-megapixel frame a second time.
      const png = rfb.framebufferToPng();
      writeFileSync(args.out, png);
      console.log(`saved ${args.out} (${rfb.width}x${rfb.height}, ${png.length} bytes)`);
      rfb.stop();
      break;
    }

    case "type": {
      const text = args.positional.join(" ").replace(/\\n/g, "\n");
      const rfb = await connect(args);
      const shaper = new InputShaper(rfb);
      console.log(`typing ${text.length} chars at ${shaper.limits.keyboardEventsPerSecond} events/s...`);
      const start = performance.now();
      await shaper.type(text);
      console.log(`done in ${((performance.now() - start) / 1000).toFixed(1)}s`);
      rfb.stop();
      break;
    }

    case "key": {
      const rfb = await connect(args);
      const shaper = new InputShaper(rfb);
      if (args.positional.length > 1) await shaper.keyCombo(args.positional);
      else await shaper.key(args.positional[0]);
      console.log("key sent");
      rfb.stop();
      break;
    }

    case "click": {
      const [x, y] = args.positional.map(Number);
      const rfb = await connect(args);
      const shaper = new InputShaper(rfb);
      await shaper.clickAt(x, y);
      console.log(`clicked (${x}, ${y})`);
      rfb.stop();
      break;
    }

    case "machine": {
      // Full lifecycle rehearsal: start (no-op if running) → connect with
      // first-connect preparation → screenshot proof. Events print live so
      // the preparation steps are visible as they complete.
      const bus = new HarnessBus();
      bus.subscribe((event) => {
        if (event.type.startsWith("machine.")) {
          console.log(`[${event.type}] ${"step" in event ? event.step : "action" in event ? event.action : ""} ${"detail" in event ? (event.detail ?? "") : ""}`);
        }
      });
      const machine = new ContestMachine({
        vmxPath: "D:\\VMs\\Noilinux-test\\NOI Linux (Mother).vmx",
        vncPassword: args.password,
        guestUser: "test-00000",
        guestPassword: "ubuntu",
        contestantId: "TST-00001",
        bus,
      });
      console.log("starting VM (no-op if already running)...");
      await machine.start();
      console.log("connecting RFB (first connect runs environment preparation)...");
      const { rfb } = await machine.connect();
      const png = rfb.framebufferToPng();
      writeFileSync(args.out, png);
      console.log(`machine ready — saved ${args.out} (${rfb.width}x${rfb.height}, ${png.length} bytes)`);
      machine.disconnect();
      break;
    }

    case "vms": {
      const registry = createDefaultHypervisorRegistry({
        searchDirs: args.vmRoot ? [args.vmRoot] : undefined,
      });
      const templates = await registry.discoverAllTemplates({
        kind: args.hypervisor,
        searchDirs: args.vmRoot ? [args.vmRoot] : undefined,
      });
      console.log(`Found ${templates.length} VM template(s):`);
      for (const m of templates) {
        const specs = `${m.vcpus ?? "?"} vCPU, ${m.memoryMb ?? "?"} MB`;
        const snaps = m.snapshots.length ? m.snapshots.join(", ") : "(no snapshots)";
        const shares = m.sharedFolders.map((s) => `${s.guestName}->${s.hostPath}`).join(", ") || "none";
        console.log(`  - [${m.hypervisor}] ${m.displayName} [${specs}]`);
        console.log(`    id:        ${m.id}`);
        console.log(`    snapshots: ${snaps}`);
        console.log(`    vnc:       ${m.vnc.ip ?? "127.0.0.1"}:${m.vnc.port ?? "?"} (enabled=${m.vnc.enabled})`);
        console.log(`    shares:    ${shares}`);
      }
      break;
    }

    case "provision": {
      const templateId = args.mother ?? args.positional[0];
      const contestantId = args.id ?? args.positional[1];
      if (!templateId || !contestantId) {
        throw new Error(
          "usage: bun src/cli.ts provision --template <id> --id <contestantId> [--hypervisor vmware] [--snapshot name] [--mode linked|full] [--port 5901] [--sub-dir path] [--persistent] [--overwrite]",
        );
      }
      const registry = createDefaultHypervisorRegistry();
      const driver = registry.get(args.hypervisor);
      const res = await driver.provisionSeat({
        templateId,
        contestantId,
        cloneMode: args.cloneMode,
        snapshot: args.snapshot,
        destRootDir: args.destRoot,
        submissionDir: args.subDir,
        problemsDir: args.problemsDir,
        vncPort: args.explicitPort,
        vncHost: args.host,
        nonPersistent: args.nonPersistent,
        overwrite: args.overwrite,
      });
      console.log(`Provisioned seat ${res.contestantId} via ${res.hypervisor}:`);
      console.log(`  seatVmId:       ${res.seatVmId}`);
      console.log(`  cloneMode:      ${res.cloneMode}${res.snapshot ? ` (snapshot: ${res.snapshot})` : ""}`);
      console.log(`  nonPersistent:  ${res.nonPersistent}`);
      console.log(`  submissionDir:  ${res.submissionDir} -> /mnt/hgfs/${res.contestantId}`);
      if (res.problemsDir) {
        console.log(`  problemsDir:    ${res.problemsDir} -> /mnt/hgfs/problems`);
      }
      console.log(`  vnc:            ${res.rfb.host}:${res.rfb.port}`);
      break;
    }

    case "models": {
      const health = await probeMagpie({ baseUrl: args.magpieUrl });
      const ver = health.version ? ` v${health.version}` : "";
      console.log(`Magpie${ver} at ${health.origin} — ${health.entries.length} model(s):`);
      for (const entry of health.entries) {
        const api = inferMagpieWireApi(entry.id, entry);
        const fallback = lookupCatalogModel(entry.id);
        const ctxNum = entry.contextWindow ?? fallback?.contextWindow;
        const outNum = entry.maxTokens ?? fallback?.maxTokens;
        const ctx = ctxNum ? `${Math.round(ctxNum / 1000)}k` : "?";
        const out = outNum ? `${Math.round(outNum / 1000)}k` : "?";
        const vision = entry.inputModalities?.includes("image") ? "vision" : "text-only";
        const reasoning = entry.reasoningLevels?.length
          ? `think(${entry.reasoningLevels.join("/")})`
          : entry.reasoning
            ? "think"
            : "no-think";
        const label = entry.label ? ` — ${entry.label}` : entry.displayName ? ` — ${entry.displayName}` : "";
        console.log(`  - ${entry.id}  [${api}, ctx ${ctx}, out ${out}, ${vision}, ${reasoning}]${label}`);
      }
      break;
    }

    case "proctor": {
      const explicitConfigPath = args.config ?? args.positional[0];
      const configPath = resolve(explicitConfigPath ?? "contest.json");
      let loaded;
      if (existsSync(configPath)) {
        loaded = loadContestConfig(configPath);
        console.log(`Loaded contest config: ${configPath}`);
      } else if (explicitConfigPath) {
        throw new Error(`contest config not found: ${configPath}`);
      } else {
        loaded = createDefaultContestConfig({
          magpieUrl: args.magpieUrl,
          host: args.explicitHost,
          port: args.explicitPort,
        });
        console.log(
          `No ${configPath} found — starting with empty seat list (saving from the dashboard will write ${configPath}).`,
        );
      }

      if (args.explicitHost) loaded.serverOptions.host = args.explicitHost;
      if (args.explicitPort !== undefined) loaded.serverOptions.port = args.explicitPort;

      if (!args.skipProbe) {
        try {
          const health = await probeMagpie({
            baseUrl: args.magpieUrl ?? loaded.magpieOrigin,
            apiKey: loaded.magpieApiKey,
          });
          console.log(
            `Magpie ready at ${health.origin} (${health.entries.length} pooled models available)`,
          );
          for (const seat of loaded.seatModels) {
            const meta = health.catalog.get(seat.model);
            if (health.entries.length > 0 && !meta) {
              console.warn(
                `[warn] seat ${seat.contestantId} requests model "${seat.model}", which was not listed by ${health.origin}/v1/models`,
              );
              continue;
            }
            if (meta?.inputModalities && !meta.inputModalities.includes("image")) {
              console.warn(
                `[warn] seat ${seat.contestantId} model "${seat.model}" does not advertise image input in Magpie metadata`,
              );
            }
            if (meta?.toolCall === false) {
              console.warn(
                `[warn] seat ${seat.contestantId} model "${seat.model}" does not advertise tool_call support in Magpie metadata`,
              );
            }
          }
        } catch (err) {
          if (args.autostart) throw err;
          console.warn(
            `[warn] Magpie probe failed (${err instanceof Error ? err.message : String(err)}); dashboard will still start.`,
          );
        }
      }

      const hypervisors = createDefaultHypervisorRegistry();
      const proctor = new ContestProctor({ ...loaded.proctorConfig, hypervisors });
      proctor.subscribe((ev) => {
        if (ev.type === "proctor.seat" && ev.attention) {
          console.log(
            `${ev.attentionBadge} seat ${ev.contestantId} (${ev.state}): ${ev.attentionReasons.join(", ")}`,
          );
        } else if (ev.type === "proctor.phase") {
          console.log(`[proctor] phase -> ${ev.phase}${ev.reason ? ` (${ev.reason})` : ""}`);
        } else if (ev.type === "proctor.broadcast") {
          console.log(`[broadcast -> ${ev.target}] (${ev.from}) ${ev.message}`);
        }
      });

      const server = startProctorServer(proctor, {
        ...loaded.serverOptions,
        magpieBaseUrl: args.magpieUrl ?? loaded.magpieOrigin,
        magpieApiKey: loaded.magpieApiKey,
        configPath,
      });
      console.log(`Proctor dashboard listening at ${server.url}`);
      console.log(`OBS broadcast HUD available at ${server.url}/obs`);

      if (args.autostart) {
        if (loaded.proctorConfig.seats.length === 0) {
          throw new Error("cannot --autostart with 0 seats configured");
        }
        console.log(`Preparing ${loaded.proctorConfig.seats.length} contestant subprocess(es)...`);
        await proctor.prepare();
        await proctor.start();
        console.log("Contest started (--autostart).");
      } else {
        console.log(
          `Contest is idle — open ${server.url} to configure models/duration and click Start (or POST ${server.url}/start).`,
        );
      }

      await new Promise<void>((resolve) => {
        let shuttingDown = false;
        const shutdown = async (signal: string) => {
          if (shuttingDown) return;
          shuttingDown = true;
          console.log(`\nReceived ${signal}, finishing contest and freezing submissions...`);
          await proctor.finish(`signal_${signal}`);
          server.close();
          resolve();
        };
        process.on("SIGINT", () => void shutdown("SIGINT"));
        process.on("SIGTERM", () => void shutdown("SIGTERM"));
      });
      break;
    }

    case "judge": {
      const contestId = args.contest ?? args.positional[0];
      const seatId = args.id ?? args.positional[1];
      if (!contestId || !seatId) {
        throw new Error(
          "usage: bun src/cli.ts judge --contest <id> --seat <TST-00001> [--target wsl://|ssh://host|local://] " +
            "[--sub-dir path] [--model id] [--thinking level] [--problem p1,p2] [--scorecard]",
        );
      }
      const target = args.target ?? "wsl://";
      const { result, outPath } = await judgeSeat({
        contestId,
        contestDir: args.contestDir,
        manifestPath: args.manifest,
        seatId,
        submissionDir: args.subDir,
        model: args.model,
        org: args.org,
        thinkingLevel: args.thinking,
        target,
        sshKey: args.sshKey,
        cpuset: args.cpuset,
        onlyProblems: args.problems,
        transcriptPath: args.transcript,
        autopsyPath: args.autopsy,
        outPath: args.explicitOut,
        forceSyncData: args.forceSync,
        onProgress: (msg) => console.log(`[judge] ${msg}`),
      });

      console.log(
        `\n[judge] ${result.contestName} · ${result.seatId} (${result.model}) => ${result.totalScore} / ${result.maxScore} (${result.passedCases}/${result.totalCases} AC)`,
      );
      for (const p of result.problems) {
        console.log(
          `  - ${p.id.padEnd(14)} ${String(p.score).padStart(4)} / ${String(p.maxScore).padEnd(4)}  [${p.summary}]`,
        );
      }
      console.log(`[judge] saved result -> ${outPath}`);

      if (args.scorecard) {
        const cardOut = join(dirname(outPath), "scorecard.png");
        const rendered = await generateSeatScorecard({
          result,
          outPath: cardOut,
          alsoWriteHtml: args.alsoHtml,
          detailed: args.detailed,
          width: args.width,
          height: args.height,
          scale: args.scale,
        });
        console.log(`[scorecard] saved -> ${rendered.outPath}`);
      }
      break;
    }

    case "scorecard": {
      if (args.boardMode || (!args.resultPath && args.contest)) {
        const contestId = args.contest ?? args.positional[0];
        if (!contestId) {
          throw new Error(
            "usage: bun src/cli.ts scorecard --contest <id> --mode board [--site-yaml site/data.yaml] [--out board.png]",
          );
        }
        const board = loadContestBoardFromSiteYaml(contestId, args.siteYaml);
        const outPath = args.explicitOut ?? join("runs", contestId, "leaderboard.png");
        const rendered = await generateContestBoard({
          board,
          outPath,
          width: args.width,
          height: args.height,
          scale: args.scale,
          alsoWriteHtml: args.alsoHtml,
        });
        console.log(`[scorecard] leaderboard saved -> ${rendered.outPath}`);
      } else {
        const resultFile = args.resultPath ?? args.positional[0];
        if (!resultFile || !existsSync(resultFile)) {
          throw new Error(
            "usage: bun src/cli.ts scorecard --result <result.json> [--out scorecard.png] [--html]",
          );
        }
        const result = JSON.parse(readFileSync(resultFile, "utf8")) as JudgeResult;
        const outPath = args.explicitOut ?? join(dirname(resolve(resultFile)), "scorecard.png");
        const rendered = await generateSeatScorecard({
          result,
          outPath,
          width: args.width,
          height: args.height,
          scale: args.scale,
          alsoWriteHtml: args.alsoHtml,
          detailed: args.detailed,
        });
        console.log(`[scorecard] seat scorecard saved -> ${rendered.outPath}`);
      }
      break;
    }

    default:
      console.log(
        "usage: bun src/cli.ts <shot|type|key|click|machine|vms|provision|models|proctor|judge|scorecard> [args] " +
          "[--config contest.json] [--autostart] [--contest id] [--seat TST-00001] [--target wsl://|ssh://host]",
      );
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
