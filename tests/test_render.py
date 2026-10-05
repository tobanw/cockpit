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
