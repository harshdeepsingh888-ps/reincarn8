"""What gets published: the version the SDK reports (User-Agent) is the one pyproject.toml publishes, and the pages
PyPI and npm show (the READMEs) link to places that exist."""

from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

from reincarn8 import SDK_VERSION

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"
REPO = Path(__file__).resolve().parents[2]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="tomllib is new in Python 3.11")
def test_sdk_version_matches_pyproject() -> None:
    import tomllib

    project = tomllib.loads(PYPROJECT.read_text("utf-8"))["project"]
    assert project["version"] == SDK_VERSION


# The READMEs that become a published page: PyPI shows python/README.md (pyproject's readme), npm the packages'.
# A relative link there resolves against pypi.org or npmjs.com and 404s, so they link to the repository instead.
PUBLISHED_READMES = ["python/README.md", "packages/sdk/README.md", "packages/cli/README.md"]
REPO_URL = re.compile(r"^https://github\.com/harshdeepsingh888-ps/reincarn8/(?:blob|tree)/master/([^#?]+)(?:#(.*))?$")
_FENCE = re.compile(r"^(```|~~~).*?^\1", re.M | re.S)


def _targets(text: str) -> list[str]:
    """Every link and image target: inline [text](url) and ![alt](url), reference definitions, HTML src/href."""
    text = _FENCE.sub("", text)
    inline = re.findall(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)", text)
    references = re.findall(r"^\s*\[[^\]]+\]:\s*<?([^\s>]+)", text, re.M)
    html = re.findall(r"""(?:src|href)\s*=\s*["']([^"']+)""", text)
    return inline + references + html


def _anchors(markdown: str) -> set[str]:
    """The ids GitHub gives a Markdown file's headings: lower case, punctuation dropped, spaces as hyphens, a repeated
    heading suffixed -1, -2."""
    seen: dict[str, int] = {}
    anchors = set()
    for heading in re.findall(r"^#{1,6}[ \t]+(.+?)[ \t#]*$", _FENCE.sub("", markdown), re.M):
        text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading).replace("`", "").replace("*", "")
        slug = re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")
        count = seen.get(slug, 0)
        seen[slug] = count + 1
        anchors.add(slug if count == 0 else f"{slug}-{count}")
    return anchors


@pytest.mark.parametrize("readme", PUBLISHED_READMES)
def test_a_published_readme_has_no_relative_link(readme: str) -> None:
    targets = _targets((REPO / readme).read_text("utf-8"))
    relative = [t for t in targets if not re.match(r"[a-z][a-z0-9+.-]*:|#", t, re.I)]
    assert relative == [], (
        f"{readme} is a published page: link to https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/..."
    )


@pytest.mark.parametrize("readme", PUBLISHED_READMES)
def test_a_published_readmes_links_into_the_repository_exist(readme: str) -> None:
    broken = []
    for target in _targets((REPO / readme).read_text("utf-8")):
        match = REPO_URL.match(target)
        if match is None:
            continue
        path, anchor = REPO / match.group(1), match.group(2)
        if not path.exists():
            broken.append(f"{target}: no {match.group(1)}")
        elif anchor and path.suffix == ".md" and anchor not in _anchors(path.read_text("utf-8")):
            broken.append(f"{target}: {match.group(1)} has no heading #{anchor}")
    assert broken == []
