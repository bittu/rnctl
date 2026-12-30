import { createElement, useKeyboard } from '@opentui/react';
import { useEffect, useState, type ReactNode } from 'react';

const ART = ['╭─╮ ╭─╮ ╭─╴ ╶┬╴ ╷  ', '├┬╯ │ │ │    │  │  ', '╵╰╴ ╵ ╵ ╰─╴  ╵  ╰─╴'];
const PHONE = ['╭───╮', '│ ›_│', '╰───╯'];
const COLORS = ['#f472b6', '#fbbf24', '#4ade80', '#22d3ee', '#a78bfa'];
const INK = '#f1f5f9';
const DROP = 24;
const LAST = DROP + 8;

/** Skipped where it cannot look right, or when the developer turns it off. */
export function splashEnabled(env: NodeJS.ProcessEnv, columns = 80, rows = 24): boolean {
  return !env.RNCTL_NO_SPLASH && !env.NO_COLOR && columns >= 30 && rows >= 8;
}

/** Letters drop in one colour each, then settle to white as the phone takes the colours. Any key skips. */
export function Splash({ background, onDone }: { background: string; onDone: () => void }): ReactNode {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (step > LAST + 8) { onDone(); return undefined; }
    const timer = setTimeout(() => setStep(step + 1), 40);
    return () => clearTimeout(timer);
  }, [step, onDone]);
  useKeyboard(onDone);

  const row = (line: string, y: number): ReactNode => createElement(
    'box',
    { key: y, flexDirection: 'row', height: 1, flexShrink: 0 },
    ...[...PHONE[y]!].map((cell, x) => createElement('text', { key: `phone-${x}`, fg: step < LAST ? INK : COLORS[x] }, cell)),
    createElement('text', { key: 'gap' }, '  '),
    ...COLORS.map((color, letter) => {
      const start = letter * 4;
      const cells = [...line.slice(start, letter === 4 ? undefined : start + 4)];
      return createElement('text', { key: letter, fg: step < LAST ? color : INK },
        cells.map((cell, x) => (y <= (step - start - x) / 2 || step >= DROP ? cell : ' ')).join(''));
    }),
  );

  return createElement(
    'box',
    { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', zIndex: 100, backgroundColor: background, flexDirection: 'column', alignItems: 'center', justifyContent: 'center' },
    ...ART.map(row),
    createElement('text', { key: 'tagline', fg: '#22d3ee', marginTop: 1 }, 'react native mission control'),
  );
}
