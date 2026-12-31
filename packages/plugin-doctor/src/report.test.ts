import { describe, expect, it } from 'vitest';
import { report } from './index.js';

describe('doctor report', () => {
  it('hides the home folder and the owner of port 8081', () => {
    const text = report('/nowhere', [
      { name: 'android SDK', ok: true, detail: '/Users/sam/Library/Android/sdk' },
      { name: 'port 8081', ok: false, detail: 'node 123 sam TCP *:8081' },
    ], '1.0.0', '/Users/sam');
    expect(text).toContain('~/Library/Android/sdk');
    expect(text).toContain('port 8081: in use by another process');
    expect(text).not.toContain('sam');
  });
});
