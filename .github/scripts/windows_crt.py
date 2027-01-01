"""Build the Windows Tauri release and check the exact files staged for distribution."""

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess


VC_RUNTIME = re.compile(r"(?:MSVCP140.*|VCRUNTIME140.*|CONCRT140)\.dll", re.IGNORECASE)


def build(target: str):
    if not target.endswith("-pc-windows-msvc"):
        raise ValueError(f"Expected a Windows MSVC target, got {target}")

    env = os.environ.copy()
    target_flags = f"CARGO_TARGET_{target.upper().replace('-', '_')}_RUSTFLAGS"
    key = next((key for key in ("CARGO_ENCODED_RUSTFLAGS", "RUSTFLAGS", target_flags, "CARGO_BUILD_RUSTFLAGS")
                if key in env), target_flags)
    separator = "\x1f" if key == "CARGO_ENCODED_RUSTFLAGS" else " "
    flags = env.get(key, "")
    env[key] = (flags + separator if flags else "") + "-C" + separator + "target-feature=+crt-static"
    # tauri-build's default MSVC shim forces ucrt.lib. Let rustc select the full static CRT.
    env["STATIC_VCRUNTIME"] = "false"

    # The frontend build updates pnpm dependencies and can rewrite tauri.cmd while it is running.
    subprocess.run([
        "node", "./node_modules/@tauri-apps/cli/tauri.js", "build", "--no-bundle", "--no-sign",
        "--target", target, "--", "--locked",
    ], env=env, check=True)


def verify(root: Path):
    app = root / "buckyosapp.exe"
    if not app.is_file():
        raise ValueError(f"Missing staged executable: {app}")
    dumpbin = shutil.which("dumpbin")
    if not dumpbin:
        raise ValueError("dumpbin is missing from the MSVC environment")

    failures = []
    for binary in sorted(root.rglob("*")):
        if binary.suffix.lower() not in {".exe", ".dll"} or not binary.is_file():
            continue
        listing = subprocess.check_output([dumpbin, "/dependents", str(binary)], text=True, errors="replace")
        imports = [line.strip() for line in listing.splitlines()
                   if re.fullmatch(r"[^\s\\/:]+\.dll", line.strip(), re.IGNORECASE)]
        name = binary.relative_to(root)
        if not listing.strip() or (binary.suffix.lower() == ".exe" and not imports):
            raise ValueError(f"dumpbin reported no imports for {name}")
        print(f"{name} ({binary.stat().st_size} bytes) imports: {', '.join(imports) or 'none'}")
        forbidden = [dll for dll in imports if VC_RUNTIME.fullmatch(dll)]
        if forbidden:
            failures.append(f"{name}: {', '.join(forbidden)}")
    print("Third-party EXE/DLL files: none")
    if failures:
        raise ValueError("Dynamic VC++ runtime imports:\n" + "\n".join(failures))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--build", metavar="TARGET")
    mode.add_argument("--verify", type=Path, metavar="STAGED_ROOT")
    args = parser.parse_args()
    try:
        if args.build is not None:
            build(args.build)
        else:
            verify(args.verify)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
