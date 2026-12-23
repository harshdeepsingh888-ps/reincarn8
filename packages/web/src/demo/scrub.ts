/**
 * What must never be in the demo's recorded runs: keys, local paths,
 * addresses of machines other than the demo's, emails. The recorder fails
 * on any finding (scripts/record-demo.ts).
 */
export interface ScrubFinding {
  kind: string;
  match: string;
}

const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["API key", /\b(?:at|r8)_[A-Za-z0-9_-]{16,}/g],
  ["API key", /\bsk-[A-Za-z0-9_-]{16,}/g],
  ["API key", /\bBearer\s+[A-Za-z0-9._-]{16,}/g],
  // C:\ or C:/ (also as JSON escapes it: C:\\).
  ["Windows path", /(?<![A-Za-z0-9])[A-Za-z]:(?:\\\\|\\|\/)[A-Za-z0-9_.-]/g],
  ["home path", /\/(?:home|Users|root|runner|var\/folders|private\/var)\//g],
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
];

const URL_HOST = /\b[a-z][a-z0-9+.-]*:\/\/([A-Za-z0-9.-]+)/g;

/** Every finding in `text`; hosts in `allowedHosts` (and localhost) are fine. */
export function scrubFindings(text: string, allowedHosts: Iterable<string> = []): ScrubFinding[] {
  const findings: ScrubFinding[] = [];
  for (const [kind, pattern] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      findings.push({ kind, match: match[0] });
    }
  }
  const allowed = new Set(["localhost", "127.0.0.1", ...allowedHosts]);
  for (const match of text.matchAll(URL_HOST)) {
    const host = (match[1] as string).toLowerCase();
    if (!allowed.has(host)) {
      findings.push({ kind: "host", match: match[0] });
    }
  }
  return findings;
}
