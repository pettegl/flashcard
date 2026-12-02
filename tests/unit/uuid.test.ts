import { uuidv4 } from '../../src/telemetry/uuid';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function nodeRandom(): (array: Uint8Array) => Uint8Array {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { randomFillSync } = require('node:crypto') as typeof import('node:crypto');
  return (array) => randomFillSync(array);
}

describe('UT-28 UUID v4', () => {
  it('uses crypto.randomUUID when present', () => {
    const randomUUID = jest.fn(() => '3b241101-e2bb-4255-8caf-4136c566a962');
    const getRandomValues = jest.fn();
    expect(uuidv4({ randomUUID, getRandomValues } as never)).toBe('3b241101-e2bb-4255-8caf-4136c566a962');
    expect(getRandomValues).not.toHaveBeenCalled();
  });

  it('falls back to getRandomValues with RFC 4122 version and variant bits', () => {
    const source = { getRandomValues: nodeRandom() } as never;
    const ids = Array.from({ length: 1000 }, () => uuidv4(source));
    ids.forEach((id) => expect(id).toMatch(V4));
    expect(new Set(ids).size).toBe(1000);
  });

  it('sets the bits even when every random byte is 0x00 or 0xff', () => {
    const fill = (byte: number) => ({ getRandomValues: (a: Uint8Array) => a.fill(byte) }) as never;
    expect(uuidv4(fill(0x00))).toBe('00000000-0000-4000-8000-000000000000');
    expect(uuidv4(fill(0xff))).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  });

  it('with randomUUID (default crypto in the test runtime): 1000 unique v4 ids', () => {
    const ids = Array.from({ length: 1000 }, () => uuidv4());
    ids.forEach((id) => expect(id).toMatch(V4));
    expect(new Set(ids).size).toBe(1000);
  });
});
