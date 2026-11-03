"""Markdown from agents and imported threads, rendered safely for the page.

Raw HTML is escaped, images are not loaded, and links keep only http, https
and mailto targets. A bare http or https address in the text is a link too, less
the punctuation that ends its sentence (SPEC UI-38). Every other field on the page
is set as text.

A step's body and details may show figures (SPEC NEXT-17): `![what it shows](page:12)`
draws the item's shared page 12 in a sandboxed frame, and `![what it shows](image:7)`
draws item image 7. Any other image shows as its words, a link to the image when it
has a web address.

The one HTML the page draws is GitHub's collapsible block, which drafts for
PR threads use: `<details>` and `<summary>...</summary>` on their own lines,
closed by `</details>`. The summary and the body are rendered as markdown.
"""

from __future__ import annotations

import re
from html import escape
from typing import Any
from urllib.parse import urlsplit

from markdown_it import MarkdownIt

ALLOWED_LINK_PREFIXES = ("http://", "https://", "mailto:")
# A link to one of these hosts carries its source's class, so the page draws that source's logo before it.
LINK_SOURCES = {"github.com": "src-github", "linear.app": "src-linear"}
DETAILS_OPEN = re.compile(r"\s*<details>\s*(?:<summary>(.*?)</summary>)?\s*", re.IGNORECASE)
SUMMARY = re.compile(r"\s*<summary>(.*?)</summary>\s*", re.IGNORECASE)
DETAILS_CLOSE = re.compile(r"\s*</details>\s*", re.IGNORECASE)
FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)")
QUOTE = re.compile(r" {0,3}>")
# A figure's target: one of the item's shared pages or images (an id SQLite can hold).
FIGURE = re.compile(r"(page|image):(\d{1,9})")
FIGURE_PATHS = {"page": "/pages/{}/figure?v={}", "image": "/api/item-images/{}"}
LINK_PATHS = {"page": "/pages/{}", "image": "/api/item-images/{}"}
# The figure's page runs scripts in a sandbox of its own, as when opened on its own (app.PAGE_CSP).
FRAME_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox"



def _markdown() -> MarkdownIt:
    """CommonMark with tables, and bare addresses as links: only those that start with http:// or https://, so
    a file name such as render.py, an email address or a mailto: address stays text."""
    md = MarkdownIt("commonmark", {"html": False, "linkify": True, "typographer": False}).enable(["table", "linkify"])
    assert md.linkify is not None, "markdown-it-py's linkify extra (linkify-it-py) is missing"
    md.linkify.set({"fuzzy_link": False, "fuzzy_email": False, "fuzzy_ip": False})
    for schema in ("ftp:", "//", "mailto:"):
        md.linkify.add(schema, None)
    return md


_md = _markdown()
_md.disable("image")
_md.validateLink = lambda url: url.strip().lower().startswith(ALLOWED_LINK_PREFIXES)  # ty: ignore[invalid-assignment]
_step_md = _markdown()
_step_md.validateLink = lambda url: (  # ty: ignore[invalid-assignment]
    url.strip().lower().startswith(ALLOWED_LINK_PREFIXES) or FIGURE.fullmatch(url.strip()) is not None
)


