import { describe, expect, it } from 'vitest';
import { terminalUiMessage, unsupportedNodeMessage } from './node-version.js';

describe('Node version checks', () => {
  it('stops only the versions that cannot load rnctl', () => {
    expect(unsupportedNodeMessage('20.19.2')).toContain('Node 24 or newer');
    expect(unsupportedNodeMessage('22.12.0')).toBeDefined();
    expect(unsupportedNodeMessage('22.13.0')).toBeUndefined();
    expect(unsupportedNodeMessage('24.24.0')).toBeUndefined();
  });

  it('points older Node from the terminal dashboard to the web one', () => {
    expect(terminalUiMessage('24.24.0')).toContain('rnctl/cli web');
    expect(terminalUiMessage('26.3.0')).toBeDefined();
    expect(terminalUiMessage('26.4.0')).toBeUndefined();
    expect(terminalUiMessage('27.0.0')).toBeUndefined();
  });
});
