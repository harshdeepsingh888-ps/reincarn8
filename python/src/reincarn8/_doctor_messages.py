"""The lines `python -m reincarn8 doctor` prints, word for word. fixtures/contract/doctor.json holds a case for each
builder, so a TypeScript `reincarn8 doctor` can print the same text (packages/cli would run the same cases).

Every builder returns ASCII text (a Windows console may not print anything else); the caller keeps it ASCII when it
puts a URL, a reason or a server's message in. None of them takes an API key: no line can carry one.
"""

from __future__ import annotations

import json

from ._exporter import STARTING_STATUSES
from ._replay_messages import dotenv_key_hint

OK = "ok"
WARN = "warn"
FAIL = "FAIL"

# The checks, in the order doctor runs them.
SERVER_URL = "server URL"
REACHABLE = "reachable"
API_KEY = "API key"
KEY_ACCEPTED = "key accepted"
TRANSPORT = "transport"
RECORD_MODE = "record mode"
VERSIONS = "versions"

#: The authenticated request that checks the key: the cheapest GET the server has (no database query beyond the key).
KEY_CHECK_PATH = "/v1/pricing"

#: How long doctor waits for each answer, in seconds.
TIMEOUT_SECONDS = 3


def quoted(value: str) -> str:
    """A value as the user typed it, in JSON's double quotes, so every language quotes it the same way."""
    return json.dumps(value, ensure_ascii=False)


def doctor_usage_error(arg: str) -> str:
    return f"doctor takes no arguments but --allow-insecure, not {quoted(arg)}"


def doctor_line(status: str, check: str, detail: str) -> str:
    """One check's line: the status padded to 4, two spaces, the check, a colon, the detail."""
    return f"{status:<4}  {check}: {detail}"


def doctor_more(text: str) -> str:
    """A line under a check's line, indented to its check."""
    return f"      {text}"


def url_source(source: str) -> str:
    """Where the server URL came from: "env-url", "dotenv-url", "env-port", "dotenv-port" or "default"."""
    return {
        "env-url": "REINCARN8_BASE_URL in the environment",
        "dotenv-url": "REINCARN8_BASE_URL in ./.env",
        "env-port": "PORT in the environment",
        "dotenv-port": "PORT in ./.env",
        "default": "the default",
    }[source]


def server_url_detail(url: str, source: str) -> str:
    return f"{url} (from {url_source(source)})"


def server_url_credentials_detail(url: str, source: str) -> str:
    """The URL (shown without its user:password@), its source, and why it fails."""
    return (
        f"{server_url_detail(url, source)}. REINCARN8_BASE_URL has a user:password@ in it, which the CLI and the SDKs "
        "can't use: remove it"
    )


def no_answer_reason(kind: str, detail: str = "") -> str:
    """Why a request got no answer, the same in every language: kind is "refused", "timeout", "not_found" (detail:
    the host) or "other" (detail: the error's own text)."""
    if kind == "refused":
        return "connection refused"
    if kind == "timeout":
        return f"no answer within {TIMEOUT_SECONDS} s"
    if kind == "not_found":
        return f"host not found: {detail}"
    return detail


def reachable_detail(url: str, version: str | None) -> str:
    return f"{url}/health answered{'' if version is None else f', server version {version}'}"


def unreachable_detail(url: str, reason: str) -> str:
    return f"{url}/health: {reason}"


def health_status_detail(url: str, status: int) -> str:
    # A host in front of the server answers these while it starts it.
    if status in STARTING_STATUSES:
        return f"{url}/health answered {status}: the server may still be starting. Try again in a minute"
    return f"{url}/health answered {status}: is it a Reincarn8 server?"


def start_commands() -> list[str]:
    """What to run when the server doesn't answer: the README quickstart's commands, in the clone's root."""
    return [
        "Start it from the root of a clone of the repository, as the README's quickstart does:",
        "  docker compose up -d --wait",
        "  npm start",
        "(the quickstart's steps 1 to 4: the first time, create .env and run npm install, npm run build and",
        "npm run db:migrate before npm start)",
    ]


def key_in_environment_detail() -> str:
    return "REINCARN8_API_KEY is set in the environment"


def key_only_in_dotenv_detail() -> str:
    return f"REINCARN8_API_KEY is set only in ./.env, which this command reads. {dotenv_key_hint()}"


def key_missing_detail() -> str:
    return (
        "REINCARN8_API_KEY is not set. Create a key with npm run keys:create (a new server prints its first key once, "
        "the first time it starts) and set it in the environment"
    )


def key_empty_detail(hides_dotenv: bool) -> str:
    hides = ", which hides the one in ./.env" if hides_dotenv else ""
    return f"REINCARN8_API_KEY is set but empty in the environment{hides}"


def key_accepted_detail() -> str:
    return f"the server accepted the key (GET {KEY_CHECK_PATH} answered 200)"


def key_refused_detail(status: int, message: str | None) -> str:
    return f"the server refused the key ({status}){'' if not message else f': {message}'}"


def key_check_status_detail(status: int, message: str | None) -> str:
    return f"GET {KEY_CHECK_PATH} answered {status}{'' if not message else f': {message}'}"


def key_check_unreachable_detail(reason: str) -> str:
    return f"GET {KEY_CHECK_PATH}: {reason}"


def skipped_bad_url_detail() -> str:
    """For reachable and key accepted when the server URL has a user:password@: nothing is sent to such a URL."""
    return "skipped: the server URL can't be used (see server URL)"


def key_skipped_unreachable_detail() -> str:
    return "skipped: the server didn't answer"


def key_skipped_missing_detail() -> str:
    return "skipped: there is no key to check"


def key_withheld_detail() -> str:
    return (
        "not checked: the key was not sent, because it would travel unencrypted (see transport). Pass "
        "--allow-insecure to send it anyway"
    )


def transport_https_detail() -> str:
    return "https"


def transport_loopback_detail() -> str:
    return "http to this machine (loopback)"


def transport_insecure_detail(host: str) -> str:
    return f"plain http to {host}, which isn't this machine: an API key sent there travels unencrypted"


def record_unset_detail() -> str:
    return "REINCARN8_RECORD is not set: cassette tests replay"


def record_none_detail() -> str:
    return "REINCARN8_RECORD is none: cassette tests replay"


def record_records_detail(mode: str) -> str:
    return f"tests will record cassettes: {mode} (REINCARN8_RECORD)"


def record_invalid_detail(value: str) -> str:
    """record_mode's wording for an invalid REINCARN8_RECORD, with the value as typed (stripped) in JSON quotes."""
    return f"REINCARN8_RECORD must be one of none, missing, all, not {quoted(value)}"


def versions_detail(package: str, version: str, runtime: str, runtime_version: str) -> str:
    return f"{package} {version}, {runtime} {runtime_version}"


def doctor_summary(fails: int, warns: int) -> str:
    if fails:
        return f"{fails} check{'' if fails == 1 else 's'} failed."
    if warns:
        return f"No check failed; {warns} warning{'' if warns == 1 else 's'}."
    return "Every check passed."
