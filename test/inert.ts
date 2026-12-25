// Checks that text sent to GitHub holds nothing active outside code, by
// rendering it with a real CommonMark parser (markdown-it, with raw HTML and
// URL autolinks on, as GitHub has them) instead of re-reading the restricted
// Markdown of src/github/model-text.ts. Written for the tests only.
import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: true, linkify: true });

const BLOCKS = new Set([
  "paragraph_open", "paragraph_close", "heading_open", "heading_close", "bullet_list_open", "bullet_list_close",
  "ordered_list_open", "ordered_list_close", "list_item_open", "list_item_close", "blockquote_open",
  "blockquote_close", "table_open", "table_close", "thead_open", "thead_close", "tbody_open", "tbody_close",
  "tr_open", "tr_close", "th_open", "th_close", "td_open", "td_close", "hr", "code_block", "fence", "inline",
]);
const INLINE = new Set([
  "text", "softbreak", "hardbreak", "code_inline", "em_open", "em_close", "strong_open", "strong_close",
  "s_open", "s_close", "link_open", "link_close",
]);
/** Fence labels GitHub renders as something else than code, and their aliases. */
const RENDERED = /^(suggestion|math|mermaid|geojson|topojson|stl|stla|asciistl)$/;

/**
 * Structure the caller built itself and allows: links with these exact URLs,
 * HTML blocks with this exact text. Model text must never produce either, so
 * the checks of a model text part pass nothing.
 */
export interface Allowed {
  links?: string[];
  html?: string[];
}

/**
 * What GitHub could act on in `markdown`, outside code. GitHub mentions and
 * links in text nodes of the rendered HTML: adjacent text tokens form one
 * node, any element (emphasis, code, link) ends it.
 */
export function problems(markdown: string, allowed: Allowed = {}): string[] {
  const found: string[] = [];
  const nodes: string[] = [];
  for (const token of md.parse(markdown, {})) {
    const ours = token.type === "html_block" && (allowed.html ?? []).includes(token.content.trim());
    if (!BLOCKS.has(token.type) && !ours) found.push(`block ${token.type}`);
    if (token.type === "fence") {
      const label = token.info.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
      if (RENDERED.test(label)) found.push(`fence label ${JSON.stringify(token.info)}`);
    }
    if (token.type !== "inline") continue;
    let node = "";
    let link = false;
    let built = false;
    const children = token.children ?? [];
    children.forEach((child, i) => {
      if (!INLINE.has(child.type)) found.push(`inline ${child.type} ${JSON.stringify(child.content)}`);
      // The text of a link we built is code only.
      if (built && child.type !== "code_inline" && child.type !== "link_close") {
        found.push(`${child.type} in a built link ${JSON.stringify(child.content)}`);
      }
      if (child.type === "text" || child.type === "softbreak" || child.type === "hardbreak") {
        node += child.type === "text" ? child.content : "\n";
        return;
      }
      if (child.type === "code_inline" && /\$$/.test(children[i - 1]?.content ?? "")) {
        found.push("code span after $, read as math");
      }
      // GitHub reads no mention in the text of a link.
      if (node && !link) nodes.push(node);
      node = "";
      if (child.type === "link_open") {
        const href = String(child.attrGet("href") ?? "");
        built = (allowed.links ?? []).includes(href);
        if (!href.startsWith("mailto:") && !built) found.push(`link ${href}`);
        link = true;
      }
      if (child.type === "link_close") link = built = false;
    });
    if (node) nodes.push(node);
  }
  for (const node of nodes) {
    const show = JSON.stringify(node);
    // A mention after anything but a letter or digit: GitHub's \W counts _ as
    // a word character, but emphasis can remove the _ first.
    if (/(^|[^a-z0-9])[@\uff20\ufe6b][a-z0-9]/im.test(node)) found.push(`mention ${show}`);
    // GitHub may link a commit SHA or an email first, and then read the rest.
    if (/(^|[^a-z0-9])[0-9a-f]{7,40}[@\uff20\ufe6b][a-z0-9]/im.test(node)) found.push(`mention after SHA ${show}`);
    if (/[@\uff20\ufe6b][\w.+-]*[a-z0-9][@\uff20\ufe6b][a-z0-9]/i.test(node)) found.push(`mention after email ${show}`);
    if (/#\d/.test(node)) found.push(`reference ${show}`);
    if (/(^|[^a-z0-9])gh-\d/im.test(node)) found.push(`GH reference ${show}`);
    if (/:\/\/|www\.|github\.com\//i.test(node)) found.push(`URL ${show}`);
  }
  return found;
}

export function expectInert(markdown: string, allowed: Allowed = {}): void {
  const found = problems(markdown, allowed);
  if (found.length) throw new Error(`${JSON.stringify(markdown)}: ${found.join("; ")}`);
}
