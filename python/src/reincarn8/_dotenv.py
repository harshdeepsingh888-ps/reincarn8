"""Reading a .env file: the CLI loads three keys from it, and the SDK only looks for REINCARN8_API_KEY there to say why
it found no key (it never loads the file)."""

from __future__ import annotations

import os
import re

_EXPORT = re.compile(r"^export\s+")


def parse_dotenv(text: str) -> dict[str, str]:
    """A .env file's KEY=value lines, as the TypeScript CLI's parseDotEnv reads them too (fixtures/cli-dotenv-cases.json
    holds the cases both run), close to Node's util.parseEnv for single-line entries: blank lines and
    # comments skipped, an `export ` prefix dropped, spaces around the key and value trimmed, a value in matching
    single, double or backtick quotes taken as is (\\n in double quotes is a newline), and an unquoted value
    ending at a #. A later line wins. A quoted value is read on its own line only: one that spans lines keeps its
    opening quote, and its other lines are skipped."""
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


def dotenv_has_api_key(cwd: str | None = None) -> bool:
    """Whether the .env in cwd (default: the current folder) has a REINCARN8_API_KEY line with a non-empty value, read
    as parse_dotenv reads it. Only that answer leaves this function: the value is not returned, logged or kept. A
    missing, unreadable or odd file is False, and nothing is raised."""
    try:
        with open(os.path.join(cwd or os.getcwd(), ".env"), encoding="utf-8", errors="replace") as handle:
            return parse_dotenv(handle.read()).get("REINCARN8_API_KEY", "") != ""
    except Exception:  # a hint must never break the SDK's fallback to disabled
        return False
