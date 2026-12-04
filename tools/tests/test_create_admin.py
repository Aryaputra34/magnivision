"""Tests for tools/create_admin.py."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

TOOLS = Path(__file__).resolve().parent.parent
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

import create_admin


def _ok_result(stdout: str = "usr_123\n") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(args=[], returncode=0, stdout=stdout, stderr="")


def test_interactive_defaults_and_password_forwarded_via_env_only(tmp_path: Path, capsys):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    seen: dict = {}

    def fake_run(cmd, *, env, cwd, capture_output, text):
        seen["cmd"] = cmd
        seen["env"] = env
        seen["cwd"] = cwd
        return _ok_result("usr_abc\n")

    inputs = iter(["", ""])  # accept defaults: admin / Admin
    passwords = iter(["super-secret-123", "super-secret-123"])

    code = create_admin.main(
        ["--compose-file", str(compose)],
        env={},
        input_fn=lambda _: next(inputs),
        getpass_fn=lambda _: next(passwords),
        runner=fake_run,
    )

    assert code == 0
    assert seen["env"]["MV_ADMIN_PASSWORD"] == "super-secret-123"
    # The password must never appear in argv
    assert all("super-secret-123" not in part for part in seen["cmd"])
    assert seen["cmd"] == [
        "docker",
        "compose",
        "-f",
        str(compose),
        "exec",
        "-T",
        "-e",
        "MV_ADMIN_PASSWORD",
        "api",
        "node",
        "dist/cli.js",
        "create-superadmin",
        "--username",
        "admin",
        "--name",
        "Admin",
    ]
    assert seen["cwd"] == str(tmp_path)
    out = capsys.readouterr().out
    assert "username=admin" in out
    assert "id=usr_abc" in out


def test_non_interactive_with_env_password_and_project(tmp_path: Path):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    seen: dict = {}

    def fake_run(cmd, *, env, cwd, capture_output, text):
        seen["cmd"] = cmd
        seen["env"] = env
        return _ok_result()

    code = create_admin.main(
        [
            "--compose-file",
            str(compose),
            "--project",
            "magnivision-dev",
            "--username",
            "owner",
            "--name",
            "Site Owner",
        ],
        env={"MV_ADMIN_PASSWORD": "long-enough-password"},
        input_fn=lambda _: (_ for _ in ()).throw(AssertionError("should not prompt input")),
        getpass_fn=lambda _: (_ for _ in ()).throw(AssertionError("should not prompt password")),
        runner=fake_run,
    )

    assert code == 0
    assert "-p" in seen["cmd"]
    assert "magnivision-dev" in seen["cmd"]
    assert seen["env"]["MV_ADMIN_PASSWORD"] == "long-enough-password"


def test_rejects_short_env_password(tmp_path: Path, capsys):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    code = create_admin.main(
        ["--compose-file", str(compose), "-u", "admin", "-n", "Admin"],
        env={"MV_ADMIN_PASSWORD": "short"},
        runner=lambda *a, **kw: (_ for _ in ()).throw(AssertionError("should not run docker")),
    )

    assert code == 2
    assert "at least 10 characters" in capsys.readouterr().err


def test_retries_on_short_or_mismatched_prompt_password(tmp_path: Path, capsys):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    passwords = iter([
        "short",
        "valid-password-1",
        "different-password",
        "valid-password-2",
        "valid-password-2",
    ])

    code = create_admin.main(
        ["--compose-file", str(compose), "-u", "admin", "-n", "Admin"],
        env={},
        getpass_fn=lambda _: next(passwords),
        runner=lambda *a, **kw: _ok_result(),
    )

    assert code == 0
    err = capsys.readouterr().err
    assert "at least 10 characters" in err
    assert "do not match" in err


def test_propagates_docker_failure(tmp_path: Path, capsys):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    def fail_run(*a, **kw):
        return subprocess.CompletedProcess(
            args=[],
            returncode=1,
            stdout="",
            stderr='user "admin" already exists\n',
        )

    code = create_admin.main(
        ["--compose-file", str(compose), "-u", "admin", "-n", "Admin"],
        env={"MV_ADMIN_PASSWORD": "long-enough-password"},
        runner=fail_run,
    )

    assert code == 1
    assert 'user "admin" already exists' in capsys.readouterr().err


def test_reset_mode_skips_display_name_and_calls_reset_password(tmp_path: Path, capsys):
    compose = tmp_path / "docker-compose.yml"
    compose.write_text("name: magnivision\n", encoding="utf-8")

    seen: dict = {}

    def fake_run(cmd, *, env, cwd, capture_output, text):
        seen["cmd"] = cmd
        seen["env"] = env
        return _ok_result("usr_reset_1\n")

    prompts: list[str] = []

    def fake_input(prompt: str) -> str:
        prompts.append(prompt)
        return ""  # accept default 'admin'

    passwords = iter(["new-strong-password", "new-strong-password"])

    code = create_admin.main(
        ["--reset", "--compose-file", str(compose)],
        env={},
        input_fn=fake_input,
        getpass_fn=lambda _: next(passwords),
        runner=fake_run,
    )

    assert code == 0
    assert len(prompts) == 1  # only Username, no Display name
    assert seen["env"]["MV_ADMIN_PASSWORD"] == "new-strong-password"
    assert all("new-strong-password" not in part for part in seen["cmd"])
    assert seen["cmd"][-4:] == ["dist/cli.js", "reset-password", "--username", "admin"]
    out = capsys.readouterr().out
    assert "Password reset: username=admin id=usr_reset_1" in out
