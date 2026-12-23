"""Pydantic values as span payloads: their JSON form, with no serializer warnings, and the old fallback for values
that cannot be dumped."""

from __future__ import annotations

import json
import warnings
from typing import Any

import pydantic

from helpers import make_trace
from llm_helpers import MockLlm, chat_completion


class Weather(pydantic.BaseModel):
    city: str
    celsius: int


def parsed_completion() -> Any:
    """A real ParsedChatCompletion: openai's parse() over a mock API, unwrapped."""
    client = MockLlm("openai").json(chat_completion(json.dumps({"city": "Oslo", "celsius": 14}))).client()
    return client.chat.completions.parse(model="gpt-4o-mini", messages=[], response_format=Weather)


def output_of(value: Any) -> Any:
    r8, transport = make_trace()
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        r8.trace("f")(lambda: value)()
        r8.flush()
    [span] = transport.spans
    return span["output"]


def test_a_parsed_chat_completion_records_with_no_serializer_warning() -> None:
    completion = parsed_completion()
    # pydantic itself warns on this value: the caller's model sits in a field typed as a TypeVar.
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        completion.model_dump(mode="json")
    assert any("PydanticSerializationUnexpectedValue" in str(warning.message) for warning in caught)

    output = output_of(completion)
    assert output["choices"][0]["message"]["parsed"] == {"city": "Oslo", "celsius": 14}
    assert output["usage"]["prompt_tokens"] == 12


def test_a_model_that_cannot_be_dumped_still_falls_back() -> None:
    class Broken:
        def model_dump(self, **_kwargs: Any) -> Any:
            raise ValueError("cannot dump")

    class Opaque(pydantic.BaseModel):
        model_config = pydantic.ConfigDict(arbitrary_types_allowed=True)
        handle: Any

    assert output_of(Broken()) == "[Unserializable]"
    # pydantic raises (not warns) for a value it has no JSON form for: that still falls back too.
    assert output_of(Opaque(handle=object())) == "[Unserializable]"


def test_a_model_dump_without_a_warnings_parameter_is_still_called() -> None:
    class OwnDump:
        def model_dump(self, mode: str = "python") -> dict[str, Any]:
            return {"mode": mode}

    assert output_of(OwnDump()) == {"mode": "json"}
