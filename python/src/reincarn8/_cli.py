"""`python -m reincarn8`: the command line, as packages/cli does it (`reincarn8 pull`, `reincarn8 import`, ...).

The commands, flags, messages, exit codes and output match the TypeScript CLI. Arguments are read as Node's
parseArgs reads them (strict), and a pulled cassette is written byte for byte as JSON.stringify(body, null, 2)
writes it. No dependencies: urllib does the request.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import urllib.error
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from ._atomic import write_atomic
from ._cassette import urllib_cassette_fetch
from ._dotenv import parse_dotenv
from ._exporter import STARTING_STATUSES
from ._version import SDK_VERSION

PROG = "python -m reincarn8"
DEFAULT_PORT = 4000
TRACE_ID = re.compile(r"^[0-9a-f]{32}$")

#: Exit codes: 0 done, 1 the command failed, 2 it was called wrongly.
OK = 0
FAILED = 1
USAGE = 2

HELP = f"""reincarn8: work with Reincarn8 traces from the command line

Usage:
  {PROG} pull <traceId> [-o <file>]   Download a trace as a cassette file
  {PROG} inspect <file>               Print a cassette as a tree of spans
  {PROG} import <file> [--project <name>]
                                         Record the runs of a downloaded file
  {PROG} --help | --version

pull writes .reincarn8/cassettes/<name>-<first 8 of the trace id>.cassette.json
unless -o names another file. pull and import read, from the shell or else
from the .env in the current folder:
  REINCARN8_BASE_URL   the server (default http://127.0.0.1:4000, or the
                       port PORT names)
  REINCARN8_API_KEY    an API key of the trace's project (required)

import takes a file from the viewer (Usage, "Download the runs"),
and records its runs in the key's project; --project takes one of the
file's projects only. What the project has already is not recorded twice.

doctor checks this setup, one line per check: the server URL and where it
came from, whether the server answers, the API key (never printed) and
whether the server accepts it, the transport, REINCARN8_RECORD and the
versions. It exits 1 if a check fails. It sends the key over plain http
only to this machine, unless given --allow-insecure.
  {PROG} doctor [--allow-insecure]

