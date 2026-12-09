import hashlib
import json
import re
from pathlib import Path

import pytest

import fetch_models as fm

DATA = b"weights-v1"
UNREACHABLE = "http://127.0.0.1:9/unreachable"


def entry(src: Path, **over):
    fields = dict(file=src.name, sha256=hashlib.sha256(DATA).hexdigest(), size=len(DATA), url=src.as_uri())
    return fm.ModelEntry(**{**fields, **over})


@pytest.fixture
def src(tmp_path):
    (tmp_path / "src").mkdir()
    p = tmp_path / "src" / "m.onnx"
    p.write_bytes(DATA)
    return p


def test_fetch_downloads_and_verifies(src, tmp_path):
    dest = tmp_path / "dest"
    assert fm.fetch(entry(src), dest) == "fetched"
    assert (dest / "m.onnx").read_bytes() == DATA and list(dest.glob(".*.part")) == []


def test_present_file_is_not_fetched_again(src, tmp_path):
    fm.fetch(entry(src), tmp_path / "dest")
    assert fm.fetch(entry(src, url=UNREACHABLE), tmp_path / "dest") == "present"


def test_corrupt_existing_file_is_replaced(src, tmp_path):
    dest = tmp_path / "dest"
    dest.mkdir()
    (dest / "m.onnx").write_bytes(b"broken")
    assert fm.fetch(entry(src), dest) == "fetched" and (dest / "m.onnx").read_bytes() == DATA


def test_checksum_mismatch_leaves_nothing_behind(src, tmp_path):
    dest = tmp_path / "dest"
    with pytest.raises(fm.FetchError, match="checksum"):
        fm.fetch(entry(src, sha256="0" * 64), dest)
    assert not (dest / "m.onnx").exists() and list(dest.glob(".*.part")) == []


def test_from_dir_copies_without_network(src, tmp_path):
    assert fm.fetch(entry(src, url=UNREACHABLE), tmp_path / "dest", source_dir=src.parent) == "fetched"


def test_from_dir_missing_file_fails(src, tmp_path):
    with pytest.raises(fm.FetchError, match="not found"):
        fm.fetch(entry(src, file="other.onnx"), tmp_path / "dest", source_dir=src.parent)


def test_main_exit_codes(src, tmp_path, capsys):
    good, bad = entry(src), entry(src, file="bad.onnx", sha256="0" * 64)  # bad downloads m.onnx, wrong hash
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"release": "t", "models": [good.__dict__, bad.__dict__]}))
    assert fm.main(["--manifest", str(manifest), "--dest", str(tmp_path / "d")]) == 1
    out = capsys.readouterr().out
    assert "ok" in out and "FAILED  bad.onnx" in out
    assert fm.main(["--manifest", str(manifest), "--only", "nope.onnx"]) == 2


def test_repo_manifest_is_well_formed():
    manifest = Path(fm.__file__).resolve().parents[1] / "services/engine/models/manifest.json"
    entries = fm.load_manifest(manifest)
    assert entries and len({e.file for e in entries}) == len(entries)
    for e in entries:
        assert re.fullmatch(r"[0-9a-f]{64}", e.sha256) and e.size > 0
        assert e.url == f"https://github.com/MAGNET-BUSDEV/magnivision/releases/download/models-v1/{e.file}"


def test_resolve_token_prefers_explicit_then_file_then_env(tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "env-gh-token")
    monkeypatch.delenv("MV_MODELS_TOKEN", raising=False)
    token_file = tmp_path / "tok"
    token_file.write_text("file-token\n", encoding="utf-8")

    assert fm.resolve_token(token="explicit", token_file=token_file) == "explicit"
    assert fm.resolve_token(token_file=token_file) == "file-token"
    assert fm.resolve_token(token_file=tmp_path / "missing") == "env-gh-token"


def test_github_private_release_download_uses_asset_api_and_cache(tmp_path, monkeypatch):
    calls = []

    class FakeResp:
        def __init__(self, body: bytes):
            self._body = body
            self._pos = 0

        def read(self, n=-1):
            if n < 0:
                chunk = self._body[self._pos:]
                self._pos = len(self._body)
                return chunk
            chunk = self._body[self._pos:self._pos + n]
            self._pos += len(chunk)
            return chunk

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    def fake_open(req, timeout=60):
        calls.append((req.full_url, dict(req.header_items())))
        if req.full_url.endswith("/releases/tags/models-v1"):
            payload = json.dumps({
                "assets": [
                    {"name": "m1.onnx", "url": "https://api.github.com/repos/MAGNET-BUSDEV/magnivision/releases/assets/101"},
                    {"name": "m2.onnx", "url": "https://api.github.com/repos/MAGNET-BUSDEV/magnivision/releases/assets/102"},
                ]
            }).encode("utf-8")
            return FakeResp(payload)
        return FakeResp(DATA)

    monkeypatch.setattr(fm._URL_OPENER, "open", fake_open)
    cache = {}
    for name in ("m1.onnx", "m2.onnx"):
        e = fm.ModelEntry(
            file=name,
            sha256=hashlib.sha256(DATA).hexdigest(),
            size=len(DATA),
            url=f"https://github.com/MAGNET-BUSDEV/magnivision/releases/download/models-v1/{name}",
        )
        assert fm.fetch(e, tmp_path / "dest", token="ghs_test", release_cache=cache) == "fetched"

    # Release metadata fetched once and cached; each asset fetched with octet-stream Accept header
    assert len(calls) == 3
    assert calls[0][0] == "https://api.github.com/repos/MAGNET-BUSDEV/magnivision/releases/tags/models-v1"
    assert calls[1][0].endswith("/releases/assets/101")
    assert calls[1][1]["Accept"] == "application/octet-stream"
    assert calls[1][1]["Authorization"] == "Bearer ghs_test"
    assert calls[2][0].endswith("/releases/assets/102")
