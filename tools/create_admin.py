#!/usr/bin/env python3
"""Create or reset a MagniVision SUPERADMIN account inside the running API container.

Uses only the Python standard library so it works on both Windows and Linux without
installing extra packages.

Interactive (recommended for first-time setup):
    python3 tools/create_admin.py

Reset password for an existing account (also clears active sessions & lockout):
    python3 tools/create_admin.py --reset

Non-interactive (automation / CI):
    MV_ADMIN_PASSWORD=<secret> python3 tools/create_admin.py --username admin --name "Admin"
    MV_ADMIN_PASSWORD=<secret> python3 tools/create_admin.py --reset --username admin
"""

from __future__ import annotations

import argparse
import getpass
import os
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DEFAULT_COMPOSE = REPO / "deploy" / "docker-compose.yml"
MIN_PASSWORD_LENGTH = 10


def prompt_value(label: str, default: str, input_fn: Callable[[str], str]) -> str:
    raw = input_fn(f"{label} [{default}]: ").strip()
    return raw or default


def prompt_password(
    getpass_fn: Callable[[str], str],
    err_stream=None,
) -> str | None:
    stream = sys.stderr if err_stream is None else err_stream
    for _ in range(3):
        pw = getpass_fn(f"Password (min {MIN_PASSWORD_LENGTH} chars): ")
        if len(pw) < MIN_PASSWORD_LENGTH:
            print(
                f"Password must be at least {MIN_PASSWORD_LENGTH} characters.",
                file=stream,
            )
            continue
        confirm = getpass_fn("Confirm password: ")
        if pw != confirm:
            print("Passwords do not match. Try again.", file=stream)
            continue
        return pw
    print("Aborted after 3 invalid attempts.", file=stream)
    return None


def build_compose_cmd(
    compose_file: Path,
    username: str,
    name: str | None = None,
    *,
    reset: bool = False,
    project: str | None = None,
) -> list[str]:
    cmd = ["docker", "compose", "-f", str(compose_file)]
    if project:
        cmd.extend(["-p", project])
    # `-e MV_ADMIN_PASSWORD` without `=value` forwards it from the child process env
    # so the password never appears in process arguments or shell history.
    cmd.extend(["exec", "-T", "-e", "MV_ADMIN_PASSWORD", "api", "node", "dist/cli.js"])
    if reset:
        cmd.extend(["reset-password", "--username", username])
    else:
        cmd.extend(["create-superadmin", "--username", username, "--name", name or ""])
    return cmd


def main(
    argv: list[str] | None = None,
    *,
    env: dict[str, str] | None = None,
    input_fn: Callable[[str], str] = input,
    getpass_fn: Callable[[str], str] = getpass.getpass,
    runner=subprocess.run,
) -> int:
    ap = argparse.ArgumentParser(
        description="Create a MagniVision SUPERADMIN account or reset an existing user's password.",
    )
    ap.add_argument(
        "--reset",
        action="store_true",
        help="Reset password of an existing user (also clears sessions and login lockout)",
    )
    ap.add_argument("-u", "--username", help="Login username (default: prompt, 'admin')")
    ap.add_argument(
        "-n",
        "--name",
        help="Display name (default: prompt, 'Admin'; unused with --reset)",
    )
    ap.add_argument(
        "-f",
        "--compose-file",
        type=Path,
        default=DEFAULT_COMPOSE,
        help="Path to docker-compose.yml (default: deploy/docker-compose.yml)",
    )
    ap.add_argument("-p", "--project", help="Optional Docker Compose project name override")
    args = ap.parse_args(argv)

    proc_env = dict(os.environ if env is None else env)

    if not args.compose_file.is_file():
        print(f"Compose file not found: {args.compose_file}", file=sys.stderr)
        return 2

    try:
        username = (
            args.username.strip()
            if args.username is not None
            else prompt_value("Username", "admin", input_fn)
        )
        name: str | None = None
        if not args.reset:
            name = (
                args.name.strip()
                if args.name is not None
                else prompt_value("Display name", "Admin", input_fn)
            )
    except (EOFError, KeyboardInterrupt):
        print("\nCancelled.", file=sys.stderr)
        return 130

    if not username or (not args.reset and not name):
        print(
            "Username is required." if args.reset else "Username and display name are required.",
            file=sys.stderr,
        )
        return 2

    password = proc_env.get("MV_ADMIN_PASSWORD", "")
    if password:
        if len(password) < MIN_PASSWORD_LENGTH:
            print(
                f"MV_ADMIN_PASSWORD must be at least {MIN_PASSWORD_LENGTH} characters.",
                file=sys.stderr,
            )
            return 2
    else:
        try:
            prompted = prompt_password(getpass_fn)
        except (EOFError, KeyboardInterrupt):
            print("\nCancelled.", file=sys.stderr)
            return 130
        if prompted is None:
            return 2
        password = prompted

    cmd = build_compose_cmd(
        args.compose_file,
        username,
        name,
        reset=args.reset,
        project=args.project,
    )
    child_env = {**proc_env, "MV_ADMIN_PASSWORD": password}

    try:
        result = runner(
            cmd,
            env=child_env,
            cwd=str(args.compose_file.parent),
            capture_output=True,
            text=True,
        )
    except FileNotFoundError:
        print("`docker` was not found in PATH.", file=sys.stderr)
        return 1

    if result.returncode != 0:
        err = (result.stderr or result.stdout or "").strip()
        if err:
            print(err, file=sys.stderr)
        print(
            "Make sure the MagniVision stack is running (`cd deploy && docker compose up -d`).",
            file=sys.stderr,
        )
        return result.returncode

    user_id = (result.stdout or "").strip()
    if args.reset:
        print(f"Password reset: username={username.lower()} id={user_id}")
    else:
        print(f"Superadmin created: username={username.lower()} name={name} id={user_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
