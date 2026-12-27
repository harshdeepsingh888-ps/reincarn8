"""The mask option: fixtures/contract/mask-cases.json, which create_mask and the TypeScript SDK's createMask
both pass (packages/sdk/test/mask.test.ts), and what a span holds when the client has a mask."""

from __future__ import annotations

import datetime
import json
import re
import time
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from helpers import make_trace, spans_by_name
from llm_helpers import MockLlm, chat_completion
from reincarn8 import create_mask, wrap_openai
from reincarn8._serialize import serialize_payload
from reincarn8.testing import cassette_test, output_equals

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "mask-cases.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
OPTIONS = {"cardNumbers": "card_numbers"}

SECRET = "s3cret-value"


def hide(text: str, _path: Any = ()) -> str:
    return text.replace(SECRET, "***")


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_create_mask(case: dict[str, Any]) -> None:
    mask = create_mask(**{OPTIONS.get(name, name): value for name, value in case.get("options", {}).items()})
    path = case.get("path", [])
    text = case["text"] if isinstance(case["text"], str) else "".join(case["text"])
    masked = mask(text, path)
    assert masked == case["masked"]
    assert mask(masked, path) == case["masked"], "masking twice"


@pytest.mark.parametrize(
    "unit",
    ["a", "4", "\\", "sk-", "eyJ", "a@", "a.a@a.", "a://b:", "password ", 'password="', "Bearer ",
     "-----BEGIN PRIVATE KEY-----", "[", "@"],
)
def test_create_mask_takes_time_in_proportion_to_a_texts_length(unit: str) -> None:
    mask = create_mask(emails=True, keys=["ssn"])
    started = time.perf_counter()
    mask(unit * (200_000 // len(unit)), [])
    assert time.perf_counter() - started < 5


def test_json_nested_too_deep_to_walk_is_masked_as_text() -> None:
    depth = 100_000
    result = create_mask()("[" * depth + '"password=abc"' + "]" * depth, [])
    assert "password=[masked]" in result and "abc" not in result


def test_create_mask_refuses_a_text_where_a_list_belongs() -> None:
    with pytest.raises(TypeError, match="must be lists"):
        create_mask(keys="ssn")
    with pytest.raises(TypeError, match="must be lists"):
        create_mask(patterns="EMP-[0-9]+")


def test_inputs_outputs_attributes_and_errors_are_masked_and_what_the_code_gets_is_not() -> None:
    problems: list[Any] = []
    r8, transport = make_trace(problems=problems, mask=hide)
    got: list[Any] = []
    given = {
        "note": f"a {SECRET}",
        "list": [SECRET],
        f"key {SECRET}": 1,
        "when": datetime.date(1970, 1, 1),
        "big": Decimal(5),
        "at": Path(f"/x/{SECRET}"),
    }

    @r8.span("tool", kind="tool", attributes={"user": SECRET})
    def tool(value: Any) -> str:
        got.append(value["note"])
        return f"out {SECRET}"

    @r8.span("fails")
    def fails() -> None:
        raise LookupError(f"no such user: {SECRET}")

    assert tool(given) == f"out {SECRET}" and got == [f"a {SECRET}"]
    with pytest.raises(LookupError, match=SECRET):
        fails()
    r8.flush()

    spans = spans_by_name(transport)
    assert spans["tool"]["input"] == {
        "value": {
            "note": "a ***", "list": ["***"], "key ***": 1, "when": "1970-01-01", "big": "5", "at": str(Path("/x/***")),
        }
    } or spans["tool"]["input"] == [
        {"note": "a ***", "list": ["***"], "key ***": 1, "when": "1970-01-01", "big": "5", "at": str(Path("/x/***"))}
    ]
    assert spans["tool"]["output"] == "out ***"
    assert spans["tool"]["attributes"]["user"] == "***"
    assert spans["fails"]["error"]["message"] == "no such user: ***"
    assert "no such user: ***" in spans["fails"]["error"]["stack"]
    assert SECRET not in json.dumps(transport.spans)
    assert problems == []


def test_the_mask_is_given_the_names_that_lead_to_a_text_a_number_as_text_and_unusual_keys() -> None:
    calls: list[tuple[str, tuple[str, ...]]] = []

    def mask(text: str, path: Any) -> str:
        calls.append((text, tuple(path)))
        return "seven" if text == "7" else text

    value = {"a": [{"b": "x"}], "n": 7, "m": 1.5, "ok": True, "none": None, "bob@example.com": "y"}
    payload = serialize_payload(value, 10_000, mask)
    assert payload is not None and payload.value == {**value, "n": "seven"}
    assert calls == [
        ("x", ("a", "b")), ("7", ("n",)), ("1.5", ("m",)), ("y", ("bob@example.com",)), ("bob@example.com", ()),
    ]


def test_a_secret_used_as_a_key_is_hidden_and_keys_masked_alike_are_all_kept() -> None:
    key = "".join(["sk", "-proj-abc123def456ghi789"])
    value = {key: 1, "model": "m", "gen_ai.usage.input_tokens": 2, "claude-sonnet-4-5-20250929": 3}
    payload = serialize_payload(value, 10_000, create_mask())
    assert payload is not None and payload.value == {
        "[masked]": 1, "model": "m", "gen_ai.usage.input_tokens": 2, "claude-sonnet-4-5-20250929": 3,
    }
    payload = serialize_payload({f"{name}@example.com": name for name in "abc"}, 10_000, create_mask(emails=True))
    assert payload is not None and payload.value == {
        "[masked email]": "a", "[masked email] (2)": "b", "[masked email] (3)": "c",
    }


def test_a_secret_where_a_value_is_cut_is_hidden_whole_and_the_hash_is_of_the_masked_value() -> None:
    for before in range(900, 1100):
        text = "x" * before + SECRET + "y" * 2000
        payload = serialize_payload(text, 1024, hide)
        assert payload is not None and payload.truncated
        assert SECRET[:4] not in json.dumps(payload.value), f"cut after {before}"
        assert payload == serialize_payload(hide(text), 1024)


def _raises(_text: str, _path: Any) -> str:
    raise ValueError("bug")


async def _coroutine(text: str, _path: Any) -> str:
    return text


@pytest.mark.parametrize("mask", [_raises, _coroutine, lambda _text, _path: None], ids=["raises", "async", "none"])
def test_a_mask_that_fails_hides_the_text_and_is_reported(mask: Any) -> None:
    problems: list[Any] = []
    r8, transport = make_trace(problems=problems, mask=mask)
    assert r8.span("tool", input={"q": SECRET})(lambda: SECRET)() == SECRET
    r8.flush()
    [span] = transport.spans
    assert (span["input"], span["output"]) == ({"q": "[mask failed]"}, "[mask failed]")
    assert {problem.type for problem in problems} == {"mask_failed"}


@pytest.mark.parametrize("mask", [True, create_mask], ids=["true", "create_mask itself"])
def test_a_mask_option_that_is_no_mask_hides_every_text_and_says_so(mask: Any) -> None:
    problems: list[Any] = []
    r8, transport = make_trace(problems=problems, mask=mask)
    r8.span("tool", input={"q": SECRET})(lambda: SECRET)()
    r8.flush()
    [span] = transport.spans
    assert (span["input"], span["output"]) == ({"q": "[mask failed]"}, "[mask failed]")
    assert [problem.type for problem in problems] == ["invalid_option"]


def _tool_call_reply() -> dict[str, Any]:
    arguments = '{ "user": "bob@example.com", "password": "hunter2" }'
    reply = chat_completion()
    reply["choices"][0]["finish_reason"] = "tool_calls"
    reply["choices"][0]["message"] = {
        "role": "assistant",
        "content": None,
        "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "login", "arguments": arguments}}],
    }
    return reply


def test_a_masked_recording_replays_without_the_model_or_the_tool() -> None:
    pytest.importorskip("openai")
    r8, _ = make_trace(mask=create_mask(emails=True))
    logins: list[Any] = []

    @r8.span("login", kind="tool")
    def login(user: str, password: str) -> dict[str, Any]:
        logins.append((user, password))
        return {"ok": True, "user": user}

    def agent(llm: MockLlm) -> Any:
        client = wrap_openai(llm.client(), reincarn8=r8)

        @r8.trace("agent")
        def run() -> Any:
            messages: list[Any] = [{"role": "user", "content": "log in bob@example.com"}]
            while True:
                message = client.chat.completions.create(model="gpt", messages=messages).choices[0].message
                if not message.tool_calls:
                    return message.content
                call = message.tool_calls[0]
                result = login(**json.loads(call.function.arguments))
                messages += [message, {"role": "tool", "tool_call_id": call.id, "content": json.dumps(result)}]

        return run

    recorded = r8.record(agent(MockLlm("openai").json(_tool_call_reply()).json(chat_completion("Hi bob@example.com"))))
    assert recorded.outcome.value == "Hi bob@example.com" and logins == [("bob@example.com", "hunter2")]
    text = json.dumps(recorded.cassette)
    assert "bob@" not in text and "hunter2" not in text

    replayed = r8.replay(agent(MockLlm("openai")), cassette=recorded.cassette)
    assert replayed.divergences == [] and replayed.outcome.value == "Hi [masked email]" and len(logins) == 1


def test_a_cassette_test_and_its_report_hold_the_masked_text(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    r8, _ = make_trace(mask=hide)
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(tmp_path / "reports"))
    path = tmp_path / "run.cassette.json"
    run = r8.trace("agent")(lambda: f"made for {SECRET}")
    expect = [output_equals("made for ***")]
    for mode in ("missing", "none"):
        cassette_test(run, path, reincarn8=r8, record=mode, expect=expect, compare_output=True)

    def fails() -> None:
        raise LookupError(f"no such user: {SECRET}")

    failing = tmp_path / "fails.cassette.json"
    for mode in ("missing", "none"):
        with pytest.raises(LookupError):
            cassette_test(r8.trace("agent")(fails), failing, reincarn8=r8, record=mode)
    written = [file for file in tmp_path.rglob("*.json")]
    assert len(written) == 4
    for file in written:
        text = file.read_text(encoding="utf-8")
        assert SECRET not in text and re.search(r"(made for|no such user:) \*\*\*", text), file.name
