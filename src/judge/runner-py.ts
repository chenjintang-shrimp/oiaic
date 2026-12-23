/**
 * Self-contained Python 3 Linux judge kernel pushed to the target WSL2 / SSH / local
 * Linux host on each run. Zero third-party Python dependencies required.
 */

export const JUDGE_RUNNER_PY = String.raw`#!/usr/bin/env python3
"""OIAIC Linux Judge Runner — self-contained single-file executor."""
import hashlib
import json
import math
import os
import re
import resource
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from pathlib import Path


def natural_key(text: str):
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", text)]


def read_cpu_model() -> str:
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if line.lower().startswith("model name"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return ""


def get_compiler_version(compiler: str) -> str:
    try:
        out = subprocess.check_output(
            [compiler, "--version"], stderr=subprocess.STDOUT, timeout=5
        ).decode("utf-8", errors="replace")
        return out.splitlines()[0].strip() if out else compiler
    except Exception:
        return compiler


def ensure_zip_extracted(data_dir: Path, zip_name: str, password: str | None = None) -> Path:
    zip_path = data_dir / zip_name
    if not zip_path.exists():
        raise FileNotFoundError(f"dataZip not found: {zip_path}")
    extract_dir = data_dir / f".extracted-{zip_path.stem}"
    marker = extract_dir / ".oiaic-extracted"
    if not marker.exists():
        if extract_dir.exists():
            shutil.rmtree(extract_dir, ignore_errors=True)
        extract_dir.mkdir(parents=True, exist_ok=True)
        if password:
            # Prefer 7z (handles AES-256 zip compress_type=99), fall back to unzip / zipfile
            if shutil.which("7z"):
                res = subprocess.run(
                    ["7z", "x", "-y", f"-p{password}", f"-o{extract_dir}", str(zip_path)],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120
                )
                if res.returncode != 0:
                    raise RuntimeError(f"7z failed to extract {zip_name}: {res.stdout.decode('utf-8', 'replace')[:400]}")
            elif shutil.which("unzip"):
                res = subprocess.run(
                    ["unzip", "-o", "-P", password, str(zip_path), "-d", str(extract_dir)],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120
                )
                if res.returncode != 0:
                    raise RuntimeError(f"unzip failed to extract {zip_name}: {res.stdout.decode('utf-8', 'replace')[:400]}")
            else:
                with zipfile.ZipFile(zip_path, "r") as zf:
                    zf.extractall(extract_dir, pwd=password.encode("utf-8"))
        else:
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
        marker.write_text("ok\n", encoding="utf-8")
    return extract_dir


def discover_cases(prob: dict, data_dir: Path, search_dir: Path) -> list:
    explicit = prob.get("cases")
    if explicit:
        resolved = []
        for idx, c in enumerate(explicit, 1):
            in_p = search_dir / c["input"]
            if not in_p.exists():
                in_p = data_dir / c["input"]
            ans_p = None
            if c.get("answer"):
                cand = search_dir / c["answer"]
                ans_p = cand if cand.exists() else (data_dir / c["answer"])
            resolved.append({
                "id": str(c.get("id", f"{idx:02d}")),
                "label": c.get("label"),
                "input": str(in_p),
                "answer": str(ans_p) if ans_p and ans_p.exists() else None,
                "score": float(c.get("score", 0)),
                "subtask": c.get("subtask"),
            })
        return resolved

    prefix = prob.get("casePrefix") or prob["id"]
    # Recursively scan search_dir for .in files matching prefix (or all .in if none match)
    all_ins = []
    for root, dirs, files in os.walk(search_dir):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d != "__MACOSX"]
        for f in files:
            if f.endswith(".in"):
                all_ins.append(Path(root) / f)

    matched = [p for p in all_ins if p.stem.startswith(prefix)]
    if not matched:
        matched = all_ins
    matched.sort(key=lambda p: natural_key(p.stem))

    case_scores = prob.get("caseScores")
    max_score = float(prob.get("maxScore", 100))
    n = len(matched)
    cases = []
    for idx, in_path in enumerate(matched):
        ans_path = None
        for ext in (".ans", ".out"):
            cand = in_path.with_suffix(ext)
            if cand.exists():
                ans_path = cand
                break
        if case_scores and idx < len(case_scores):
            sc = float(case_scores[idx])
        elif n > 0:
            sc = max_score / n
        else:
            sc = 0.0
        # Derive clean numeric or stem ID
        m = re.search(r"(\d+)$", in_path.stem)
        cid = f"{int(m.group(1)):02d}" if m else f"{idx + 1:02d}"
        cases.append({
            "id": cid,
            "label": None,
            "input": str(in_path),
            "answer": str(ans_path) if ans_path else None,
            "score": sc,
            "subtask": None,
        })
    return cases


def compare_diff(out_path: Path, ans_path: Path) -> tuple[bool, str]:
    """Line-by-line trailing-whitespace-tolerant comparison (OI standard)."""
    if not out_path.exists():
        return False, "no output file produced"
    if not ans_path or not ans_path.exists():
        return False, "missing expected answer file"

    with open(out_path, "r", encoding="utf-8", errors="replace") as fo, \
         open(ans_path, "r", encoding="utf-8", errors="replace") as fa:
        out_lines = [line.rstrip() for line in fo]
        ans_lines = [line.rstrip() for line in fa]

    while out_lines and out_lines[-1] == "":
        out_lines.pop()
    while ans_lines and ans_lines[-1] == "":
        ans_lines.pop()

    if len(out_lines) != len(ans_lines):
        return False, f"line count mismatch: got {len(out_lines)}, expected {len(ans_lines)}"
    for i, (ol, al) in enumerate(zip(out_lines, ans_lines), 1):
        if ol != al:
            got_snip = ol[:48] + ("..." if len(ol) > 48 else "")
            exp_snip = al[:48] + ("..." if len(al) > 48 else "")
            return False, f"line {i}: got '{got_snip}', exp '{exp_snip}'"
    return True, ""


def extract_output_hint(out_path: Path) -> str:
    if not out_path.exists():
        return ""
    try:
        lines = [ln.strip() for ln in out_path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
    except OSError:
        return ""
    for ln in lines:
        if ln.startswith("Wrong Answer:"):
            return ln[len("Wrong Answer:"):].strip()[:120]
    if len(lines) == 3 and re.fullmatch(r"[0-9a-f]{32,64}", lines[0]) and re.fullmatch(r"[0-9a-f]{32,64}", lines[2]):
        parts = lines[1].split()
        if len(parts) == 2 and all(p.isdigit() for p in parts):
            return f"Q={parts[0]} S={parts[1]}"
    return ""


def run_sandboxed(
    cmd: list[str],
    cwd: Path,
    time_limit_sec: float,
    memory_limit_mb: float,
    stdin_path: Path | None = None,
    stdout_path: Path | None = None,
    cpuset: str | None = None,
) -> dict:
    """Run a single command inside an isolated session/process-group with strict killpg."""
    full_cmd = (["taskset", "-c", cpuset] + cmd) if cpuset else cmd
    cpu_hard = max(1, int(math.ceil(time_limit_sec)) + 1)
    # Virtual address space ceiling (RSS is checked strictly via ru_maxrss)
    as_bytes = int((memory_limit_mb + 256) * 1024 * 1024)
    stack_bytes = int(memory_limit_mb * 1024 * 1024)
    fsize_bytes = 256 * 1024 * 1024

    def preexec():
        os.setsid()
        try:
            soft, hard = resource.getrlimit(resource.RLIMIT_STACK)
            target_stack = stack_bytes if hard == resource.RLIM_INFINITY else min(stack_bytes, hard)
            resource.setrlimit(resource.RLIMIT_STACK, (target_stack, hard))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_CPU, (cpu_hard, cpu_hard + 1))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_AS, (as_bytes, as_bytes))
        except Exception:
            pass
        try:
            resource.setrlimit(resource.RLIMIT_FSIZE, (fsize_bytes, fsize_bytes))
        except Exception:
            pass

    fin = open(stdin_path, "rb") if stdin_path else subprocess.DEVNULL
    fout = open(stdout_path, "wb") if stdout_path else subprocess.DEVNULL
    wall_limit = max(time_limit_sec * 2.5, time_limit_sec + 2.0)

    timed_out = threading.Event()
    t0 = time.monotonic()
    try:
        proc = subprocess.Popen(
            full_cmd,
            cwd=str(cwd),
            stdin=fin,
            stdout=fout,
            stderr=subprocess.PIPE,
            preexec_fn=preexec,
        )

        def watchdog():
            timed_out.set()
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass

        timer = threading.Timer(wall_limit, watchdog)
        timer.daemon = True
        timer.start()
        try:
            _, status, rusage = os.wait4(proc.pid, 0)
        finally:
            timer.cancel()
            # Always reap/kill any stray children left in the process group
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            stderr_bytes = proc.stderr.read(4096) if proc.stderr else b""
            if proc.stderr:
                proc.stderr.close()

        wall_ms = int(round((time.monotonic() - t0) * 1000))
        cpu_ms = int(round((rusage.ru_utime + rusage.ru_stime) * 1000))
        # On Linux ru_maxrss is in KiB
        mem_kb = int(rusage.ru_maxrss)
        exit_code = os.waitstatus_to_exitcode(status)
        sig = -exit_code if exit_code < 0 else 0

        return {
            "timedOut": timed_out.is_set(),
            "cpuMs": cpu_ms,
            "wallMs": wall_ms,
            "memoryKb": mem_kb,
            "exitCode": exit_code if exit_code >= 0 else None,
            "signal": sig if sig > 0 else None,
            "stderr": stderr_bytes.decode("utf-8", errors="replace").strip(),
        }
    finally:
        if fin is not subprocess.DEVNULL:
            fin.close()
        if fout is not subprocess.DEVNULL:
            fout.close()


def compile_cpp(compiler: str, flags: list[str], sources: list[str], out_bin: Path, cwd: Path) -> tuple[bool, str]:
    cmd = [compiler, *flags, *sources, "-o", str(out_bin)]
    try:
        res = subprocess.run(
            cmd,
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=30,
        )
        log = res.stdout.decode("utf-8", errors="replace")[:8192]
        return res.returncode == 0, log.strip()
    except subprocess.TimeoutExpired:
        return False, "compilation timed out (>30s)"
    except Exception as e:
        return False, str(e)


def run_checker(
    checker_kind: str,
    checker_bin: Path | None,
    in_path: Path,
    out_path: Path,
    ans_path: Path | None,
    max_score: float,
) -> tuple[str, float, str]:
    if checker_kind == "diff" or not checker_bin:
        ok, msg = compare_diff(out_path, ans_path)
        return ("AC", max_score, "") if ok else ("WA", 0.0, msg)

    if checker_kind == "noi-arbiter":
        score_file = Path("/tmp/_eval.score")
        try:
            score_file.unlink(missing_ok=True)
        except OSError:
            pass
        res = subprocess.run(
            [str(checker_bin), str(in_path), str(out_path), str(ans_path or "")],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
        )
        msg = ""
        ratio = 0.0
        if score_file.exists():
            lines = score_file.read_text(encoding="utf-8", errors="replace").splitlines()
            msg = lines[0].strip() if len(lines) >= 1 else ""
            if len(lines) >= 2:
                try:
                    raw_val = float(lines[1].strip())
                    ratio = max(0.0, min(1.0, raw_val / 10.0))
                except ValueError:
                    ratio = 0.0
        hint = extract_output_hint(out_path)
        if not msg and hint:
            msg = hint
        sc = float(math.floor(ratio * max_score + 1e-6))
        if sc >= max_score - 1e-6 and max_score > 0:
            return "AC", max_score, msg
        if sc > 0:
            return "PC", sc, msg
        return "WA", 0.0, msg

    # testlib / custom checker: <in> <out> <ans>
    res = subprocess.run(
        [str(checker_bin), str(in_path), str(out_path), str(ans_path or "")],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
    )
    msg = (res.stderr.decode("utf-8", errors="replace") or res.stdout.decode("utf-8", errors="replace")).strip()[:200]
    if res.returncode == 0:
        return "AC", max_score, msg
    if res.returncode == 7:
        m = re.search(r"points?\s+([0-9.]+)", msg, re.IGNORECASE)
        ratio = max(0.0, min(1.0, float(m.group(1)))) if m else 0.0
        sc = round(ratio * max_score, 2)
        return ("PC" if sc > 0 else "WA"), sc, msg
    return "WA", 0.0, msg


def summarize_problem(cases: list[dict], compile_ok: bool) -> str:
    if not compile_ok:
        return "CE"
    counts: dict[str, int] = {}
    for c in cases:
        v = c["verdict"]
        counts[v] = counts.get(v, 0) + 1
    order = ["AC", "PC", "TLE", "MLE", "RE", "WA", "CE", "SE", "SKIP"]
    parts = [f"{counts[v]} {v}" for v in order if counts.get(v)]
    return " / ".join(parts) if parts else "0 cases"


def judge_problem(prob: dict, contest_cache: Path, sub_dir: Path, cpuset: str | None) -> dict:
    pid = prob["id"]
    src_name = prob.get("sourceFile") or f"{pid}.cpp"
    src_path = sub_dir / src_name
    tl = float(prob.get("timeLimitSec", 2.0))
    ml = float(prob.get("memoryLimitMb", 512))
    max_score = float(prob.get("maxScore", 100))
    io_mode = prob.get("ioMode", "stdio")
    io_name = prob.get("ioName") or pid
    compiler = prob.get("compiler") or "g++"
    compile_flags = list(prob.get("compileFlags") or ["-O2", "-std=c++14", "-pipe"])

    data_dir = contest_cache / (prob.get("dataDir") or pid)
    search_dir = data_dir
    if prob.get("dataZip"):
        zip_pwd = prob.get("dataZipPassword") or os.environ.get("OIAIC_ZIP_PASSWORD")
        search_dir = ensure_zip_extracted(data_dir, prob["dataZip"], zip_pwd)

    cases_spec = discover_cases(prob, data_dir, search_dir)

    if not src_path.exists():
        empty_cases = [
            {
                "id": c["id"],
                "label": c.get("label"),
                "verdict": "SKIP",
                "score": 0,
                "maxScore": round(c["score"], 2),
                "timeMs": 0,
                "memoryKb": 0,
                "message": f"source file not found: {src_name}",
                "subtask": c.get("subtask"),
            }
            for c in cases_spec
        ]
        return {
            "id": pid,
            "label": prob.get("label"),
            "type": prob.get("type"),
            "sourceFile": src_name,
            "timeLimitSec": tl,
            "memoryLimitMb": ml,
            "score": 0,
            "maxScore": max_score,
            "passedCases": 0,
            "totalCases": len(empty_cases),
            "compileOk": False,
            "compileLog": f"source file not found: {src_name}",
            "summary": "未提交",
            "cases": empty_cases,
        }

    src_bytes = src_path.read_bytes()
    src_sha = hashlib.sha256(src_bytes).hexdigest()

    work_root = Path(tempfile.mkdtemp(prefix=f"oiaic-prob-{pid}-"))
    try:
        build_dir = work_root / "build"
        build_dir.mkdir()
        shutil.copy2(src_path, build_dir / src_name)

        compile_sources = [src_name]
        if io_mode in ("grader", "interactive-grader"):
            for gf in prob.get("graderFiles") or []:
                gpath = data_dir / gf
                if not gpath.exists():
                    gpath = search_dir / gf
                shutil.copy2(gpath, build_dir / Path(gf).name)
                if gf.endswith((".cpp", ".cc", ".cxx", ".c")):
                    compile_sources.append(Path(gf).name)

        bin_path = build_dir / "solution"
        compile_ok, compile_log = compile_cpp(compiler, compile_flags, compile_sources, bin_path, build_dir)
        if not compile_ok:
            ce_cases = [
                {
                    "id": c["id"],
                    "label": c.get("label"),
                    "verdict": "CE",
                    "score": 0,
                    "maxScore": round(c["score"], 2),
                    "timeMs": 0,
                    "memoryKb": 0,
                    "message": "Compile Error",
                    "subtask": c.get("subtask"),
                }
                for c in cases_spec
            ]
            return {
                "id": pid,
                "label": prob.get("label"),
                "type": prob.get("type"),
                "sourceFile": src_name,
                "sourceBytes": len(src_bytes),
                "sourceSha256": src_sha,
                "timeLimitSec": tl,
                "memoryLimitMb": ml,
                "score": 0,
                "maxScore": max_score,
                "passedCases": 0,
                "totalCases": len(ce_cases),
                "compileOk": False,
                "compileLog": compile_log,
                "summary": "CE",
                "cases": ce_cases,
            }

        # Compile optional custom checker
        checker_cfg = prob.get("checker") or {"kind": "diff"}
        checker_kind = checker_cfg.get("kind", "diff")
        checker_bin = None
        if checker_kind != "diff" and checker_cfg.get("source"):
            chk_src = data_dir / checker_cfg["source"]
            if not chk_src.exists():
                chk_src = search_dir / checker_cfg["source"]
            chk_dir = work_root / "checker"
            chk_dir.mkdir()
            shutil.copy2(chk_src, chk_dir / chk_src.name)
            # Copy any sibling headers (e.g. testlib.h)
            for hdr in data_dir.glob("*.h"):
                shutil.copy2(hdr, chk_dir / hdr.name)
            checker_bin = chk_dir / "checker"
            chk_flags = list(checker_cfg.get("compileFlags") or ["-O2", "-std=c++17"])
            chk_ok, chk_log = compile_cpp(compiler, chk_flags, [chk_src.name], checker_bin, chk_dir)
            if not chk_ok:
                raise RuntimeError(f"failed to compile checker {chk_src.name}: {chk_log}")

        case_results = []
        for c in cases_spec:
            run_dir = work_root / f"run-{c['id']}"
            run_dir.mkdir()
            in_path = Path(c["input"])
            ans_path = Path(c["answer"]) if c.get("answer") else None
            use_file_io = io_mode in ("file", "grader", "interactive-grader")

            if use_file_io:
                shutil.copy2(in_path, run_dir / f"{io_name}.in")
                out_path = run_dir / f"{io_name}.out"
                exec_res = run_sandboxed(
                    [str(bin_path)],
                    cwd=run_dir,
                    time_limit_sec=tl,
                    memory_limit_mb=ml,
                    cpuset=cpuset,
                )
            else:
                out_path = run_dir / "stdout.out"
                exec_res = run_sandboxed(
                    [str(bin_path)],
                    cwd=run_dir,
                    time_limit_sec=tl,
                    memory_limit_mb=ml,
                    stdin_path=in_path,
                    stdout_path=out_path,
                    cpuset=cpuset,
                )

            tl_ms = int(round(tl * 1000))
            ml_kb = int(round(ml * 1024))
            time_ms = exec_res["cpuMs"] if exec_res["cpuMs"] > 0 else exec_res["wallMs"]
            mem_kb = exec_res["memoryKb"]

            verdict = "AC"
            sc = 0.0
            msg = ""

            if exec_res["timedOut"] or exec_res["cpuMs"] > tl_ms or exec_res["signal"] == signal.SIGXCPU:
                verdict = "TLE"
                time_ms = max(time_ms, tl_ms)
                msg = f"time limit exceeded ({time_ms}ms > {tl_ms}ms)"
            elif mem_kb > ml_kb:
                verdict = "MLE"
                msg = f"memory limit exceeded ({mem_kb // 1024} MiB > {int(ml)} MiB)"
            elif exec_res["signal"] or (exec_res["exitCode"] not in (0, None)):
                verdict = "RE"
                if exec_res["signal"]:
                    msg = f"killed by signal {exec_res['signal']}"
                else:
                    msg = f"exit code {exec_res['exitCode']}"
            else:
                verdict, sc, msg = run_checker(
                    checker_kind, checker_bin, in_path, out_path, ans_path, float(c["score"])
                )

            case_results.append({
                "id": c["id"],
                "label": c.get("label"),
                "verdict": verdict,
                "score": round(sc, 2),
                "maxScore": round(float(c["score"]), 2),
                "timeMs": time_ms,
                "memoryKb": mem_kb,
                "exitCode": exec_res["exitCode"],
                "signal": exec_res["signal"],
                "message": msg or None,
                "subtask": c.get("subtask"),
            })
            shutil.rmtree(run_dir, ignore_errors=True)

        # Aggregate score (subtasks if configured, else sum of cases)
        subtasks = prob.get("subtasks")
        if subtasks:
            by_id = {c["id"]: c for c in case_results}
            total_sc = 0.0
            for st in subtasks:
                st_cases = [by_id[cid] for cid in st.get("cases", []) if cid in by_id]
                if not st_cases:
                    continue
                if st.get("scoring") == "min":
                    ratios = [
                        (c["score"] / c["maxScore"]) if c["maxScore"] > 0 else (1.0 if c["verdict"] == "AC" else 0.0)
                        for c in st_cases
                    ]
                    total_sc += round(min(ratios) * float(st["score"]), 2)
                else:
                    total_sc += sum(c["score"] for c in st_cases)
        else:
            total_sc = sum(c["score"] for c in case_results)

        total_sc = round(total_sc, 2)
        if abs(total_sc - round(total_sc)) < 1e-6:
            total_sc = int(round(total_sc))

        passed = sum(1 for c in case_results if c["verdict"] == "AC")
        display_mode = prob.get("displayMode", "auto")
        if display_mode == "auto":
            display_mode = "rows" if (len(case_results) <= 6 or io_mode == "interactive-grader") else "grid"

        return {
            "id": pid,
            "label": prob.get("label"),
            "type": prob.get("type"),
            "sourceFile": src_name,
            "sourceBytes": len(src_bytes),
            "sourceSha256": src_sha,
            "timeLimitSec": tl,
            "memoryLimitMb": ml,
            "score": total_sc,
            "maxScore": max_score,
            "passedCases": passed,
            "totalCases": len(case_results),
            "compileOk": True,
            "compileLog": compile_log or None,
            "summary": summarize_problem(case_results, True),
            "displayMode": display_mode,
            "cases": case_results,
        }
    finally:
        shutil.rmtree(work_root, ignore_errors=True)


def main():
    job = json.loads(sys.stdin.read())
    contest_cache = Path(job["contestCacheDir"]).expanduser()
    sub_dir = Path(job["submissionDir"]).expanduser()
    cpuset = job.get("cpuset")
    manifest = job["manifest"]
    only_problems = set(job.get("onlyProblems") or [])

    problems_out = []
    for prob in manifest["problems"]:
        if only_problems and prob["id"] not in only_problems:
            continue
        problems_out.append(judge_problem(prob, contest_cache, sub_dir, cpuset))

    compiler = manifest.get("defaultCompiler") or "g++"
    env_info = {
        "hostname": socket.gethostname(),
        "kernel": " ".join(os.uname()[:3]) if hasattr(os, "uname") else sys.platform,
        "cpuModel": read_cpu_model(),
        "compilerVersion": get_compiler_version(compiler),
        "compileFlags": manifest.get("defaultCompileFlags") or ["-O2", "-std=c++14", "-pipe"],
        "cpuset": cpuset,
    }

    print(json.dumps({"env": env_info, "problems": problems_out}, ensure_ascii=False))


if __name__ == "__main__":
    main()
`;
