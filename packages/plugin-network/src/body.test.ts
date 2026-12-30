import { describe, expect, it } from 'vitest';
import { readableBody } from './index.js';

const encoded = (value: Uint8Array | string) => ({ body: Buffer.from(value).toString('base64'), base64Encoded: true });

describe('readableBody', () => {
  it('decodes base64 text and leaves binary alone', () => {
    expect(readableBody(encoded('{"name":"rnctl ✓"}'))).toEqual({ body: '{"name":"rnctl ✓"}', base64Encoded: false });
    const png = encoded(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    expect(readableBody(png)).toBe(png);
  });
});
