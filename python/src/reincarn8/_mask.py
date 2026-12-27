"""Hides secrets and personal data before anything is recorded.

A port of packages/sdk/src/mask.ts; fixtures/contract/mask-cases.json holds the texts both must mask alike.

The mask runs on what a span holds, never on what the agent, its tools or the model get. It runs on a call's
input when the call starts, so a replay compares masked with masked: the same mask must be set when recording
and when replaying, and masking a masked text again must change nothing (a replay serves the masked output,
which comes back as part of the next call's input).
"""

from __future__ import annotations

import inspect
import json
import re
from collections.abc import Callable, Iterable, Sequence
from typing import Any, NoReturn

from ._json import js_number, js_quote
from ._report import Report

#: Returns the text to record in place of `text`. `path` holds the property names that lead to it, outermost
#: first: ("messages", "content"). Called for each string, for each number (as text), and for each object key
#: that is not a plain name, such as an email address or an API key.
Mask = Callable[[str, Sequence[str]], str]

MASKED = "[masked]"
_MASKED_CARD = "[masked card]"
_MASKED_EMAIL = "[masked email]"
#: Recorded in place of a text the mask could not handle: never the text itself.
MASK_FAILED = "[mask failed]"

_PLACEHOLDER = re.compile(r"\[mask(?:ed(?: card| email)?| failed)\]")
#: Of the longest placeholder.
_PLACEHOLDER_LENGTH = 14

#: A bound for patterns that go on matching what is left.
_MAX_PASSES = 4

#: An object key that names a field: no space, no "@", and no digits in a long one, which could be a secret.
_PLAIN_KEY = re.compile(r"[A-Za-z_$](?:[A-Za-z_$.-]{0,63}|[A-Za-z0-9_$.-]{0,15})")


def mask_key(key: str, path: Sequence[str], mask: Mask) -> str:
    return key if _PLAIN_KEY.fullmatch(key) else mask(key, path)


def free_key(target: dict[str, Any], key: str) -> str:
    """A key not yet in `target`: two keys can be masked to the same text."""
    free, copy = key, 2
    while free in target:
        free = f"{key} ({copy})"
        copy += 1
    return free


# re.ASCII everywhere, and this for \s: a JavaScript regular expression folds case in ASCII only, and its \s has
# these spaces beside ASCII's.
_S = "\\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

# Text in a span is often JSON in a string, so a match can follow an escape: in "one\nsk-..." the character
# before "sk-" is the letter n.
_START = r"(?:(?<![A-Za-z0-9])|(?<=\\[bfnrt])|(?<=\\u[0-9A-Fa-f]{4}))"

# Lengths are bounded wherever a pattern can begin at every character of a long string: an unbounded one takes
# quadratic time on a base64 image.
_PRIVATE_KEY = re.compile(
    r"-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|\Z)"
)
_URL_PASSWORD = re.compile(
    rf"([A-Za-z][A-Za-z0-9+.-]{{0,20}}://[^{_S}:@/\"'\\]{{0,256}}:)[^{_S}@/\"'\\]{{1,512}}@", re.ASCII
)
_BEARER = re.compile(
    rf"{_START}(Bearer|Basic)([{_S}]{{1,4}})(?=[^{_S}\"'\\]{{0,512}}[0-9])[A-Za-z0-9._~+/=-]{{12,}}",
    re.ASCII | re.IGNORECASE,
)
_KNOWN_KEYS = re.compile(
    _START
    + "(?:"
    + "|".join(
        (
            r"sk-[A-Za-z0-9_-]{16,}",  # OpenAI, Anthropic, OpenRouter, Langfuse
            r"(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{16,}",  # Stripe
            r"gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}",
            r"(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])",
            r"AIza[A-Za-z0-9_-]{30,}",
            r"xox[abeoprs]-[A-Za-z0-9-]{10,}",
            r"(?:hf|gsk|npm)_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{30,}",
            r"at_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])",  # Reincarn8
            r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?",  # JSON Web Tokens
        )
    )
    + ")"
)
_CARD = re.compile(r"(?<![0-9.])[0-9](?:[ -]?[0-9]){12,18}(?![0-9])")
_CARD_ISSUER = re.compile(r"4|5[1-5]|2[2-7]|3[47]|3[068]|6")
_EMAIL = re.compile(
    r"(\\u[0-9A-Fa-f]{4}|\\[bfnrt])?[A-Za-z0-9._%+-]{1,64}@"
    r"[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9])"
)

#: Names of secrets, normalized: a property whose name ends with one holds a secret (OPENAI_API_KEY, db_password).
_SECRET_NAMES = (
    "password",
    "passwd",
    "pwd",
    "passphrase",
    "secret",
    "secretkey",
    "apikey",
    "accesskey",
    "privatekey",
    "accesstoken",
    "refreshtoken",
    "authtoken",
    "sessiontoken",
    "idtoken",
    "bearertoken",
    "authorization",
    "cookie",
)
#: The same names as they appear in text: `api_key=...`, `"apiKey": "..."`.
_SECRET_NAMES_IN_TEXT = (
    "passwords?|passwd|pwd|passphrase|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key|private[_-]?key|"
    "(?:access|refresh|auth|session|id|bearer)[_-]?token"
)

