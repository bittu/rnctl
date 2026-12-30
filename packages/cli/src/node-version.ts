/** Below this `node:sqlite` does not load, so nothing can run. Supported versions start at 24. */
const LOADABLE = [22, 13] as const;
/** OpenTUI's native renderer needs this. */
const TERMINAL_UI = [26, 4] as const;

function atLeast(version: string, [major, minor]: readonly [number, number]): boolean {
  const [actualMajor = 0, actualMinor = 0] = version.split('.').map(Number);
  return actualMajor > major || (actualMajor === major && actualMinor >= minor);
}

/** What to tell someone whose Node cannot start rnctl at all, or undefined when it can. */
export function unsupportedNodeMessage(version: string): string | undefined {
  if (atLeast(version, LOADABLE)) return undefined;
  return `rnctl needs Node 24 or newer (the terminal dashboard needs 26.4). You are on Node ${version}.`;
}

/** What to tell someone whose Node cannot show the terminal dashboard, or undefined when it can. */
export function terminalUiMessage(version: string): string | undefined {
  if (atLeast(version, TERMINAL_UI)) return undefined;
  return [
    `The terminal dashboard needs Node 26.4 or newer. You are on Node ${version}.`,
    'The web dashboard works on your version:',
    '  npx @rnctl/cli web',
  ].join('\n');
}
