import { createEmitter, ENVELOPE_MAX_BYTES, jsonSafe, utf8Length, type Collection } from '../../src/telemetry/crEvent';

const NOW = new Date('2026-12-01T17:30:00.123Z');

function setup(overrides: { inContainer?: boolean; postMessage?: (message: string) => void } = {}) {
  const postMessage = jest.fn(overrides.postMessage ?? (() => undefined));
  let n = 0;
  const emit = createEmitter({
    userId: 'test-user',
    inContainer: overrides.inContainer ?? true,
    bridge: () => ({ postMessage }),
    now: () => NOW,
    uuid: () => `uuid-${++n}`,
  });
  const sent = () => postMessage.mock.calls.map(([message]) => JSON.parse(message) as { type: string; payload: Record<string, unknown> });
  return { emit, postMessage, sent };
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('UT-27 emit inside the container', () => {
  it('posts one JSON string envelope with exactly the CR§6.2 fields for user_sessions_data', () => {
    const { emit, postMessage, sent } = setup();
    emit('user_sessions_data', { type: 'session_started', lang: 'english', deck: 'animals' });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(typeof postMessage.mock.calls[0][0]).toBe('string');
    const [message] = sent();
    expect(message.type).toBe('cr_event');
    expect(message.payload).toEqual({
      payload_id: 'uuid-1',
      cr_user_id: 'test-user',
      sub_app_id: 'flashcard',
      payload_version: 1,
      collection: 'user_sessions_data',
      timestamp: '2026-12-01T17:30:00.123Z',
      data: { type: 'session_started', lang: 'english', deck: 'animals' },
    });
    expect(Object.keys(message)).toEqual(['type', 'payload']);
  });

  it('adds options only on summary_data, giving all 8 fields', () => {
    const { emit, sent } = setup();
    emit('summary_data', { sessions: 1 }, { sessions: 'add' });
    const { payload } = sent()[0];
    expect(Object.keys(payload).sort()).toEqual(
      ['collection', 'cr_user_id', 'data', 'options', 'payload_id', 'payload_version', 'sub_app_id', 'timestamp'].sort(),
    );
    expect(payload.options).toEqual({ sessions: 'add' });
  });

  it('uses a fresh payload_id and an ISO-8601 UTC timestamp with the real defaults', () => {
    const postMessage = jest.fn();
    const emit = createEmitter({ userId: '', inContainer: true, bridge: () => ({ postMessage }) });
    emit('user_sessions_data', { type: 'a' });
    emit('user_sessions_data', { type: 'b' });
    const payloads = postMessage.mock.calls.map(([m]) => (JSON.parse(m as string) as { payload: Record<string, string> }).payload);
    expect(payloads[0].payload_id).not.toBe(payloads[1].payload_id);
    expect(payloads[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(payloads[0].cr_user_id).toBe('');
  });

  it('reads window.ReactNativeWebView by default', () => {
    const postMessage = jest.fn();
    window.ReactNativeWebView = { postMessage };
    try {
      createEmitter({ userId: 'u', inContainer: true })('user_sessions_data', { type: 'x' });
      expect(postMessage).toHaveBeenCalledTimes(1);
    } finally {
      delete window.ReactNativeWebView;
    }
  });
});

describe('UT-31 emit guards', () => {
  it('drops an unknown collection with a warning', () => {
    const { emit, postMessage } = setup();
    emit('events' as Collection, { type: 'x' });
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[flashcard] cr_event dropped: unknown collection'));
  });

  it('never sends options on user_sessions_data', () => {
    const { emit, sent } = setup();
    emit('user_sessions_data', { type: 'x' }, { type: 'replace' });
    expect(sent()[0].payload).not.toHaveProperty('options');
  });

  it('drops a message larger than ENVELOPE_MAX_BYTES with a warning, and sends one at the limit', () => {
    const { emit, postMessage } = setup();
    emit('user_sessions_data', { type: 'x', blob: 'é'.repeat(ENVELOPE_MAX_BYTES / 2) });
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`exceeds ${ENVELOPE_MAX_BYTES}`));

    const empty = setup();
    empty.emit('user_sessions_data', { type: 'x', blob: '' });
    const base = utf8Length(empty.postMessage.mock.calls[0][0]);
    const atLimit = setup();
    atLimit.emit('user_sessions_data', { type: 'x', blob: 'a'.repeat(ENVELOPE_MAX_BYTES - base) });
    expect(atLimit.postMessage).toHaveBeenCalledTimes(1);
    expect(utf8Length(atLimit.postMessage.mock.calls[0][0])).toBe(ENVELOPE_MAX_BYTES);
  });

  it('swallows a throwing postMessage (and a throwing clock) with a warning', () => {
    const { emit } = setup({
      postMessage: () => {
        throw new Error('bridge down');
      },
    });
    expect(() => emit('user_sessions_data', { type: 'x' })).not.toThrow();
    const throwingClock = createEmitter({
      userId: '',
      inContainer: true,
      bridge: () => ({ postMessage: jest.fn() }),
      now: () => {
        throw new Error('clock');
      },
    });
    expect(() => throwingClock('summary_data', {})).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('makes no call outside the container', () => {
    const { emit, postMessage } = setup({ inContainer: false });
    emit('user_sessions_data', { type: 'x' });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('is a no-op when the bridge disappears after boot', () => {
    const emit = createEmitter({ userId: '', inContainer: true, bridge: () => undefined });
    expect(() => emit('user_sessions_data', { type: 'x' })).not.toThrow();
  });

  it('sanitizes non-JSON-safe values in data', () => {
    const { emit, sent } = setup();
    const cyclic: Record<string, unknown> = { ok: 1 };
    cyclic.self = cyclic;
    emit('user_sessions_data', {
      type: 'x',
      a: undefined,
      b: NaN,
      c: Infinity,
      d: () => 1,
      e: [1, NaN, 'two', undefined],
      f: cyclic,
      g: null,
      h: false,
    });
    expect(sent()[0].payload.data).toEqual({ type: 'x', e: [1, 'two'], f: { ok: 1 }, g: null, h: false });
  });
});

describe('jsonSafe / utf8Length', () => {
  it('returns undefined for unserializable roots and keeps shared (non-cyclic) references', () => {
    expect(jsonSafe(undefined)).toBeUndefined();
    expect(jsonSafe(-Infinity)).toBeUndefined();
    expect(jsonSafe(Symbol('s'))).toBeUndefined();
    expect(jsonSafe(BigInt(10))).toBeUndefined();
    const shared = { n: 1 };
    expect(jsonSafe({ a: shared, b: shared })).toEqual({ a: { n: 1 }, b: { n: 1 } });
  });

  it('counts UTF-8 bytes', () => {
    expect(utf8Length('abc')).toBe(3);
    expect(utf8Length('Caimán')).toBe(7);
    expect(utf8Length('€')).toBe(3);
    expect(utf8Length('😀')).toBe(4);
    expect(utf8Length('\ud83d')).toBe(3);
    expect(utf8Length('\ud83dx')).toBe(4);
  });
});