def _link_open(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    # add_render_rule binds the rule to the renderer, so it receives it first.
    figure = FIGURE.fullmatch(str(tokens[index].attrGet("href") or ""))
    if figure:
        tokens[index].attrSet("href", LINK_PATHS[figure.group(1)].format(figure.group(2)))
    tokens[index].attrSet("target", "_blank")
    tokens[index].attrSet("rel", "noopener noreferrer")
    source = _source(str(tokens[index].attrGet("href") or ""))
    if source:
        tokens[index].attrSet("class", source)
    return renderer.renderToken(tokens, index, options, env)


def _source(href: str) -> str | None:
    return LINK_SOURCES.get(urlsplit(href).hostname or "")


_md.add_render_rule("link_open", _link_open)
_step_md.add_render_rule("link_open", _link_open)


def _figure(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    token = tokens[index]
    words = escape(renderer.renderInlineAsText(token.children or [], options, env))
    src = str(token.attrGet("src") or "")
    figure = FIGURE.fullmatch(src)
    if not figure:
        # An image from elsewhere is not loaded; its words open it (validateLink let only web addresses through).
        # Inside a link its words are that link's: a link inside a link would open the image instead.
        if not src:
            return words
        label = words if words.strip() else escape(src)
        if _in_link(tokens, index):
            return label
        source = _source(src)
        kind = f' class="{source}"' if source else ""
        return f'<a href="{escape(src)}" target="_blank" rel="noopener noreferrer"{kind}>{label}</a>'
    kind, number = figure.groups()
    env["figures"].add((kind, int(number)))
    # A page's address names its revision, so the page's frame loads again once it is updated or removed.
    path = FIGURE_PATHS[kind].format(number, env["revisions"].get(int(number), "gone"))
    if kind == "page":
        media = f'<iframe class="figure-frame" src="{path}" sandbox="{FRAME_SANDBOX}" loading="lazy" title="{words}"></iframe>'
    else:
        media = f'<img class="figure-image" src="{path}" alt="{words}" loading="lazy">'
    caption = f'<span class="figure-caption">{words}</span>' if words else ""
    return f'<span class="figure">{media}{caption}</span>'


def _in_link(tokens, index: int) -> bool:  # type: ignore[no-untyped-def]
    return sum({"link_open": 1, "link_close": -1}.get(token.type, 0) for token in tokens[:index]) > 0


_step_md.add_render_rule("image", _figure)


def _cell_open(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    # markdown-it aligns a table column with a style attribute, which the page's Content-Security-Policy
    # blocks; a class carries the alignment instead (style.css).
    token = tokens[index]
    style = token.attrs.pop("style", None)
    if style:
        token.attrJoin("class", "align-" + str(style).removeprefix("text-align:"))
    return renderer.renderToken(tokens, index, options, env)


for _renderer in (_md, _step_md):
    _renderer.add_render_rule("th_open", _cell_open)
    _renderer.add_render_rule("td_open", _cell_open)


def _fence_after(fence: str | None, line: str) -> str | None:
    """The code fence open after `line` (its marker), given the one open before it: CommonMark's rule, under which
    only a marker of the same character, at least as long and with nothing after it, closes a fence (CODEX-195)."""
    marker = FENCE.match(line)
    if not marker:
        return fence
    run, rest = marker.group(1), marker.group(2)
    if fence is None:
        # A backtick fence's info string has no backtick: "```a```" is inline code, not a fence.
        return None if run[0] == "`" and "`" in rest else run
    return None if run[0] == fence[0] and len(run) >= len(fence) and not rest.strip(" \t\r") else fence


def _details_end(lines: list[str], start: int) -> int | None:
    """The line closing the block opened at `start`, counting nested blocks and skipping code fences."""
    depth = 0
    fence = None
    for index in range(start, len(lines)):
        line = lines[index]
        before, fence = fence, _fence_after(fence, line)
        if before or fence:
            continue
        if DETAILS_OPEN.fullmatch(line):
            depth += 1
        elif DETAILS_CLOSE.fullmatch(line):
            depth -= 1
            if depth == 0:
                return index
    return None


def markdown_html(text: str) -> str:
    return _render(text, _md, {})


def step_markdown_html(text: str, revisions: dict[int, int]) -> str:
    """A step's body or details section: Markdown that may show figures. `revisions`: each page's revision by id."""
    return _render(text, _step_md, {"figures": set(), "revisions": revisions})


def step_figures(text: str) -> set[tuple[str, int]]:
    """The figures `step_markdown_html` draws for this text, as (kind, id): what a put checks is what shows."""
    env: dict[str, Any] = {"figures": set(), "revisions": {}}
    _render(text, _step_md, env)
    return env["figures"]


def _render(text: str, md: MarkdownIt, env: dict) -> str:
    if not text.strip():
        return ""
    lines = text.split("\n")
    parts: list[str] = []
    plain: list[str] = []
    index = 0
    fence = None
    quoted = False
    while index < len(lines):
        line = lines[index]
        fence = _fence_after(fence, line)
        opened = None if fence else DETAILS_OPEN.fullmatch(line)
        end = _details_end(lines, index) if opened else None
        if end is None:
            # A quote ends at its last `>` line. Markdown would carry the next line on inside it, and with it a
            # step's "What you decide." label.
            if quoted and line.strip() and not QUOTE.match(line):
                plain.append("")
            quoted = not fence and bool(QUOTE.match(line))
            plain.append(line)
            index += 1
            continue
        quoted = False
        inner = lines[index + 1 : end]
        summary = opened.group(1)  # ty: ignore[unresolved-attribute]
        own_line = SUMMARY.fullmatch(inner[0]) if summary is None and inner else None
        if own_line:
            summary = own_line.group(1)
            inner = inner[1:]
        parts.append(md.render("\n".join(plain), env))
        plain = []
        summary_html = markdown_inline_html(summary) if summary and summary.strip() else "Details"
        body_html = _render("\n".join(inner), md, env)
        parts.append(f"<details><summary>{summary_html}</summary>{body_html}</details>\n")
        index = end + 1
    parts.append(md.render("\n".join(plain), env))
    return "".join(parts)


def markdown_inline_html(text: str) -> str:
    """One line (a step's ask): links and emphasis, no paragraph wrapper."""
    return _md.renderInline(text) if text.strip() else ""
