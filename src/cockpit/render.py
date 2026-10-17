"""Markdown from agents and imported threads, rendered safely for the page.

Raw HTML is escaped, images are not loaded, and links keep only http, https
and mailto targets. Every other field on the page is set as text.

The one HTML the page draws is GitHub's collapsible block, which drafts for
PR threads use: `<details>` and `<summary>...</summary>` on their own lines,
closed by `</details>`. The summary and the body are rendered as markdown.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from markdown_it import MarkdownIt

ALLOWED_LINK_PREFIXES = ("http://", "https://", "mailto:")
# A link to one of these hosts carries its source's class, so the page draws that source's logo before it.
LINK_SOURCES = {"github.com": "src-github", "linear.app": "src-linear"}
DETAILS_OPEN = re.compile(r"\s*<details>\s*(?:<summary>(.*?)</summary>)?\s*", re.IGNORECASE)
SUMMARY = re.compile(r"\s*<summary>(.*?)</summary>\s*", re.IGNORECASE)
DETAILS_CLOSE = re.compile(r"\s*</details>\s*", re.IGNORECASE)
FENCE = re.compile(r"\s{0,3}(```|~~~)")
QUOTE = re.compile(r" {0,3}>")

_md = MarkdownIt("commonmark", {"html": False, "linkify": False, "typographer": False}).enable("table")
_md.disable("image")
_md.validateLink = lambda url: url.strip().lower().startswith(ALLOWED_LINK_PREFIXES)  # type: ignore[method-assign]


def _link_open(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    # add_render_rule binds the rule to the renderer, so it receives it first.
    tokens[index].attrSet("target", "_blank")
    tokens[index].attrSet("rel", "noopener noreferrer")
    source = LINK_SOURCES.get(urlsplit(str(tokens[index].attrGet("href") or "")).hostname or "")
    if source:
        tokens[index].attrSet("class", source)
    return renderer.renderToken(tokens, index, options, env)


_md.add_render_rule("link_open", _link_open)


def _cell_open(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    # markdown-it aligns a table column with a style attribute, which the page's Content-Security-Policy
    # blocks; a class carries the alignment instead (style.css).
    token = tokens[index]
    style = token.attrs.pop("style", None)
    if style:
        token.attrJoin("class", "align-" + str(style).removeprefix("text-align:"))
    return renderer.renderToken(tokens, index, options, env)


_md.add_render_rule("th_open", _cell_open)
_md.add_render_rule("td_open", _cell_open)


def _details_end(lines: list[str], start: int) -> int | None:
    """The line closing the block opened at `start`, counting nested blocks and skipping code fences."""
    depth = 0
    fence = None
    for index in range(start, len(lines)):
        line = lines[index]
        marker = FENCE.match(line)
        if marker:
            fence = None if fence == marker.group(1) else (fence or marker.group(1))
            continue
        if fence:
            continue
        if DETAILS_OPEN.fullmatch(line):
            depth += 1
        elif DETAILS_CLOSE.fullmatch(line):
            depth -= 1
            if depth == 0:
                return index
    return None


def markdown_html(text: str) -> str:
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
        marker = FENCE.match(line)
        if marker:
            fence = None if fence == marker.group(1) else (fence or marker.group(1))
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
        summary = opened.group(1)
        own_line = SUMMARY.fullmatch(inner[0]) if summary is None and inner else None
        if own_line:
            summary = own_line.group(1)
            inner = inner[1:]
        parts.append(_md.render("\n".join(plain)))
        plain = []
        summary_html = markdown_inline_html(summary) if summary and summary.strip() else "Details"
        body_html = markdown_html("\n".join(inner))
        parts.append(f"<details><summary>{summary_html}</summary>{body_html}</details>\n")
        index = end + 1
    parts.append(_md.render("\n".join(plain)))
    return "".join(parts)


def markdown_inline_html(text: str) -> str:
    """One line (a step's ask): links and emphasis, no paragraph wrapper."""
    return _md.renderInline(text) if text.strip() else ""