_NAME_SEPARATORS = re.compile(f"[_{_S}-]", re.ASCII)
_JSON_TEXT = re.compile(rf"[{_S}]*(?:\{{[\s\S]*\}}|\[[\s\S]*\])[{_S}]*", re.ASCII)


def _normalize_name(name: str) -> str:
    return _NAME_SEPARATORS.sub("", name.lower())


def _named_value(names: str) -> re.Pattern[str]:
    """`name = value`, `name: value` and `"name": "value"`, the quotes escaped any number of times (JSON inside
    JSON). A quoted value ends at the same quote, unescaped, or where the text was cut."""
    return re.compile(
        rf"({names})(\\*[\"'])?([{_S}]{{0,8}}(?::|=(?!=))[{_S}]{{0,8}})"
        rf"(?:(\\*[\"'])([\s\S]*?)(?:(?<!\\)\4|\Z)|([^{_S}\"'`,;&{{}}()<>\[\]\\]+))",
        re.ASCII | re.IGNORECASE,
    )


def _mask_named_value(match: re.Match[str]) -> str:
    name, name_quote, separator, quote, quoted, bare = match.groups()
    before = f"{name}{name_quote or ''}{separator}"
    if quote is not None:
        return match.group(0) if quoted == "" else f"{before}{quote}{MASKED}{quote}"
    if bare in ("null", "true", "false"):
        return match.group(0)
    # In JSON, a number: what replaces it needs the quotes a number has not.
    added = name_quote or ""
    return f"{before}{added}{MASKED}{added}"


def _mask_card(match: re.Match[str]) -> str:
    """Luhn's checksum, which every payment card number passes and one other number in ten does."""
    text = match.group(0)
    digits = text.replace(" ", "").replace("-", "")
    if not _CARD_ISSUER.match(digits):
        return text
    total = 0
    for index, digit in enumerate(reversed(digits)):
        doubled = int(digit) * 2 if index % 2 else int(digit)
        total += doubled - 9 if doubled > 9 else doubled
    return _MASKED_CARD if total % 10 == 0 else text


def _mask_email(match: re.Match[str]) -> str:
    return (match.group(1) or "") + _MASKED_EMAIL


def _not_json(constant: str) -> NoReturn:
    raise ValueError(constant)


#: In valid JSON: a string, a number, or a bracket or comma.
_JSON_TOKEN = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*"|-?[0-9][0-9.eE+-]*|[{}\[\],]')
_ESCAPE = re.compile(r"\\u[0-9A-Fa-f]{4}")


def _quote_like(token: str, text: str) -> str:
    """text as a JSON string, with other than ASCII characters escaped if `token` has them so, as json.dumps does."""
    if token.isascii() and _ESCAPE.search(token):
        return json.dumps(text)
    return js_quote(text)


def _mask_match(match: re.Match[str]) -> str:
    """A loose pattern, such as [a-z] or [0-9]*, must not mask its own placeholders over and over, nor the nothing
    between two characters."""
    start, end = match.span()
    if end - start <= _PLACEHOLDER_LENGTH:
        near = _PLACEHOLDER.finditer(match.string, max(0, start - _PLACEHOLDER_LENGTH), end + _PLACEHOLDER_LENGTH)
        if start == end or any(found.start() <= start and end <= found.end() for found in near):
            return match.group(0)
    return MASKED


