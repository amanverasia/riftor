import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownContent } from "./MarkdownContent.tsx";

/** The markup without classes, icons and wrappers, which these tests aren't about. */
function render(text: string): string {
  return renderToStaticMarkup(<MarkdownContent text={text} />)
    .replace(/<svg.*?<\/svg>/g, "")
    .replace(/ (class|target|rel|type)="[^"]*"/g, "")
    .replace(/<\/?(div|button|span)>/g, "");
}

describe("MarkdownContent", () => {
  test("a code block doesn't depend on the kind of line break, and keeps its own", () => {
    expect(render("Before\n```js\n1 + 2\n3\n```\nAfter")).toBe("<p>Before</p>jsCopy<pre><code>1 + 2\n3</code></pre><p>After</p>");
    expect(render("Before\r\n```js\r\n1 + 2\r\n3\r\n```\r\nAfter")).toBe(
      "<p>Before</p>jsCopy<pre><code>1 + 2\r\n3</code></pre><p>After</p>",
    );
  });

  test("text with CRLF line breaks has the same structure", () => {
    const text = "# Title\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n> quote";
    expect(render(text.replaceAll("\n", "\r\n"))).toBe(render(text));
  });

  test("a link keeps parentheses in pairs in its URL", () => {
    const link = (url: string) => `<a href="${url}">Example</a>`;
    for (const url of [
      "https://example.org/plain?a=1#b",
      "https://example.org/a_(b)",
      "https://example.org/a_(b)/c_(d)",
      "https://example.org/a_(b_(c))",
    ]) {
      expect(render(`([Example](${url})).`)).toBe(`<p>(${link(url)}).</p>`);
    }
    // Only web addresses become links.
    expect(render("[Example](javascript:alert(1))")).toBe("<p>[Example](javascript:alert(1))</p>");
  });

  test("a numbered list starts at its own number", () => {
    expect(render("4. Four\n5. Five")).toBe('<ol start="4"><li>Four</li><li>Five</li></ol>');
    expect(render("1. One\n\n2. Two")).toBe('<ol start="1"><li>One</li></ol><ol start="2"><li>Two</li></ol>');
  });

  test("an escaped pipe stays in its table cell", () => {
    const table = (row: string) => render(`| A | B |\n|---|---|\n${row}`);
    const cells = (a: string, b: string) =>
      `<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>${a}</td><td>${b}</td></tr></tbody></table>`;
    expect(table("| one | two |")).toBe(cells("one", "two"));
    expect(table("| one \\| two | three |")).toBe(cells("one | two", "three"));
    expect(table("| `a \\| b` | ends with \\| |")).toBe(cells("<code>a | b</code>", "ends with |"));
  });

  test("code, bold and italic text", () => {
    expect(render("Use `a*b*c`, **bold** and *italic*.")).toBe(
      "<p>Use <code>a*b*c</code>, <strong>bold</strong> and <em>italic</em>.</p>",
    );
  });
});
