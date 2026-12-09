"""
Fetches the engine's model weights listed in services/engine/models/manifest.json and checks each
file's sha256. Standard library only, so it runs with a bare server's python3.

    python tools/fetch_models.py                          # download missing models from the release
    python tools/fetch_models.py --dest /data/models      # into the deployment's model folder
    python tools/fetch_models.py --from /media/usb/models # offline: copy from a folder instead
    python tools/fetch_models.py --only yolo26s.onnx      # just one (repeatable)
    GITHUB_TOKEN=... python tools/fetch_models.py         # authenticated download (private GH release)
"""

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

DEFAULT_MANIFEST = Path(__file__).resolve().parent.parent / "services" / "engine" / "models" / "manifest.json"
CHUNK = 1 << 20
_GH_RELEASE_RE = re.compile(
    r"^https://github\.com/(?P<owner>[^/]+)/(?P<repo>[^/]+)/releases/download/(?P<tag>[^/]+)/(?P<asset>.+)$"
)
_USER_AGENT = "magnivision-fetch-models"


@dataclass(frozen=True)
class ModelEntry:
    file: str
    sha256: str
    size: int
    url: str


class FetchError(Exception):
    pass


class _StripAuthRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Drop Authorization header when redirecting to a different host (e.g. GitHub -> S3/Azure)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None:
            old_host = urllib.parse.urlsplit(req.full_url).netloc.lower()
            new_host = urllib.parse.urlsplit(newurl).netloc.lower()
            if old_host != new_host:
                redirected.remove_header("Authorization")
                redirected.remove_header("Accept")
        return redirected


_URL_OPENER = urllib.request.build_opener(_StripAuthRedirectHandler())


def load_manifest(path: Path) -> list[ModelEntry]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return [ModelEntry(**m) for m in data["models"]]


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            h.update(chunk)
    return h.hexdigest()


def resolve_token(token: Optional[str] = None, token_file: Optional[Path] = None) -> Optional[str]:
    if token and token.strip():
        return token.strip()
    if token_file is not None and Path(token_file).is_file():
        raw = Path(token_file).read_text(encoding="utf-8").strip()
        if raw:
            return raw
    for env_key in ("MV_MODELS_TOKEN", "GITHUB_TOKEN"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
    return None


def _resolve_github_asset_url(
    url: str,
    token: str,
    release_cache: Optional[dict[tuple[str, str, str], dict[str, str]]] = None,
) -> Optional[str]:
    match = _GH_RELEASE_RE.match(url)
    if not match:
        return None
    owner, repo, tag, asset_name = (
        match.group("owner"),
        match.group("repo"),
        match.group("tag"),
        urllib.parse.unquote(match.group("asset")),
    )
    cache_key = (owner, repo, tag)
    assets_map = release_cache.get(cache_key) if release_cache is not None else None
    if assets_map is None:
        api_url = f"https://api.github.com/repos/{owner}/{repo}/releases/tags/{urllib.parse.quote(tag, safe='')}"
        req = urllib.request.Request(
            api_url,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "User-Agent": _USER_AGENT,
            },
        )
        with _URL_OPENER.open(req, timeout=60) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        assets_map = {a["name"]: a["url"] for a in payload.get("assets", []) if "name" in a and "url" in a}
        if release_cache is not None:
            release_cache[cache_key] = assets_map
    asset_url = assets_map.get(asset_name)
    if not asset_url:
        raise FetchError(f"release asset {asset_name!r} not found in {owner}/{repo}@{tag}")
    return asset_url


def _open_url(
    url: str,
    token: Optional[str] = None,
    release_cache: Optional[dict[tuple[str, str, str], dict[str, str]]] = None,
):
    if not token or url.startswith("file:"):
        return urllib.request.urlopen(url, timeout=60)
    asset_url = _resolve_github_asset_url(url, token, release_cache)
    if asset_url is not None:
        req = urllib.request.Request(
            asset_url,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/octet-stream",
                "User-Agent": _USER_AGENT,
            },
        )
        return _URL_OPENER.open(req, timeout=60)
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": _USER_AGENT,
        },
    )
    return _URL_OPENER.open(req, timeout=60)


def fetch(
    entry: ModelEntry,
    dest: Path,
    source_dir: Optional[Path] = None,
    token: Optional[str] = None,
    release_cache: Optional[dict[tuple[str, str, str], dict[str, str]]] = None,
) -> str:
    """Makes dest/<file> match the manifest. Returns "present" or "fetched"; raises FetchError."""
    dest = Path(dest)
    target = dest / entry.file
    if target.exists() and sha256_of(target) == entry.sha256:
        return "present"

    if source_dir is not None:
        src_file = Path(source_dir) / entry.file
        if not src_file.is_file():
            raise FetchError(f"{entry.file} not found in {source_dir}")
        opener = lambda: open(src_file, "rb")  # noqa: E731
    else:
        opener = lambda: _open_url(entry.url, token=token, release_cache=release_cache)  # noqa: E731

    dest.mkdir(parents=True, exist_ok=True)
    part = dest / f".{entry.file}.part"
    try:
        h = hashlib.sha256()
        with opener() as src, open(part, "wb") as out:
            while chunk := src.read(CHUNK):
                h.update(chunk)
                out.write(chunk)
        if h.hexdigest() != entry.sha256:
            raise FetchError(f"checksum mismatch for {entry.file}: got {h.hexdigest()}, expected {entry.sha256}")
        os.replace(part, target)
    except FetchError:
        raise
    except Exception as e:
        raise FetchError(f"{entry.file}: {e}") from e
    finally:
        part.unlink(missing_ok=True)
    return "fetched"


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Fetch and verify the engine's model weights")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST, help="manifest.json path")
    parser.add_argument("--dest", type=Path, default=None, help="target folder (default: the manifest's folder)")
    parser.add_argument("--from", dest="source_dir", type=Path, default=None,
                        help="copy from this folder instead of downloading (offline sites)")
    parser.add_argument("--only", action="append", default=[], metavar="FILE", help="fetch only this model")
    parser.add_argument("--token-file", type=Path, default=None,
                        help="optional file containing a Bearer/GitHub token (e.g. BuildKit secret)")
    args = parser.parse_args(argv)

    entries = load_manifest(args.manifest)
    dest = args.dest or args.manifest.parent
    unknown = sorted(set(args.only) - {e.file for e in entries})
    if unknown:
        print(f"not in {args.manifest}: {', '.join(unknown)}", file=sys.stderr)
        return 2
    if args.only:
        entries = [e for e in entries if e.file in args.only]

    token = resolve_token(token_file=args.token_file)
    release_cache: dict[tuple[str, str, str], dict[str, str]] = {}
    failed = 0
    for e in entries:
        try:
            print(f"ok      {e.file} ({fetch(e, dest, args.source_dir, token=token, release_cache=release_cache)})", flush=True)
        except FetchError as err:
            failed += 1
            print(f"FAILED  {e.file}: {err}", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
