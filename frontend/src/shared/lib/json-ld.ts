/**
 * Structured data for a `<script type="application/ld+json">` element.
 *
 * The HTML parser ends the element at the first "</script", whatever the JSON
 * means, so text such as a product name could otherwise close it and inject
 * markup into the page. Every "<" is written as its JSON unicode escape
 * (backslash, "u003c") instead: search engines read the same value, and the
 * HTML parser never sees a tag. In source that escape must be written with a
 * doubled backslash; with a single one it is just "<" again.
 */
export function jsonLdHtml(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
