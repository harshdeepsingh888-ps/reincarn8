import { useId } from "react";

/** The five stripes, in order. */
const STRIPES = ["#FDB14F", "#FF8145", "#F7564F", "#C92A70", "#6A35BD"];
/** Where each stripe crosses the cassette. */
const STRIPE_Y = [169, 183, 197, 211, 225];
/** From the page's top down to the cassette's left edge, on a wide screen. */
const BENDS = [
  "M-40 -1500V143A26 26 0 0 0 -14 169H-6",
  "M-54 -1500V143A40 40 0 0 0 -14 183H-6",
  "M-68 -1500V143A54 54 0 0 0 -14 197H-6",
  "M-82 -1500V143A68 68 0 0 0 -14 211H-6",
  "M-96 -1500V143A82 82 0 0 0 -14 225H-6",
];

function Stripes({ className, d }: { className: string; d: (y: number, index: number) => string }) {
  return (
    <g className={className}>
      {STRIPES.map((colour, index) => (
        <path key={colour} stroke={colour} d={d(STRIPE_Y[index] ?? 0, index)} />
      ))}
    </g>
  );
}

function Reel({ x, spin }: { x: number; spin: number }) {
  return (
    <g className="reel" style={{ transform: `rotate(${spin}deg)` }}>
      <circle cx={x} cy="197" r="27" fill="#F1ECFF" />
      <circle cx={x} cy="197" r="18" fill="#1D1140" />
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <rect
          key={angle}
          x={x - 3.5}
          y="180"
          width="7"
          height="10"
          fill="#F1ECFF"
          transform={`rotate(${angle} ${x} 197)`}
        />
      ))}
    </g>
  );
}

export interface CassetteProps {
  /** Handwritten on the label: its title, and two lines under it. */
  lines: readonly [title: string, second: string, third: string];
  /** The third line in red: what went wrong. */
  wrong?: boolean;
  /** Printed under the window: on the left and on the right. */
  print: readonly [left: string, right: string];
  /** How full each reel is, as a share of the window's width. */
  reels?: readonly [left: number, right: number];
  /** The reels' turn, in degrees. */
  spin?: number;
  /** The phoenix's file, and its words where it is not decoration. */
  mark: string;
  markAlt?: string;
  /** The whole picture, for screen readers; without it the cassette is decoration. */
  alt?: string;
}

/** A run as a tape, side A in the light and B in the dark. Its stripes come from the top of the page. */
export function Cassette({ lines, wrong = false, print, reels = [0.86, 0.36], spin = 0, mark, markAlt = "", alt }: CassetteProps) {
  // A page can have two: the window's outline needs a name of its own.
  const windowId = useId();
  return (
    <div className="cass">
      <svg viewBox="0 0 640 408" {...(alt === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": alt })}>
        <rect className="shell" width="640" height="408" rx="16" />
        <rect
          x="5"
          y="5"
          width="630"
          height="398"
          rx="12"
          fill="none"
          stroke="#FFFFFF"
          strokeOpacity=".2"
          strokeWidth="2"
        />
        <path className="shell2" d="M146 408 166 302H474L494 408Z" />
        <rect x="24" y="20" width="592" height="258" rx="8" fill="#FFFFFF" />
        <rect x="38" y="32" width="92" height="92" rx="5" fill="#1D1140" />
        <path d="M146 76H600M146 110H600M146 144H600" stroke="#C9BEE6" strokeWidth="2" />
        <text className="tapeside if-light" x="600" y="67" textAnchor="end">
          A
        </text>
        <text className="tapeside if-dark" x="600" y="67" textAnchor="end">
          B
        </text>
        <text className="hand" x="148" y="68" fontSize="34" fill="#1D1140">
          {lines[0]}
        </text>
        <text className="hand sm" x="148" y="104" fontSize="22" fill="#1D1140">
          {lines[1]}
        </text>
        <text className="hand sm" x="148" y="138" fontSize="22" fill={wrong ? "#C01F3F" : "#1D1140"}>
          {lines[2]}
        </text>
        <Stripes className="stripe lane" d={(y) => `M-900 ${y}H0`} />
        <Stripes className="stripe" d={(y) => `M-7 ${y}H640`} />
        <clipPath id={windowId}>
          <rect x="142" y="154" width="356" height="86" rx="43" />
        </clipPath>
        <g clipPath={`url(#${windowId})`}>
          <rect x="142" y="154" width="356" height="86" fill="#CFC3EA" />
          <circle
            className="pack"
            cx="200"
            cy="197"
            r="100"
            fill="#3A1F2E"
            style={{ transform: `scale(${reels[0]})` }}
          />
          <circle
            className="pack"
            cx="440"
            cy="197"
            r="100"
            fill="#3A1F2E"
            style={{ transform: `scale(${reels[1]})` }}
          />
        </g>
        <rect x="142" y="154" width="356" height="86" rx="43" fill="none" stroke="#1D1140" strokeWidth="6" />
        <Reel x={200} spin={spin} />
        <Reel x={440} spin={spin} />
        <text className="fine" x="40" y="266">
          {print[0]}
        </text>
        <text className="fine" x="600" y="266" textAnchor="end">
          {print[1]}
        </text>
        <g fill="#FFFFFF" fillOpacity=".85">
          <circle cx="212" cy="384" r="9" />
          <circle cx="428" cy="384" r="9" />
          <rect x="262" y="374" width="15" height="15" />
          <rect x="363" y="374" width="15" height="15" />
        </g>
        <g fill="#FFFFFF" fillOpacity=".45">
          <circle cx="28" cy="382" r="8" />
          <circle cx="612" cy="382" r="8" />
          <circle cx="320" cy="328" r="8" />
        </g>
        <g className="screws" strokeWidth="2.5">
          <path d="M23 382H33M28 377V387M607 382H617M612 377V387M315 328H325M320 323V333" />
        </g>
      </svg>
      <svg className="bend" viewBox="0 0 640 408" aria-hidden="true">
        <Stripes className="stripe" d={(_, index) => BENDS[index] ?? ""} />
      </svg>
      <img src={mark} alt={markAlt} width="216" height="216" />
    </div>
  );
}
