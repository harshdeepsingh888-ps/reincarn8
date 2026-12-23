"""JSON exactly as JavaScript writes it.

The TypeScript SDK and the server hash and compare JSON text, so Python must
produce the same bytes: numbers as ECMAScript's Number::toString writes them
(1.0 is "1", 1e21 is "1e+21"), strings escaped as JSON.stringify escapes them,
and, for canonical JSON, object keys sorted by UTF-16 code units.
fixtures/contract/canonical.json holds the vectors that keep both sides equal.
"""

from __future__ import annotations

import hashlib
import math
import re
from json.encoder import encode_basestring as _encode_basestring
from json.encoder import encode_basestring_ascii as _encode_basestring_ascii
from typing import Any

#: The largest integer a JavaScript number holds exactly.
MAX_SAFE_INTEGER = 2**53 - 1

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def has_surrogate(text: str) -> bool:
    """Whether text holds a surrogate code point. ASCII text cannot (isascii is O(1) in CPython), and other text
    can only if UTF-8 cannot encode it, which is much faster to try than a regex scan of a long string."""
    if text.isascii():
        return False
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return True
    return False


def combine_surrogates(text: str) -> str:
    """Joins high/low surrogate code points that form a pair, as JavaScript reads them."""
    if not has_surrogate(text):
        return text
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")


def utf16_length(text: str) -> int:
    """Length in UTF-16 code units: JavaScript's string length."""
    if text.isascii():
        return len(text)
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def js_number(value: float | int) -> str | None:
    """ECMAScript Number::toString, or None for NaN and the infinities (JSON null)."""
    if isinstance(value, int):
        if -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER:
            return str(value)
        try:
            value = float(value)
        except OverflowError:
            return None
    if not math.isfinite(value):
        return None
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    # repr() gives the shortest digits that round-trip, as ECMAScript asks.
    text = repr(abs(value))
    mantissa, _, exponent_text = text.partition("e")
    exponent = int(exponent_text) if exponent_text else 0
    whole, _, fraction = mantissa.partition(".")
    if fraction == "0":
        fraction = ""
    digits = (whole + fraction).lstrip("0")
    # The decimal point sits `point` digits into `digits`.
    point = len(whole) + exponent - (len(whole + fraction) - len((whole + fraction).lstrip("0")))
    digits = digits.rstrip("0")
    k = len(digits)
    n = point
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    exponent_part = ("e+" if e >= 0 else "e-") + str(abs(e))
    if k == 1:
        return sign + digits + exponent_part
    return sign + digits[0] + "." + digits[1:] + exponent_part


def _escape_lone(match: re.Match[str]) -> str:
    return f"\\u{ord(match.group(0)):04x}"


def js_quote(text: str) -> str:
    """JSON.stringify of a string: lone surrogates come out as \\udxxx escapes.

    encode_basestring is what json.dumps(text, ensure_ascii=False) calls, without building an encoder per string.
    It escapes what JSON.stringify escapes: the quote, the backslash and the control characters below U+0020
    (\\b \\f \\n \\r \\t by name, the rest as lowercase \\u00xx). For ASCII text without DEL (U+007F), its _ascii
    twin writes the same bytes and is about 2.5 times faster; it escapes DEL, which JSON.stringify leaves as it is."""
    if text.isascii() and "\x7f" not in text:
        return _encode_basestring_ascii(text)
    if not has_surrogate(text):
        return _encode_basestring(text)
    text = combine_surrogates(text)
    quoted = _encode_basestring(text)
    if _LONE_SURROGATE.search(quoted) is not None:
        quoted = _LONE_SURROGATE.sub(_escape_lone, quoted)
    return quoted


def _write(value: Any, out: list[str], canonical: bool) -> None:
    if value is None or value is True or value is False:
        out.append("null" if value is None else ("true" if value else "false"))
    elif isinstance(value, str):
        out.append(js_quote(value))
    elif isinstance(value, (int, float)):
        out.append(js_number(value) or "null")
    elif isinstance(value, (list, tuple)):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _write(item, out, canonical)
        out.append("]")
    elif isinstance(value, dict):
        out.append("{")
        keys = list(value.keys())
        if canonical:
            keys.sort(key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        for index, key in enumerate(keys):
            if index:
                out.append(",")
            out.append(js_quote(key))
            out.append(":")
            _write(value[key], out, canonical)
        out.append("}")
    else:
        raise TypeError(f"not a JSON value: {type(value).__name__}")


def dumps(value: Any) -> str:
    """JSON.stringify(value) for a JSON value: keys in insertion order."""
    out: list[str] = []
    _write(value, out, False)
    return "".join(out)


def canonical_json(value: Any) -> str:
    """Canonical JSON: keys sorted by UTF-16 code units, no whitespace."""
    out: list[str] = []
    _write(value, out, True)
    return "".join(out)


def canonical_sha256(value: Any) -> str:
    """SHA-256 (lowercase hex) of the value's canonical JSON in UTF-8."""
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def utf8_length(text: str) -> int:
    return len(text.encode("utf-8"))
