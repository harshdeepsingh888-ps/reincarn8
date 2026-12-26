import { Marked, Renderer, type Tokens } from "marked";

import { REPO_URL } from "../../lib/repo";
import { docAddress, docPage, type DocPage } from "../docs-list";

/*
 * The repository's Markdown as the site's HTML. It runs when the site is
 * built (scripts/finish-demo.ts) and in tests: no page loads it.
 */

export interface Section {
  id: string;
  title: string;
}

export interface Doc {
  /** The file's first heading. */
  title: string;
  /** Its second-level headings. */
  sections: Section[];
  /** All that comes after the first heading. */
  html: string;
}

const LANGUAGES: Record<string, string> = {
  bash: "Terminal",
  js: "JavaScript",
  json: "JSON",
  nginx: "nginx",
  powershell: "PowerShell",
  python: "Python",
  sh: "Terminal",
  ts: "TypeScript",
  yaml: "YAML",
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The anchor GitHub gives a heading, which the docs' links use. */
function anchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * Where a link of a file goes on the site: to the page made from the file it
 * names, or, for the source code, to GitHub. The repository itself is the
 * site's first page, and what its README says about setting Reincarn8 up is
 * the setup page. Links elsewhere stay as they are.
 */
export function siteLink(href: string, from: string, base: string): { href: string; page?: DocPage } {
  if (href.startsWith("#")) {
    return { href };
  }
  if (href === REPO_URL) {
    return { href: base };
  }
  if (href.startsWith(`${REPO_URL}#`)) {
    return { href: `${base}setup` };
  }
  // The packages' READMEs name the repository's files by their whole address.
  const inRepo = href.startsWith(`${REPO_URL}/`)
    ? (/^\/(?:blob|tree)\/[^/]+(\/.*)$/.exec(href.slice(REPO_URL.length))?.[1] ?? href)
    : href;
  if (/^[a-z][a-z\d+.-]*:/i.test(inRepo)) {
    return { href };
  }
  const { pathname, hash } = new URL(inRepo, `http://repo/${from}`);
  const file = pathname.slice(1).replace(/\/$/, "");
  const page = docPage(file) ?? docPage(`${file}/README.md`);
  if (page !== undefined) {
    return { href: docAddress(base, page) + hash, page };
  }
  return { href: file === "README.md" ? `${base}setup` : `${REPO_URL}/blob/master/${file}${hash}` };
}

class SiteRenderer extends Renderer {
  readonly sections: Section[] = [];
  title = "";
  private readonly used = new Map<string, number>();

  constructor(
    private readonly file: string,
    private readonly base: string,
  ) {
    super();
  }

  override heading({ tokens, depth }: Tokens.Heading): string {
    const text = this.parser.parseInline(tokens, this.parser.textRenderer);
    const name = anchor(text);
    // A second heading of the same name is name-1, as on GitHub.
    const before = this.used.get(name) ?? 0;
    this.used.set(name, before + 1);
    const id = before === 0 ? name : `${name}-${before}`;
    if (depth === 1 && this.title === "") {
      this.title = text;
      return "";
    }
    if (depth === 2) {
      this.sections.push({ id, title: text });
    }
    return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
  }

  /** Where the docs call a page by its file's name, the site calls it by the page's. */
  override link({ href, title, text, tokens }: Tokens.Link): string {
    const about = title ? ` title="${escapeHtml(title)}"` : "";
    const { href: address, page } = siteLink(href, this.file, this.base);
    const isFileName = /^`?(?:[\w.-]+\/)*[A-Z_]+\.md`?$/.test(text);
    const name = page !== undefined && isFileName ? escapeHtml(page.name) : this.parser.parseInline(tokens);
    return `<a href="${escapeHtml(address)}"${about}>${name}</a>`;
  }

  override code({ text, lang }: Tokens.Code): string {
    const language = LANGUAGES[lang ?? ""];
    // No language, or "text": what something prints, or a drawing. Not to copy, so not on tape.
    if (language === undefined) {
      return `<pre class="prints" tabindex="0">${escapeHtml(text)}</pre>\n`;
    }
    return (
      `<div class="code"><div class="where"><span>${language}</span>` +
      `<button type="button" class="key needs-js" data-copy aria-label="Copy the ${language} sample">Copy</button>` +
      `<span class="unseen" role="status"></span></div>` +
      `<pre tabindex="0" aria-label="${language} sample">${escapeHtml(text)}</pre></div>\n`
    );
  }

  /** A long name may break after a dot, a slash, an underscore or a bracket, or before a capital: a narrow column needs that. */
  override codespan({ text }: Tokens.Codespan): string {
    const parts = text.split(/(?<=\S[(/._,])(?=[^\s()/._,])|(?<=[a-z\d])(?=[A-Z])/);
    return `<code>${parts.map(escapeHtml).join("<wbr>")}</code>`;
  }

  /** A wide table scrolls by itself, so the page never does. */
  override table(token: Tokens.Table): string {
    return `<div class="scroll" tabindex="0" role="region" aria-label="Table">${super.table(token)}</div>\n`;
  }

  /** The docs have no HTML of their own: what looks like a tag is text. */
  override html({ text }: Tokens.HTML | Tokens.Tag): string {
    return escapeHtml(text);
  }
}

/** A Markdown file of the repository, for a site served at `base`. */
export function renderDoc(markdown: string, file: string, base: string): Doc {
  const renderer = new SiteRenderer(file, base);
  const html = new Marked().parse(markdown, { renderer, async: false });
  return { title: renderer.title, sections: renderer.sections, html };
}
