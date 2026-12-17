#!/usr/bin/env python3
"""QuoteBook 2.0 Verification Harness (v2).

Usage:
  python3 scripts/harness.py --fast            # L1 + L2
  python3 scripts/harness.py --all --phase 0   # L1-L4 up to phase 0
  python3 scripts/harness.py --all --phase 2   # L1-L4 up to phase 2
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
REPORT_PATH = ROOT / ".harness-report.json"


@dataclass
class CheckResult:
    layer: str
    name: str
    phase: int
    status: str  # "pass" | "fail" | "skip"
    duration_ms: int
    details: str = ""


def resolve_python() -> str:
    venv_bin = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if venv_bin.exists():
        return str(venv_bin)
    return sys.executable


def run_cmd(cmd: list[str], cwd: Path = ROOT, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    full_env = {**os.environ, **(env or {})}
    return subprocess.run(cmd, cwd=str(cwd), env=full_env, capture_output=True, text=True)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_dependencies(run_all: bool, python_bin: str) -> list[str]:
    errors = []
    if not shutil.which("node"):
        errors.append("Missing `node` in PATH. Install Node.js 20+.")
    if not (ROOT / "node_modules").exists():
        errors.append("Missing `node_modules/`. Run `npm ci` first.")
    res = run_cmd([python_bin, "-c", "import django"])
    if res.returncode != 0:
        errors.append(f"Django not installed in {python_bin}. Run `pip install -r backend/requirements.txt`.")
    if run_all:
        w = run_cmd([python_bin, "-c", "import waitress"])
        if w.returncode != 0:
            errors.append(f"waitress not installed in {python_bin}. Run `pip install -r backend/requirements-desktop.txt`.")
        pw = run_cmd(["npx", "playwright", "--version"])
        if pw.returncode != 0:
            errors.append("Playwright CLI unavailable. Run `npm ci && npx playwright install chromium`.")
    return errors


# ---------- Layer 1: Repo hygiene & static checks ----------

def check_tracked_files() -> tuple[bool, str]:
    uploads = run_cmd(["git", "ls-files", "backend/uploads/"])
    if uploads.returncode != 0:
        return False, f"git ls-files failed: {uploads.stderr.strip()}"
    allowed = {"backend/uploads/.gitkeep", "backend/uploads/pdfs/.gitkeep"}
    tracked_uploads = {line.strip() for line in uploads.stdout.splitlines() if line.strip()}
    unexpected = sorted(tracked_uploads - allowed)
    pdfs = run_cmd(["git", "ls-files", "*.pdf", "**/*.pdf"])
    tracked_pdfs = [line.strip() for line in pdfs.stdout.splitlines() if line.strip()]
    issues = []
    if unexpected:
        issues.append(f"Unexpected files in backend/uploads/: {unexpected}")
    if tracked_pdfs:
        issues.append(f"Tracked PDF files forbidden: {tracked_pdfs}")
    if issues:
        return False, "; ".join(issues)
    return True, "No tracked user files or PDFs."


def check_js_syntax() -> tuple[bool, str]:
    targets: list[Path] = []
    for folder in ("frontend", "desktop", "scripts", "eval"):
        base = ROOT / folder
        if not base.exists():
            continue
        for p in sorted(base.rglob("*.js")):
            if "assets/editor.bundle.js" in p.as_posix() or "assets/vendor/" in p.as_posix():
                continue
            targets.append(p)
        for p in sorted(base.rglob("*.mjs")):
            if "assets/vendor/" in p.as_posix():
                continue
            targets.append(p)
    failures = []
    for file_path in targets:
        res = run_cmd(["node", "--check", str(file_path)])
        if res.returncode != 0:
            failures.append(f"{file_path.relative_to(ROOT)}: {res.stderr.strip()}")
    if failures:
        return False, "\n".join(failures)
    return True, f"Checked {len(targets)} JS/MJS files."


def check_editor_bundle_drift() -> tuple[bool, str]:
    bundle = ROOT / "frontend" / "assets" / "editor.bundle.js"
    if not bundle.exists():
        return False, "Missing frontend/assets/editor.bundle.js"
    before = sha256_file(bundle)
    res = run_cmd(["node", "scripts/build_editor.js"])
    if res.returncode != 0:
        return False, f"build_editor.js failed: {res.stderr.strip()}"
    after = sha256_file(bundle)
    if before != after:
        return False, f"editor.bundle.js drifted (before={before[:12]}, after={after[:12]}). Rebuild and commit."
    return True, f"Bundle reproducible (sha256={after[:12]})."


def check_python_syntax(python_bin: str) -> tuple[bool, str]:
    py_files: list[Path] = []
    for folder in ("backend", "desktop", "scripts"):
        base = ROOT / folder
        if base.exists():
            py_files.extend(sorted(base.rglob("*.py")))
    if (ROOT / "run.py").exists():
        py_files.append(ROOT / "run.py")
    failures = []
    for p in py_files:
        res = run_cmd([python_bin, "-m", "py_compile", str(p)])
        if res.returncode != 0:
            failures.append(f"{p.relative_to(ROOT)}: {res.stderr.strip()}")
    if failures:
        return False, "\n".join(failures)
    return True, f"Compiled {len(py_files)} Python files."


def check_migrations(python_bin: str) -> tuple[bool, str]:
    with tempfile.TemporaryDirectory(prefix="quotebook-migcheck-") as tmp:
        res = run_cmd(
            [python_bin, "backend/manage.py", "makemigrations", "--check", "--dry-run"],
            env={"QUOTEBOOK_DATA_DIR": tmp},
        )
    if res.returncode != 0:
        return False, (res.stdout + "\n" + res.stderr).strip()
    return True, "All Django migrations up to date."


def check_dead_code_reachability() -> tuple[bool, str]:
    res = run_cmd(["node", "scripts/check_reachability.mjs"])
    if res.returncode != 0:
        return False, (res.stderr or res.stdout).strip()
    return True, res.stdout.strip()


def check_offline_self_contained() -> tuple[bool, str]:
    url_re = re.compile(r"https?://[^\s'\"`<>)]+")
    whitelist = ("http://www.w3.org/", "https://www.w3.org/", "https://example.org", "https://…", "https://doi.org/")
    violations = []
    for ext in ("*.html", "*.js", "*.css"):
        for p in sorted((ROOT / "frontend").rglob(ext)):
            rel = p.relative_to(ROOT).as_posix()
            if "assets/vendor/" in rel or "assets/editor.bundle.js" in rel:
                continue
            text = p.read_text(encoding="utf-8", errors="ignore")
            for idx, line in enumerate(text.splitlines(), 1):
                for m in url_re.finditer(line):
                    u = m.group(0)
                    if any(u.startswith(w) for w in whitelist):
                        continue
                    violations.append(f"{rel}:{idx}: {u}")
    if violations:
        return False, "External URLs found:\n" + "\n".join(violations[:20])
    return True, "No external CDN URLs in frontend/."


def check_vendor_reproducible_and_budget() -> tuple[bool, str]:
    vendor_dir = ROOT / "frontend" / "assets" / "vendor"
    if not vendor_dir.exists():
        return False, "Missing frontend/assets/vendor/. Run `npm run build:vendor`."

    def dir_fingerprint(path: Path) -> tuple[str, int]:
        h = hashlib.sha256()
        total = 0
        for p in sorted(path.rglob("*")):
            if p.is_file():
                rel = p.relative_to(path).as_posix()
                data = p.read_bytes()
                total += len(data)
                h.update(rel.encode("utf-8"))
                h.update(hashlib.sha256(data).digest())
        return h.hexdigest(), total

    before_hash, _ = dir_fingerprint(vendor_dir)
    res = run_cmd(["node", "scripts/build_vendor.js"])
    if res.returncode != 0:
        return False, f"build_vendor.js failed: {res.stderr.strip()}"
    after_hash, total_bytes = dir_fingerprint(vendor_dir)
    max_bytes = 15 * 1024 * 1024
    if before_hash != after_hash:
        return False, f"Vendor assets drifted (before={before_hash[:12]}, after={after_hash[:12]}). Rebuild and commit."
    if total_bytes > max_bytes:
        return False, f"Vendor assets exceed 15 MB budget ({total_bytes / (1024*1024):.2f} MB)."
    return True, f"Vendor reproducible ({total_bytes / (1024*1024):.2f} MB <= 15 MB, sha256={after_hash[:12]})."


def check_sw_app_shell(phase: int = 0) -> tuple[bool, str]:
    sw = (ROOT / "frontend" / "service-worker.js").read_text(encoding="utf-8")
    m = re.search(r"APP_SHELL\s*=\s*\[(.*?)\];", sw, re.S)
    if not m:
        return False, "Could not locate APP_SHELL in service-worker.js"
    entries = re.findall(r"""["']([^"']+)["']""", m.group(1))
    missing = []
    for entry in entries:
        if entry == "./":
            continue
        target = ROOT / "frontend" / entry.lstrip("./")
        if not target.exists():
            missing.append(entry)
    html_files = {f"./{p.name}" for p in (ROOT / "frontend").glob("*.html")}
    missing_html = sorted(html_files - set(entries))
    issues = []
    if missing:
        issues.append(f"APP_SHELL entries missing on disk: {missing}")
    if missing_html:
        issues.append(f"HTML files missing from APP_SHELL: {missing_html}")
    if phase >= 1:
        required_vendor = [
            "./assets/vendor/pdfjs/pdf.min.mjs",
            "./assets/vendor/pdfjs/pdf.worker.min.mjs",
            "./assets/vendor/jspdf/jspdf.umd.min.js",
            "./assets/vendor/fonts/fonts.css",
        ]
        missing_vendor = [v for v in required_vendor if v not in entries]
        if missing_vendor:
            issues.append(f"Core vendor files missing from APP_SHELL: {missing_vendor}")
    if issues:
        return False, "; ".join(issues)
    return True, f"APP_SHELL valid ({len(entries)} entries)."


# ---------- Layer 2: Django backend tests ----------

def check_django_tests(python_bin: str) -> tuple[bool, str]:
    with tempfile.TemporaryDirectory(prefix="quotebook-django-test-") as tmp:
        res = run_cmd(
            [python_bin, "backend/manage.py", "test", "books", "--verbosity=2"],
            env={"QUOTEBOOK_DATA_DIR": tmp},
        )
    output = (res.stdout + "\n" + res.stderr).strip()
    if res.returncode != 0:
        return False, output[-3000:]
    ran = re.search(r"Ran (\d+) tests? in ([0-9.]+)s", output)
    summary = ran.group(0) if ran else "Django tests passed."
    return True, summary


def check_eval_search_quality() -> tuple[bool, str]:
    for cmd in (["node", "--test", "eval/metrics.test.mjs"], ["node", "eval/run.mjs", "--check"]):
        res = run_cmd(cmd)
        if res.returncode != 0:
            return False, (res.stdout + "\n" + res.stderr).strip()[-2000:]
    return True, res.stdout.strip()


# ---------- Layer 3: Playwright E2E ----------

def check_playwright(python_bin: str, phase: int) -> tuple[bool, str]:
    with tempfile.NamedTemporaryFile(prefix="pw-report-", suffix=".json", delete=False) as tf:
        pw_json = Path(tf.name)
    try:
        res = run_cmd(
            ["npx", "playwright", "test", "--reporter=list,json"],
            env={
                "QUOTEBOOK_PYTHON": python_bin,
                "QUOTEBOOK_PHASE": str(phase),
                "PLAYWRIGHT_JSON_OUTPUT_NAME": str(pw_json),
            },
        )
        warnings = []
        stats_msg = ""
        if pw_json.exists() and pw_json.stat().st_size > 0:
            try:
                data = json.loads(pw_json.read_text(encoding="utf-8"))
                stats = data.get("stats", {})
                stats_msg = (
                    f"expected={stats.get('expected', 0)}, "
                    f"unexpected={stats.get('unexpected', 0)}, "
                    f"flaky={stats.get('flaky', 0)}, "
                    f"skipped={stats.get('skipped', 0)}"
                )
                def walk_suites(suites):
                    for s in suites:
                        for spec in s.get("specs", []):
                            for test in spec.get("tests", []):
                                for r in test.get("results", []):
                                    dur = r.get("duration", 0)
                                    if dur > 20000:
                                        warnings.append(f"SLOW ({dur/1000:.1f}s): {spec.get('title')} [{test.get('projectName')}]")
                        walk_suites(s.get("suites", []))
                walk_suites(data.get("suites", []))
            except Exception:
                pass
        if res.returncode != 0:
            tail = (res.stdout + "\n" + res.stderr).strip()[-3500:]
            return False, f"{stats_msg}\n{tail}".strip()
        detail = stats_msg or "Playwright passed."
        if warnings:
            detail += "\nWarnings:\n" + "\n".join(warnings)
        return True, detail
    finally:
        pw_json.unlink(missing_ok=True)


# ---------- Layer 4: Desktop checks ----------

def check_desktop_policy_tests() -> tuple[bool, str]:
    res = run_cmd(["node", "--test", "desktop/policy.test.js"])
    output = (res.stdout + "\n" + res.stderr).strip()
    if res.returncode != 0:
        return False, output[-2000:]
    return True, "desktop/policy.test.js passed."


def check_desktop_launcher_smoke(python_bin: str) -> tuple[bool, str]:
    res = run_cmd([python_bin, "scripts/test_desktop_launcher.py"])
    output = (res.stdout + "\n" + res.stderr).strip()
    if res.returncode != 0:
        return False, output[-2000:]
    return True, output


def main() -> int:
    parser = argparse.ArgumentParser(description="QuoteBook 2.0 Verification Harness")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fast", action="store_true", help="Run Layer 1 + Layer 2 only")
    mode.add_argument("--all", action="store_true", help="Run all Layers (L1-L4)")
    parser.add_argument("--phase", type=int, default=0, help="Enable checks up to phase N (default: 0)")
    args = parser.parse_args()

    run_all = args.all or not args.fast
    python_bin = resolve_python()

    dep_errors = check_dependencies(run_all, python_bin)
    if dep_errors:
        print("Dependency self-check failed:", file=sys.stderr)
        for err in dep_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    checks_plan = [
        # Layer 1
        ("L1", "tracked-files-no-pdfs", 0, check_tracked_files),
        ("L1", "js-syntax", 0, check_js_syntax),
        ("L1", "editor-bundle-reproducible", 0, check_editor_bundle_drift),
        ("L1", "python-syntax", 0, lambda: check_python_syntax(python_bin)),
        ("L1", "django-migrations-check", 0, lambda: check_migrations(python_bin)),
        ("L1", "dead-code-reachability", 0, check_dead_code_reachability),
        ("L1", "sw-app-shell-integrity", 0, lambda: check_sw_app_shell(args.phase)),
        ("L1", "offline-self-contained", 1, check_offline_self_contained),
        ("L1", "vendor-reproducible-and-budget", 1, check_vendor_reproducible_and_budget),
        # Layer 2
        ("L2", "django-backend-tests", 0, lambda: check_django_tests(python_bin)),
        ("L2", "eval-search-quality", 4, check_eval_search_quality),
    ]

    if run_all:
        checks_plan.extend([
            # Layer 3
            ("L3", "playwright-e2e-dual-network", 0, lambda: check_playwright(python_bin, args.phase)),
            # Layer 4
            ("L4", "desktop-policy-unit-tests", 0, check_desktop_policy_tests),
            ("L4", "desktop-launcher-smoke", 0, lambda: check_desktop_launcher_smoke(python_bin)),
        ])

    results: list[CheckResult] = []
    any_fail = False

    print(f"=== QuoteBook Harness (mode={'all' if run_all else 'fast'}, phase={args.phase}, python={python_bin}) ===")
    for layer, name, min_phase, fn in checks_plan:
        if min_phase > args.phase:
            results.append(CheckResult(layer, name, min_phase, "skip", 0, f"Enabled in phase {min_phase}"))
            print(f"  [SKIP] {layer}/{name} (phase {min_phase})")
            continue
        t0 = time.monotonic()
        ok, details = fn()
        dur_ms = int((time.monotonic() - t0) * 1000)
        status = "pass" if ok else "fail"
        if not ok:
            any_fail = True
        results.append(CheckResult(layer, name, min_phase, status, dur_ms, details))
        icon = "PASS" if ok else "FAIL"
        first_line = details.splitlines()[0] if details else ""
        print(f"  [{icon}] {layer}/{name} ({dur_ms}ms) - {first_line}")
        if not ok and details:
            for line in details.splitlines():
                print(f"         {line}")

    report = {
        "phase": args.phase,
        "mode": "all" if run_all else "fast",
        "passed": not any_fail,
        "checks": [asdict(r) for r in results],
    }
    REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"=== Result: {'PASSED' if not any_fail else 'FAILED'} (report: {REPORT_PATH.name}) ===")
    return 0 if not any_fail else 1


if __name__ == "__main__":
    raise SystemExit(main())
