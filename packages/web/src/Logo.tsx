import { useEffect, useId, useState } from 'react';

/** The terminal's rounded box-drawing letters as paths, each with its splash colour. */
const LETTERS = [
  ['#f472b6', 'M10 10Q5 10 5 15V20M10 10h10M20 10Q25 10 25 15V20M5 20v20M5 30h5M10 30h10M15 30v10M25 20V25Q25 30 20 30M5 40v10M15 40V45Q15 50 20 50M20 50h5'],
  ['#fbbf24', 'M50 10Q45 10 45 15V20M50 10h10M60 10Q65 10 65 15V20M45 20v20M65 20v20M45 40v10M65 40v10'],
  ['#4ade80', 'M90 10Q85 10 85 15V20M90 10h10M100 10h5M85 20v20M85 40V45Q85 50 90 50M90 50h10M100 50h5'],
  ['#22d3ee', 'M125 10h5M130 10h10M135 10v10M140 10h5M135 20v20M135 40v10'],
  ['#a78bfa', 'M165 10v10M165 20v20M165 40V45Q165 50 170 50M170 50h10M180 50h5'],
] as const;

export function Logo({ className, animate = false }: { className?: string; animate?: boolean }) {
  const gradient = `logo${useId().replace(/\W/g, '')}`;
  const phone = (
    <>
      <path d="M26 8h44a8 8 0 0 1 8 8v64a8 8 0 0 1-8 8H26a8 8 0 0 1-8-8V16a8 8 0 0 1 8-8ZM40 18h16" />
      <path d="M34 38l12 11-12 11M50 62h13" />
    </>
  );
  return (
    <svg viewBox="0 0 268 60" className={className} role="img" aria-label="rnctl" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <defs>
        <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="18" y1="8" x2="78" y2="88">
          {LETTERS.map(([color], index) => <stop key={color} offset={index / 4} stopColor={color} />)}
        </linearGradient>
      </defs>
      <g transform="translate(-8 3.6) scale(.55)" strokeWidth="6.5">
        {animate && <g className="logo-mark-plain stroke-inktext">{phone}</g>}
        <g className={animate ? 'logo-mark-colour' : undefined} stroke={`url(#${gradient})`}>{phone}</g>
      </g>
      <g transform="translate(70)" className="stroke-inktext" strokeWidth="4.5">
        {LETTERS.map(([color, d], index) => (
          <path key={d} d={d} className={animate ? 'logo-letter' : undefined}
            style={animate ? { '--splash': color, animationDelay: `${index * 0.12}s, 1.3s` } as React.CSSProperties : undefined} />
        ))}
      </g>
    </svg>
  );
}

const SEEN = 'rnctl.splash';

/** Plays once per tab while the dashboard loads underneath; any key or click skips it. */
export function Splash() {
  const [open, setOpen] = useState(() => !sessionStorage.getItem(SEEN) && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    if (!open) return undefined;
    const close = (): void => { sessionStorage.setItem(SEEN, '1'); setOpen(false); };
    const timer = window.setTimeout(close, 2100);
    window.addEventListener('keydown', close);
    return () => { window.clearTimeout(timer); window.removeEventListener('keydown', close); };
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink" aria-hidden="true"
      onClick={() => { sessionStorage.setItem(SEEN, '1'); setOpen(false); }}>
      <Logo animate className="w-[28rem] max-w-[80vw] overflow-visible" />
    </div>
  );
}
