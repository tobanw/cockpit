"""Markdown from agents and imported threads, rendered safely for the page.

Raw HTML is escaped, images are not loaded, and links keep only http, https
and mailto targets. Every other field on the page is set as text.
"""

from __future__ import annotations

from markdown_it import MarkdownIt

ALLOWED_LINK_PREFIXES = ("http://", "https://", "mailto:")

_md = MarkdownIt("commonmark", {"html": False, "linkify": False, "typographer": False}).enable("table")
_md.disable("image")
_md.validateLink = lambda url: url.strip().lower().startswith(ALLOWED_LINK_PREFIXES)  # type: ignore[method-assign]


def _link_open(renderer, tokens, index, options, env):  # type: ignore[no-untyped-def]
    # add_render_rule binds the rule to the renderer, so it receives it first.
    tokens[index].attrSet("target", "_blank")
    tokens[index].attrSet("rel", "noopener noreferrer")
    return renderer.renderToken(tokens, index, options, env)


_md.add_render_rule("link_open", _link_open)


def markdown_html(text: str) -> str:
    return _md.render(text) if text.strip() else ""


def markdown_inline_html(text: str) -> str:
    """One line (a step's ask): links and emphasis, no paragraph wrapper."""
    return _md.renderInline(text) if text.strip() else ""
