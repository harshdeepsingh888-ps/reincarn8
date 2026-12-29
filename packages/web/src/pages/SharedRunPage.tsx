import { useMemo, type ReactNode } from "react";
import { Link, useParams } from "react-router";

import { createSharedRunClient, isApiError } from "../api/client";
import { useTraceOutline } from "../api/queries";
import { ErrorState } from "../components/ErrorState";
import { Logo, logoLinkClass, PageHeader } from "../components/PageHeader";
import { ThemeButton } from "../components/ThemeButton";
import { ReadWith, useConnection } from "../connection/ConnectionProvider";
import { LIST_PATH } from "../lib/list-path";
import { tracePageName, usePageTitle } from "../lib/page-title";
import { SITE_URL } from "../lib/site";
import { TraceView } from "./TraceDetailPage";

/** What a shared link opens: one run, for anyone, who may never have heard of Reincarn8. */
export function SharedRunPage() {
  const { token = "" } = useParams();
  const { fetchImpl } = useConnection();
  const client = useMemo(() => createSharedRunClient(window.location.origin, token, fetchImpl), [token, fetchImpl]);
  return (
    <ReadWith value={client}>
      <SharedRun token={token} />
    </ReadWith>
  );
}

function Page({ about, children }: { about?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <PageHeader>
        <Link to={LIST_PATH} className={logoLinkClass}>
          <Logo />
        </Link>
        {about !== undefined && (
          <span className="ml-1 truncate text-[15px] text-gray-600 max-md:sr-only dark:text-gray-400">{about}</span>
        )}
        <div className="ml-auto flex items-center gap-2 sm:gap-3.5">
          <ThemeButton />
          <a href={SITE_URL} target="_blank" rel="noreferrer" className="key">
            <span className="sm:hidden">About</span>
            <span className="max-sm:hidden">What is Reincarn8?</span>
          </a>
        </div>
      </PageHeader>
      <main className="mx-auto w-full max-w-[1600px] flex-1 px-4 py-4">{children}</main>
    </div>
  );
}

function SharedRun({ token }: { token: string }) {
  // The client knows which run it is; the link does not say.
  const outline = useTraceOutline(token);
  const nothing = isApiError(outline.error, "not_found");
  usePageTitle(
    outline.data !== undefined ? tracePageName(outline.data.trace) : !outline.isError ? null : nothing ? "Nothing shared here" : "Could not load this run",
  );
  if (outline.data !== undefined) {
    return (
      <Page about="Someone shared this run of an AI agent with you">
        <TraceView outline={outline.data} shared />
      </Page>
    );
  }
  if (nothing) {
    return (
      <Page>
        <div className="mx-auto flex max-w-xl flex-col gap-3 py-12">
          <h1 className="text-[28px]">Nothing is shared here</h1>
          <p className="text-gray-600 dark:text-gray-400">
            Whoever sent you this link may have stopped sharing the run, or the run is deleted. If a part of the link got lost on the
            way, ask them to send it again.
          </p>
        </div>
      </Page>
    );
  }
  if (outline.isError) {
    return (
      <Page>
        <div className="mx-auto max-w-xl py-8">
          <ErrorState title="Could not load this run" error={outline.error} what="This run" onRetry={() => void outline.refetch()} />
        </div>
      </Page>
    );
  }
  return (
    <Page>
      <p role="status" className="py-12 text-center text-sm text-gray-600 dark:text-gray-400">
        Loading the run…
      </p>
    </Page>
  );
}
