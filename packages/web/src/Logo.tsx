import { useEffect, useId, useState } from 'react';

/** Lowercase letters, each with its splash colour. */
const LETTERS = [
  ['#f472b6', 'M10 66V34M10 50a16 16 0 0 1 16-16'],
  ['#fbbf24', 'M42 66V34M42 50a16 16 0 0 1 32 0v16'],
  ['#4ade80', 'M120 39a16 16 0 1 0 0 22'],
  ['#22d3ee', 'M140 20v30a16 16 0 0 0 16 16M132 34h22'],
  ['#a78bfa', 'M172 18v32a16 16 0 0 0 8 16'],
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
    <svg viewBox="12 2 278 92" className={className} role="img" aria-label="rnctl" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <defs>
        <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="18" y1="8" x2="78" y2="88">
          {LETTERS.map(([color], index) => <stop key={color} offset={index / 4} stopColor={color} />)}
        </linearGradient>
      </defs>
      <g strokeWidth="6.5">
        {animate && <g className="logo-mark-plain stroke-inktext">{phone}</g>}
        <g className={animate ? 'logo-mark-colour' : undefined} stroke={`url(#${gradient})`}>{phone}</g>
      </g>
      <g transform="translate(96)" className="stroke-inktext" strokeWidth="9">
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
      <Logo animate className="w-[30rem] max-w-[80vw] overflow-visible" />
    </div>
  );
}
