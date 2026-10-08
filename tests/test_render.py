from __future__ import annotations

from cockpit.render import markdown_html

PLAN = "-> Aggregate: sum(x)\n    -> Filter: (a = b)"


def test_a_collapsible_block_renders_as_details_with_markdown_inside() -> None:
    text = f"Before.\n\n<details><summary>Full **EXPLAIN** output</summary>\n\n```\n{PLAN}\n```\n\n</details>\n\nAfter."
    html = markdown_html(text)
    assert "<details><summary>Full <strong>EXPLAIN</strong> output</summary>" in html
    assert "<pre><code>-&gt; Aggregate: sum(x)\n    -&gt; Filter: (a = b)\n</code></pre>" in html
    assert html.index("<p>Before.</p>") < html.index("<details>") < html.index("</details>") < html.index("<p>After.</p>")
    assert "&lt;details" not in html


def test_a_summary_on_its_own_line_and_nested_blocks() -> None:
    text = "<details>\n<summary>Outer</summary>\n\n<details>\n\nInner text\n\n</details>\n\n</details>"
    html = markdown_html(text)
    assert html == "<details><summary>Outer</summary><details><summary>Details</summary><p>Inner text</p>\n</details>\n</details>\n"


def test_other_html_stays_escaped_and_unclosed_or_fenced_blocks_stay_text() -> None:
    assert "&lt;script&gt;" in markdown_html("<details><summary><script>x()</script></summary>\n\nbody\n\n</details>")
    assert "<details>" not in markdown_html("<details>\n\nno end")
    fenced = markdown_html("```\n<details>\nx\n</details>\n```")
    assert "<details>" not in fenced
    assert "&lt;details&gt;" in fenced


def test_a_quote_ends_at_its_last_quoted_line() -> None:
    text = "**What changes.** Jake wrote:\n> Did the labels help?\n> Anything else?\nThe draft says yes.\n**Ready.** Draft below."
    html = markdown_html(text)
    assert "<blockquote>\n<p>Did the labels help?\nAnything else?</p>\n</blockquote>" in html
    assert html.index("</blockquote>") < html.index("The draft says yes.") < html.index("<strong>Ready.</strong>")
    fenced = markdown_html("```\n> not a quote\n```")
    assert fenced == "<pre><code>&gt; not a quote\n</code></pre>\n"


def test_table_alignment_is_a_class_since_the_page_blocks_inline_styles() -> None:
    html = markdown_html("| Raters | Model |\n| --- | --: |\n| all | 0.341 |")
    assert "style=" not in html
    assert '<th class="align-right">Model</th>' in html
    assert '<td class="align-right">0.341</td>' in html
    assert "<td>all</td>" in html
