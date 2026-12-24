import type { ReactNode } from "react";

import type { SpanOutlineNode, TraceOutline } from "../api/types";

/**
 * Where the demo build adds to the viewer's pages, or leaves something out:
 * it swaps this module for src/demo/DemoExtras.tsx (see vite.config.ts).
 * Here nothing is added.
 */

/** Whether runs come from a server, which can have new ones: Live and Refresh. */
export const HAS_SERVER: boolean = true;

/** Whether a trace's list of replays is open before anyone opens it. */
export function replaysStartOpen(): boolean {
  return false;
}

export interface TraceGuideProps {
  outline: TraceOutline;
  /** Selects a span and brings its details into view. */
  onOpenSpan(spanId: string): void;
  /** Opens "Replay from here" for a span. */
  onReplayFrom(spanId: string): void;
}

/** Under a trace's name: what to try on it. */
export function TraceGuide(_props: TraceGuideProps): ReactNode {
  return null;
}

export interface RecordedReplayProps {
  traceId: string;
  /** The span the replay dialog is for. */
  span: SpanOutlineNode;
}

/** In the replay dialog: a replay of this trace that is already recorded. */
export function RecordedReplay(_props: RecordedReplayProps): ReactNode {
  return null;
}
