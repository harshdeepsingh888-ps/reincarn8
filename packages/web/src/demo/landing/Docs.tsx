import type { ReactNode } from "react";

import { DOC_GROUPS, DOC_PAGES, docAddress, type DocPage } from "../docs-list";
import type { Doc, Section } from "./docs-markdown";
import { Footer } from "./Site";

/*
 * The docs' pages. They are rendered once, when the site is built, and only
 * their header comes to life in the browser (docs-main.tsx), so nothing here
 * can have state.
 */

function Sections({ sections }: { sections: Section[] }) {
  return (
    <ul>
      {sections.map(({ id, title }) => (
        <li key={id}>
          <a href={`#${id}`}>{title}</a>
        </li>
      ))}
    </ul>
  );
}

/** Every page of the docs, with the sections of the one that is open. */
function Shelf({ base, page, sections }: { base: string; page: DocPage; sections: Section[] }) {
  return (
    <nav className="shelf" aria-label="All docs">
      {DOC_GROUPS.map((group) => (
        <div key={group.name}>
          <p>{group.name}</p>
          <ul>
            {group.pages.map((other) => (
              <li key={other.slug}>
                <a href={docAddress(base, other)} aria-current={other === page ? "page" : undefined}>
                  {other.name}
                </a>
                {other === page && sections.length > 0 && <Sections sections={sections} />}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function Frame({ base, children }: { base: string; children: ReactNode }) {
  return (
    <>
      {children}
      <Footer base={base} page="docs" />
    </>
  );
}

/** One page of the docs, without the header. */
export function DocArticle({ base, page, doc }: { base: string; page: DocPage; doc: Doc }) {
  const next = DOC_PAGES[DOC_PAGES.indexOf(page) + 1];
  return (
    <Frame base={base}>
      <div className="wrap reader">
        <Shelf base={base} page={page} sections={doc.sections} />
        <main>
          <p className="up">
            <a className="key" href={`${base}docs`}>
              ← All docs
            </a>
          </p>
          <h1>{doc.title}</h1>
          {doc.sections.length > 0 && (
            <details className="onpage">
              <summary>On this page</summary>
              <Sections sections={doc.sections} />
            </details>
          )}
          {/* The repository's own Markdown, with any HTML in it escaped (docs-markdown.ts). */}
          <div className="doc" dangerouslySetInnerHTML={{ __html: doc.html }} />
          {next !== undefined && (
            <p className="next">
              <a className="key" href={docAddress(base, next)}>
                Next: {next.name} →
              </a>
            </p>
          )}
        </main>
      </div>
    </Frame>
  );
}

/** The list of all docs, without the header. */
export function DocsIndex({ base }: { base: string }) {
  return (
    <Frame base={base}>
      <main className="wrap library">
        <div className="lead">
          <h1>Docs</h1>
          <p className="side">
            Nothing running yet? <a href={`${base}setup`}>Set it up</a> first: three steps to your first recorded run.
          </p>
        </div>
        {DOC_GROUPS.map((group) => (
          <section key={group.name}>
            <h2>{group.name}</h2>
            <ul>
              {group.pages.map((page) => (
                <li key={page.slug}>
                  <a href={docAddress(base, page)}>{page.name}</a>
                  <span>{page.about}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </main>
    </Frame>
  );
}