class _Masker:
    def __init__(
        self,
        secrets: bool,
        card_numbers: bool,
        emails: bool,
        keys: Sequence[str],
        patterns: Sequence[re.Pattern[str]],
    ) -> None:
        self.secrets = secrets
        self.card_numbers = card_numbers
        self.emails = emails
        self.patterns = patterns
        self.names = {name for name in map(_normalize_name, keys) if name}
        self.named_in_text = [_named_value(_SECRET_NAMES_IN_TEXT)] if secrets else []
        spelled = [f"[_{_S}-]?".join(re.escape(word) for word in _NAME_SEPARATORS.split(key) if word) for key in keys]
        if any(spelled):
            self.named_in_text.append(_named_value(f"{_START}(?:{'|'.join(name for name in spelled if name)})"))
        self.hidden_names: dict[str, bool] = {}

    def is_hidden(self, name: str) -> bool:
        hidden = self.hidden_names.get(name)
        if hidden is None:
            normalized = _normalize_name(name)
            hidden = (
                normalized in self.names
                or normalized.rpartition(".")[2] in self.names
                or (self.secrets and normalized.endswith(_SECRET_NAMES))
            )
            if len(self.hidden_names) < 10_000:
                self.hidden_names[name] = hidden
        return hidden

    def under_hidden_name(self, path: Sequence[str]) -> bool:
        # Under "properties", a name is one a JSON Schema describes, as each tool's parameters do: it holds no value.
        return any(
            self.is_hidden(name) and not (index and path[index - 1] == "properties")
            for index, name in enumerate(path)
        )

    def mask_text(self, text: str) -> str:
        """Until nothing changes: hiding one text can show where the next begins, and a replay masks what is left
        again."""
        masked = self.mask_once(text)
        for _ in range(_MAX_PASSES):
            if masked == text:
                break
            text, masked = masked, self.mask_once(masked)
        return masked

    def mask_once(self, text: str) -> str:
        if self.secrets:
            text = _PRIVATE_KEY.sub(MASKED, text)
            if "://" in text:
                text = _URL_PASSWORD.sub(rf"\1{MASKED}@", text)
        for named in self.named_in_text:
            text = named.sub(_mask_named_value, text)
        if self.secrets:
            text = _KNOWN_KEYS.sub(MASKED, _BEARER.sub(rf"\1\2{MASKED}", text))
        if self.card_numbers:
            text = _CARD.sub(_mask_card, text)
        if self.emails and "@" in text:
            text = _EMAIL.sub(_mask_email, text)
        for pattern in self.patterns:
            text = pattern.sub(_mask_match, text)
        return text

    def mask_json(self, text: str, path: Sequence[str]) -> str | None:
        """JSON in a string, as a tool call's arguments are: masked value by value. Only the masked values are
        written anew. The rest keeps its spaces, order and escapes: in a replay the same call has the masked values
        to begin with, and its text must come out the same. None if it is not JSON."""
        if not _JSON_TEXT.fullmatch(text):
            return None
        try:
            json.loads(text, parse_constant=_not_json)
        except (ValueError, RecursionError):
            return None
        names = list(path)
        #: For each object or array around the token: an object's keys so far, and whether a name of it is in names.
        around: list[tuple[dict[str, Any] | None, bool]] = []

        def visit(match: re.Match[str]) -> str:
            token = match.group(0)
            if token in "{[":
                around.append(({} if token == "{" else None, False))
                return token
            keys, named = around[-1]
            if token in "}],":
                if named:
                    names.pop()
                around.pop()
                if token == ",":
                    around.append((keys, False))
                return token
            parsed = json.loads(token)
            value = parsed if isinstance(parsed, str) else js_number(parsed) or "null"
            if keys is not None and not named:
                key = mask_key(value, names, self)
                if key != value:
                    key = free_key(keys, key)
                keys[key] = True
                around[-1] = (keys, True)
                names.append(value)
                return token if key == value else _quote_like(token, key)
            masked = self(value, names)
            return token if masked == value else _quote_like(token, masked)

        return _JSON_TOKEN.sub(visit, text)

    def __call__(self, text: str, path: Sequence[str]) -> str:
        if text == "":
            return text
        if self.under_hidden_name(path):
            return MASKED
        masked = self.mask_json(text, path)
        return self.mask_text(text) if masked is None else masked


def create_mask(
    *,
    secrets: bool = True,
    card_numbers: bool = True,
    emails: bool = False,
    keys: Iterable[str] = (),
    patterns: Iterable[str | re.Pattern[str]] = (),
) -> Mask:
    """A mask for the usual secrets, and for what else you name, for Reincarn8(mask=...). It finds what has a
    known form or a telling name; it cannot know that a sentence is private.

    secrets: API keys, tokens, private keys, passwords in URLs, and any value named like one: password, apiKey,
    client_secret, Authorization. card_numbers: payment card numbers, 13 to 19 digits that pass the card checksum.
    emails: email addresses; off by default, as agents often look things up by them. keys: other property names
    whose value to hide, with all it contains; case, "_" and "-" do not matter. patterns: anything else to hide,
    every match of each regular expression.
    """
    if isinstance(keys, str) or isinstance(patterns, (str, re.Pattern)):
        raise TypeError("create_mask: keys and patterns must be lists")
    return _Masker(secrets, card_numbers, emails, list(keys), [re.compile(pattern) for pattern in patterns])


def resolve_mask(option: Any, report: Report) -> Mask | None:
    """The mask option as the SDK calls it: it never raises, and hides a text the given mask fails on. An option
    that is not callable hides everything: who passed it meant to hide something."""
    if option is None:
        return None
    if not callable(option) or option is create_mask:
        report(
            "invalid_option",
            f"mask must be a function, such as create_mask() returns; every text is recorded as {MASK_FAILED}",
        )
        return lambda _text, _path: MASK_FAILED

    def mask(text: str, path: Sequence[str]) -> str:
        try:
            masked = option(text, tuple(path))
        except Exception as error:
            report("mask_failed", f"mask raised; the text is recorded as {MASK_FAILED}", error)
            return MASK_FAILED
        if isinstance(masked, str):
            return masked
        if inspect.iscoroutine(masked):
            masked.close()
        report("mask_failed", f"mask must return a str, and not a coroutine; the text is recorded as {MASK_FAILED}")
        return MASK_FAILED

    return mask


__all__ = ["MASKED", "MASK_FAILED", "Mask", "create_mask", "free_key", "mask_key", "resolve_mask"]