Exit codes: 0 done, 1 the command failed, 2 wrong arguments or setup.
"""

Fetch = Callable[[str, dict[str, str]], tuple[int, str]]


class CliError(Exception):
    def __init__(self, message: str, exit_code: int) -> None:
        super().__init__(message)
        self.exit_code = exit_code


# -- the environment (packages/cli/src/env.ts) ----------------------------------------------------------------------

#: The keys the CLI takes from a .env file; the rest is the server's.
DOTENV_KEYS = ("REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT")

_PORT = re.compile(r"^\d{1,5}$")


def with_dot_env(env: Mapping[str, str], cwd: str) -> dict[str, str]:
    """The environment the CLI works with: the shell's, plus REINCARN8_API_KEY, REINCARN8_BASE_URL and PORT from
    the .env in the current folder (the clone's root, or your own project), where the shell does not set them. A
    missing or unreadable file adds nothing."""
    merged = dict(env)
    try:
        with open(os.path.join(cwd, ".env"), encoding="utf-8", errors="replace") as handle:
            parsed = parse_dotenv(handle.read())
    except (OSError, ValueError):
        return merged
    for key in DOTENV_KEYS:
        if key not in merged and key in parsed:
            merged[key] = parsed[key]
    return merged


def server_url(env: Mapping[str, str]) -> str:
    """The server: REINCARN8_BASE_URL, else where a server started from this repository listens: 127.0.0.1 on
    PORT when it is a port, else 4000. Not localhost: see _tracer.py."""
    port = (env.get("PORT") or "").strip()
    valid = bool(_PORT.match(port)) and 0 < int(port) < 65536
    fallback = f"http://127.0.0.1:{int(port) if valid else DEFAULT_PORT}"
    return ((env.get("REINCARN8_BASE_URL") or "").strip() or fallback).rstrip("/")


# -- JavaScript's JSON ---------------------------------------------------------------------------------------------

#: What a JavaScript template literal prints for a missing property.
UNDEFINED: Any = object()


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def parse_json(text: str) -> Any:
    """JSON.parse: NaN and Infinity are not JSON."""
    return json.loads(text, parse_constant=_reject_constant)


def js_number(value: float | int) -> str:
    """A number as JavaScript prints it (Number.prototype.toString): 1 not 1.0, 1e-7 not 1e-07, 0.00001 not 1e-05.
    An integer past 2**53 is the double JavaScript would hold."""
    if isinstance(value, int) and abs(value) < 2**53:
        return str(value)
    number = float(value)
    if not math.isfinite(number):
        return "null"  # JSON.stringify(Infinity)
    if number == 0:
        return "0"  # -0 too
    text = repr(abs(number))  # the shortest digits that read back as the same double, as in JavaScript
    mantissa, _, exponent = text.partition("e")
    point = mantissa.find(".")
    digits = mantissa.replace(".", "")
    position = (point if point >= 0 else len(mantissa)) + int(exponent or 0)
    stripped = digits.lstrip("0")
    position -= len(digits) - len(stripped)
    digits = stripped.rstrip("0")
    count = len(digits)
    if count <= position <= 21:
        result = digits + "0" * (position - count)
    elif 0 < position <= 21:
        result = f"{digits[:position]}.{digits[position:]}"
    elif -6 < position <= 0:
        result = "0." + "0" * -position + digits
    else:
        power = position - 1
        result = digits[0] + (f".{digits[1:]}" if count > 1 else "") + f"e{'+' if power >= 0 else '-'}{abs(power)}"
    return f"-{result}" if number < 0 else result


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def _js_string(text: str) -> str:
    # JSON.stringify escapes a lone surrogate; json.dumps would write it raw, which UTF-8 cannot hold.
    return _LONE_SURROGATE.sub(lambda found: f"\\u{ord(found.group()):04x}", json.dumps(text, ensure_ascii=False))


def js_stringify(value: Any, indent: str | None = "  ", depth: int = 0) -> str:
    """JSON.stringify(value, null, 2) for parsed JSON; JSON.stringify(value) with indent=None."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return js_number(value)
    if isinstance(value, str):
        return _js_string(value)
    if isinstance(value, list):
        items = [js_stringify(item, indent, depth + 1) for item in value]
        return _container("[", items, "]", indent, depth)
    if isinstance(value, dict):
        colon = ":" if indent is None else ": "
        entries = [f"{_js_string(key)}{colon}{js_stringify(item, indent, depth + 1)}" for key, item in value.items()]
        return _container("{", entries, "}", indent, depth)
    raise TypeError(f"not JSON: {type(value).__name__}")


def _container(start: str, items: list[str], end: str, indent: str | None, depth: int) -> str:
    if not items:
        return start + end
    if indent is None:
        return start + ",".join(items) + end
    inner = indent * (depth + 1)
    return f"{start}\n{inner}" + f",\n{inner}".join(items) + f"\n{indent * depth}{end}"


def write_js_json(handle: Any, value: Any, indent: str = "  ") -> None:
    """Writes JSON.stringify(value, null, 2) for parsed JSON to `handle`, the same text js_stringify returns,
    without building it: depth first with a stack, in pieces of about 1 MB. A large cassette's text is several
    times its size again while js_stringify joins it, level by level."""
    pieces: list[str] = []
    size = 0

    def put(text: str) -> None:
        nonlocal size
        pieces.append(text)
        size += len(text)
        if size >= 1 << 20:
            handle.write("".join(pieces))
            pieces.clear()
            size = 0

    # Each open container: its items' iterator, its depth, whether it is an object, whether an item was written.
    stack: list[list[Any]] = []

    def start(item: Any, depth: int) -> None:
        if isinstance(item, (list, dict)) and item:
            put("{" if isinstance(item, dict) else "[")
            stack.append([iter(item.items() if isinstance(item, dict) else item), depth, isinstance(item, dict), False])
        elif isinstance(item, (list, dict)):
            put("{}" if isinstance(item, dict) else "[]")
        else:
            put(js_stringify(item, indent))

    start(value, 0)
    while stack:
        frame = stack[-1]
        entries, depth, is_object, written = frame
        entry = next(entries, _END)
        if entry is _END:
            stack.pop()
            put(f"\n{indent * depth}{'}' if is_object else ']'}")
            continue
        put(f"{',' if written else ''}\n{indent * (depth + 1)}")
        frame[3] = True
        if is_object:
            key, entry = entry
            put(f"{_js_string(key)}: ")
        start(entry, depth + 1)
    if pieces:
        handle.write("".join(pieces))


_END = object()


def js_text(value: Any) -> str:
    """What `${value}` prints in JavaScript, for a parsed JSON value."""
    if value is UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return js_number(value)
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return ",".join("" if item is None else js_text(item) for item in value)
    return "[object Object]"


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


# -- cassettes (packages/cli/src/cassette.ts) ----------------------------------------------------------------------


def read_cassette(value: Any) -> dict[str, Any] | str:
    """The cassette, or a sentence saying what is wrong with it."""
    if not isinstance(value, dict) or value.get("format") != "reincarn8.cassette":
        return 'not a Reincarn8 cassette (its "format" is not "reincarn8.cassette")'
    version = value.get("version", UNDEFINED)
    if not _is_number(version) or version != 1:
        shown = "undefined" if version is UNDEFINED else js_stringify(version, None)
        return f"cassette version {shown} is not supported; this CLI reads version 1"
    trace = value.get("trace")
    if not isinstance(trace, dict) or not isinstance(trace.get("traceId"), str):
        return 'the cassette has no "trace" with a traceId'
    spans = value.get("spans")
    if not isinstance(spans, list):
        return 'the cassette has no "spans" list'
    for index, span in enumerate(spans):
        if not isinstance(span, dict) or not all(isinstance(span.get(key), str) for key in ("spanId", "name", "kind")):
            return f"span {index} has no spanId, name or kind"
    return _tree_problem(spans) or value


#: Ids a "never reaches a root" sentence lists before "and N more".
MAX_LISTED_IDS = 3


def _tree_problem(spans: list[dict[str, Any]]) -> str | None:
    """A sentence when the spans cannot be drawn as a tree: an id two spans share (named by the 1-based positions of
    its first two spans), or spans whose parent chain never reaches a root, because the parents form a cycle."""
    first: dict[str, int] = {}
    for position, span in enumerate(spans, 1):
        seen = first.setdefault(span["spanId"], position)
        if seen != position:
            return f"span id {js_stringify(span['spanId'], None)} appears twice (spans {seen} and {position})"
    children: dict[str | None, list[str]] = {}
    for span in spans:
        parent = span.get("parentSpanId")
        children.setdefault(parent if isinstance(parent, str) and parent in first else None, []).append(span["spanId"])
    reached: set[str] = set()
    stack = list(children.get(None, []))
    while stack:
        span_id = stack.pop()
        reached.add(span_id)
        stack.extend(children.get(span_id, []))
    stranded = [span["spanId"] for span in spans if span["spanId"] not in reached]
    if not stranded:
        return None
    listed = ", ".join(js_stringify(span_id, None) for span_id in stranded[:MAX_LISTED_IDS])
    more = f" and {len(stranded) - MAX_LISTED_IDS} more" if len(stranded) > MAX_LISTED_IDS else ""
    if len(stranded) == 1:
        return f"1 span never reaches a root (its parent chain is a cycle): {listed}"
    return f"{len(stranded)} spans never reach a root (their parents form a cycle): {listed}{more}"


def slug(text: Any) -> str:
    """"Weather agent!" -> "weather-agent": a file name part."""
    result = re.sub(r"[^a-z0-9]+", "-", (text if isinstance(text, str) else "").lower()).strip("-")
    result = result[:60].rstrip("-")
    return result or "trace"


def _tokens(span: dict[str, Any]) -> str:
    usage = span.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    tokens_in, tokens_out = usage.get("inputTokens"), usage.get("outputTokens")
    if not _is_number(tokens_in) and not _is_number(tokens_out):
        return ""
    shown_in = js_number(tokens_in) if _is_number(tokens_in) else "?"
    shown_out = js_number(tokens_out) if _is_number(tokens_out) else "?"
    return f"  {shown_in} in / {shown_out} out tokens"


def render_tree(cassette: dict[str, Any]) -> list[str]:
    """The cassette as a tree, one span a line: kind, name, status, tokens, then the span id in brackets, whole, to
    paste as from_span_id. ASCII only, so it reads the same in every console."""
    trace, spans = cassette["trace"], cassette["spans"]
    ids = {span["spanId"] for span in spans}
    children: dict[str | None, list[dict[str, Any]]] = {}
    for span in spans:
        # A span whose parent is not in the cassette shows at the top.
        parent = span.get("parentSpanId")
        key = parent if isinstance(parent, str) and parent in ids else None
        children.setdefault(key, []).append(span)

    duration_ms = trace.get("durationMs", UNDEFINED)
    duration = "" if duration_ms is None else f"  {js_text(duration_ms)} ms"
    name = trace.get("name")
    status = trace.get("status")
    count = trace.get("spanCount", UNDEFINED)
    lines = [
        f"Trace {trace['traceId']}  {'(no root)' if name is None else js_text(name)}  "
        f"{'?' if status is None else js_text(status)}  {js_text(count)} span{'' if count == 1 else 's'}{duration}"
    ]

    # Depth first, in order, with a stack: a deep recording would exceed Python's recursion limit. Each span id's
    # children are drawn once, so spans that share an id cannot draw each other forever (read_cassette rejects
    # them; this keeps render_tree safe on its own). The drawing stops at MAX_DRAWN_DEPTH levels: a deeper span
    # keeps that much of its prefix and says its depth instead.
    roots = children.get(None, [])
    expanded: set[str] = set()
    stack = [(root, "", index == len(roots) - 1, 0) for index, root in reversed(list(enumerate(roots)))]
    while stack:
        span, prefix, last, depth = stack.pop()
        model = span.get("model")
        shown_model = f" ({model})" if isinstance(model, str) and model != "" else ""
        shown_depth = f"[depth {depth}] " if depth > MAX_DRAWN_DEPTH else ""
        lines.append(
            f"{prefix}{'`- ' if last else '|- '}{shown_depth}{span['kind']}  {span['name']}{shown_model}  "
            f"{js_text(span.get('status', UNDEFINED))}{_tokens(span)}  [{span['spanId']}]"
        )
        kids = [] if span["spanId"] in expanded else children.get(span["spanId"], [])
        expanded.add(span["spanId"])
        below = f"{prefix}{'   ' if last else '|  '}"[: 3 * MAX_DRAWN_DEPTH]
        stack.extend(
            (child, below, index == len(kids) - 1, depth + 1) for index, child in reversed(list(enumerate(kids)))
        )
    return lines


#: The levels inspect draws; a deeper span is drawn at this indentation, with "[depth N] " (roots are depth 0).
MAX_DRAWN_DEPTH = 32


# -- arguments, as Node's parseArgs reads them (strict) ------------------------------------------------------------


def parse_args(args: Sequence[str], options: Mapping[str, str | None]) -> tuple[dict[str, str], list[str]]:
    """`options` maps a long string option to its short letter, or to None. Returns the values and the positionals;
    raises CliError (exit 2) with parseArgs' message for an unknown option or a missing value."""
    shorts = {short: long for long, short in options.items() if short is not None}
    values: dict[str, str] = {}
    positionals: list[str] = []

    def describe(long: str) -> str:
        short = options[long]
        return f"{'' if short is None else f'-{short}, '}--{long} <value>"

    def unknown(arg: str) -> CliError:
        return CliError(
            f"Unknown option '{arg}'. To specify a positional argument starting with a '-', place it at the end of "
            f'the command after \'--\', as in \'-- "{arg}"', USAGE
        )

    def take(long: str, index: int, shown: str) -> str:
        if index >= len(args):
            raise CliError(f"Option '{describe(long)}' argument missing", USAGE)
        value = args[index]
        if value.startswith("-") and value != "-":
            short = "" if shown.startswith("--") else f" or '{shown}-XYZ'"
            raise CliError(
                f"Option '{shown}' argument is ambiguous.\nDid you forget to specify the option argument for "
                f"'{shown}'?\nTo specify an option argument starting with a dash use '--{long}=-XYZ'{short}.", USAGE
            )
        return value

    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            positionals.extend(args[index + 1:])
            break
        if arg.startswith("--"):
            long, has_value, inline = arg[2:].partition("=")
            if long not in options:
                raise unknown(f"--{long}")
            if has_value:
                values[long] = inline
            else:
                index += 1
                values[long] = take(long, index, arg)
        elif arg.startswith("-") and arg != "-":
            letter = arg[1]
            if letter not in shorts:
                raise unknown(f"-{letter}")
            long = shorts[letter]
            if len(arg) > 2:
                values[long] = arg[2:]
            else:
                index += 1
                values[long] = take(long, index, arg)
        else:
            positionals.append(arg)
        index += 1
    return values, positionals


# -- the commands --------------------------------------------------------------------------------------------------


def _server_error(body: Any, key: str) -> str | None:
    error = body.get("error") if isinstance(body, dict) else None
    value = error.get(key) if isinstance(error, dict) else None
    return value if isinstance(value, str) else None


def _require_key(env: Mapping[str, str]) -> str:
    """REINCARN8_API_KEY, which pull and import can't do without."""
    api_key = (env.get("REINCARN8_API_KEY") or "").strip()
    if not api_key:
        raise CliError(
            "REINCARN8_API_KEY is not set. Create a key with npm run keys:create and set it in the shell or in .env "
            "here.",
            USAGE,
        )
    return api_key


def wrong_key(message: str | None) -> CliError:
    return CliError(
        f"The server refused the API key (401). Check REINCARN8_API_KEY.{f' {message}' if message else ''}", FAILED
    )


def after_status(status: int, message: str | None) -> str:
    """What follows an error status: the server's message, or that it may be starting, for which its host answers so."""
    if message:
        return f": {message}"
    return ": it may still be starting, so try again in a minute." if status in STARTING_STATUSES else ""


def unreachable(base_url: str, error: BaseException) -> CliError:
    """`error` is urllib's, which has the reason in its `reason`."""
    reason = getattr(error, "reason", error)
    return CliError(
        f"Could not reach the Reincarn8 server at {base_url}: {reason}. Is it running? (REINCARN8_BASE_URL)", FAILED
    )


def pull(args: Sequence[str], env: Mapping[str, str], fetch: Fetch) -> str:
    values, positionals = parse_args(args, {"output": "o"})
    if len(positionals) != 1:
        raise CliError(f"pull takes one trace id: {PROG} pull <traceId> [-o <file>]", USAGE)
    trace_id = positionals[0].lower()
    if not TRACE_ID.match(trace_id):
        raise CliError(f"{_js_string(positionals[0])} is not a trace id (32 hex characters)", USAGE)
    api_key = _require_key(env)
    base_url = server_url(env)

    try:
        status, text = fetch(
            f"{base_url}/v1/traces/{trace_id}/cassette",
            {"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
        )
    except (urllib.error.URLError, OSError, ValueError) as error:
        raise unreachable(base_url, error) from None
    try:
        body: Any = parse_json(text)
    except ValueError:
        body = UNDEFINED
    text = ""  # the parsed body is what is written: the raw text is not kept beside it
    if not 200 <= status < 300:
        message = _server_error(body, "message")
        if status == 401:
            raise wrong_key(message)
        if status == 404:
            raise CliError(f"Trace {trace_id} was not found (404) in this key's project.", FAILED)
        if status == 409:
            code = _server_error(body, "code")
            raise CliError(
                f"Trace {trace_id} cannot be downloaded as a cassette (409{f' {code}' if code else ''}): "
                f"{message or 'the server gave no reason'}",
                FAILED,
            )
        raise CliError(f"The server at {base_url} answered {status}{after_status(status, message)}", FAILED)
    cassette = read_cassette(body)
    if isinstance(cassette, str):
        raise CliError(f"The server's answer is not a cassette: {cassette}", FAILED)

    output = values.get("output")
    file = output if output is not None else os.path.join(
        ".reincarn8", "cassettes", f"{slug(cassette['trace'].get('name'))}-{trace_id[:8]}.cassette.json"
    )
    try:
        os.makedirs(os.path.dirname(os.path.abspath(file)), exist_ok=True)
        # Written beside the file and renamed over it, so a failed write leaves the old cassette whole.
        def produce(handle: Any) -> None:
            write_js_json(handle, body)
            handle.write("\n")

        write_atomic(file, produce)
    except (OSError, ValueError) as error:
        raise CliError(f"Could not write {file}: {_os_reason(error)}", FAILED) from None
    count = len(cassette["spans"])
    return f"Saved trace {trace_id} ({count} span{'' if count == 1 else 's'}) to {file}"


def _os_reason(error: BaseException) -> str:
    """An OS error's reason alone ("No such file or directory"), without the file name its str() repeats."""
    reason = getattr(error, "strerror", None)
    return reason if isinstance(reason, str) and reason else str(error)


def import_file(args: Sequence[str], env: Mapping[str, str]) -> str:
    values, positionals = parse_args(args, {"project": None})
    if len(positionals) != 1:
        raise CliError(f"import takes one file: {PROG} import <file> [--project <name>]", USAGE)
    from ._import_runs import import_runs

    return import_runs(positionals[0], values.get("project"), server_url(env), _require_key(env))


def inspect(args: Sequence[str]) -> str:
    _values, positionals = parse_args(args, {})
    if len(positionals) != 1:
        raise CliError(f"inspect takes one file: {PROG} inspect <file>", USAGE)
    file = positionals[0]
    try:
        with open(file, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, ValueError) as error:
        raise CliError(f"Could not read {file}: {_os_reason(error)}", FAILED) from None
    try:
        value = parse_json(text)
    except ValueError as error:
        raise CliError(f"{file} is not JSON: {error}", FAILED) from None
    cassette = read_cassette(value)
    if isinstance(cassette, str):
        raise CliError(f"{file}: {cassette}", FAILED)
    return "\n".join(render_tree(cassette))


def _show(text: str) -> str:
    # A lone surrogate (JSON allows one) prints as U+FFFD, as Node prints it; UTF-8 cannot encode it.
    return _LONE_SURROGATE.sub("\ufffd", text)


def _asks_for_help(args: Sequence[str]) -> bool:
    """Whether a command's arguments ask for the help: --help or -h before any `--` (after it, they are positional
    arguments, such as a file name)."""
    for arg in args:
        if arg == "--":
            return False
        if arg in ("--help", "-h"):
            return True
    return False


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    fetch: Fetch | None = None,
) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    env_given = env  # doctor reads the environment and ./.env apart, to say where each setting came from
    env = with_dot_env(os.environ, os.getcwd()) if env is None else env
    command, rest = (argv[0], argv[1:]) if argv else (None, [])
    try:
        if command in (None, "--help", "-h", "help") or (
            command in ("pull", "import", "inspect", "doctor") and _asks_for_help(rest)
        ):
            sys.stdout.write(HELP)
            return USAGE if command is None else OK
        if command in ("--version", "-v"):
            sys.stdout.write(f"{SDK_VERSION}\n")
            return OK
        if command == "pull":
            print(_show(pull(rest, env, fetch or urllib_cassette_fetch)))
            return OK
        if command == "import":
            print(_show(import_file(rest, env)))
            return OK
        if command == "inspect":
            print(_show(inspect(rest)))
            return OK
        if command == "doctor":
            from ._doctor import doctor, urllib_fetch

            try:
                environ = os.environ if env_given is None else env_given
                lines, code = doctor(rest, environ, os.getcwd(), fetch or urllib_fetch)
            except ValueError as error:
                raise CliError(str(error), USAGE) from None
            print("\n".join(lines))
            return code
        raise CliError(f"Unknown command {_js_string(command)}. Run {PROG} --help.", USAGE)
    except CliError as error:
        print(_show(f"reincarn8: {error}"), file=sys.stderr)
        return error.exit_code
    except Exception as error:  # a bug, or something no message above foresaw
        print(_show(f"reincarn8: {error}"), file=sys.stderr)
        return FAILED
