"""Where main.py and replay.py find the server and the API key."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import urlsplit

# Not localhost: the server listens on IPv4 only by default, and Windows tries localhost as ::1 first, which
# adds about 2 seconds to every request.
DEFAULT_BASE_URL = "http://127.0.0.1:4000"
ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"


#: The keys the scripts take from the .env; the rest is the server's.
ENV_KEYS = ("REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT")

_EXPORT = re.compile(r"^export\s+")


def parse_env(text: str) -> dict[str, str]:
    """A .env file's KEY=value lines, read as both command lines (`python -m reincarn8` and `npx reincarn8`) read
    them: blank lines and # comments skipped, an `export ` prefix dropped, spaces around the key and
    value trimmed, a value in matching single, double or backtick quotes taken as is (\\n in double quotes is a
    newline), and an unquoted value ending at a #. A later line wins. A quoted value is read on its own line only: one
    that spans lines keeps its opening quote, and its other lines are skipped."""
    found: dict[str, str] = {}
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = _EXPORT.sub("", line.strip())
        key, equals, value = line.partition("=")
        key = key.strip()
        if not equals or not key or key.startswith("#"):
            continue
        value = value.strip()
        quote = value[:1]
        end = value.find(quote, 1) if quote in ("'", '"', "`") else -1
        if end > 0:
            value = value[1:end]
            if quote == '"':
                value = value.replace("\\n", "\n")
        else:
            value = value.partition("#")[0].strip()
        found[key] = value
    return found


def with_root_env(env: Mapping[str, str], path: Path = ROOT_ENV) -> dict[str, str]:
    """env, plus REINCARN8_API_KEY, REINCARN8_BASE_URL and PORT from the .env at path where env does not set them.
    A missing or unreadable file adds nothing."""
    merged = dict(env)
    try:
        parsed = parse_env(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return merged
    for key in ENV_KEYS:
        if key not in merged and key in parsed:
            merged[key] = parsed[key]
    return merged


def load_root_env(path: Path = ROOT_ENV) -> None:
    """Reads REINCARN8_API_KEY, REINCARN8_BASE_URL and PORT from the repository's root .env, where the main README
    has you put REINCARN8_API_KEY. Variables already set in the shell win."""
    os.environ.update(with_root_env(os.environ, path))


def default_base_url() -> str:
    """Where the server listens when started from this repository: the PORT its .env sets, else 4000."""
    port = os.environ.get("PORT", "").strip()
    if port.isascii() and port.isdigit() and 0 < int(port) < 65536:
        return f"http://127.0.0.1:{int(port)}"
    return DEFAULT_BASE_URL


def base_url() -> str:
    return (os.environ.get("REINCARN8_BASE_URL", "").strip() or default_base_url()).rstrip("/")


def viewer_url() -> str:
    """The web UI's address: the server's, but always localhost rather than 127.0.0.1. A browser keeps
    the viewer's API key for each of those separately, and the READMEs open it at localhost."""
    url = urlsplit(base_url())
    if url.hostname != "127.0.0.1":
        return base_url()
    port = "" if url.port is None else f":{url.port}"
    return url._replace(netloc=f"localhost{port}").geturl()


def api_key() -> str:
    return os.environ.get("REINCARN8_API_KEY", "").strip()
