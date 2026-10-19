from __future__ import annotations

from cockpit.render import markdown_html, step_figures, step_markdown_html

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


def test_a_step_shows_its_item_s_pages_and_images_as_figures_and_no_other_image() -> None:
    text = "![Weekly <b>signups</b>](page:12)\n\n![The \"old\" page](image:7) ![x](https://example.com/x.png) [open](page:12)"
    html = step_markdown_html(text, {12: 3})
    assert ('<span class="figure"><iframe class="figure-frame" src="/pages/12/figure?v=3" sandbox="allow-scripts allow-popups '
            'allow-popups-to-escape-sandbox" loading="lazy" title="Weekly &lt;b&gt;signups&lt;/b&gt;"></iframe>'
            '<span class="figure-caption">Weekly &lt;b&gt;signups&lt;/b&gt;</span></span>') in html
    assert '<img class="figure-image" src="/api/item-images/7" alt="The &quot;old&quot; page" loading="lazy">' in html
    # An image from anywhere else shows as its words, and a link to a page opens it.
    assert "example.com" not in html and " x " in html
    assert '<a href="/pages/12" target="_blank" rel="noopener noreferrer">open</a>' in html
    # Other text, such as a draft or a briefing, shows no figures.
    assert "<iframe" not in markdown_html(text) and "<img" not in markdown_html(text)


def test_the_figures_a_put_checks_are_the_ones_that_show() -> None:
    # Every way Markdown writes an image counts, inside a collapsible block too.
    for text in ('![x](page:5 "title")', "![x][r]\n\n[r]: page:5", "![x](<page:5>)", "![a [b] c](page:5)",
                 "<details><summary>More</summary>\n\n![x](page:5)\n\n</details>"):
        assert step_figures(text) == {("page", 5)}, text
        assert 'src="/pages/5/figure?v=gone"' in step_markdown_html(text, {}), text
    assert step_figures("![x](image:7) and ![y](page:5)") == {("image", 7), ("page", 5)}
    # Code shows as code, and an id longer than SQLite holds shows as words.
    for text in ("`![x](page:5)`", "    ![x](page:5)", "![x](page:9223372036854775808)"):
        assert step_figures(text) == set(), text
        assert "<iframe" not in step_markdown_html(text, {}), text
