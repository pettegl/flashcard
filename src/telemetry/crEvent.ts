import { IN_CONTAINER } from '../platform/env';
import { uuidv4 } from './uuid';

// FR-24: the `cr_event` bridge (CR§6). Fire-and-forget: synchronous, no queue or retry, never throws.
export const SUB_APP_ID = 'flashcard';
export const ENVELOPE_MAX_BYTES = 65536;
export const COLLECTIONS = ['user_sessions_data', 'summary_data'] as const;

export type Collection = (typeof COLLECTIONS)[number];
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type EventData = Record<string, unknown>;
export type SummaryOptions = Record<string, 'add' | 'replace'>;
export type Emit = (collection: Collection, data: EventData, options?: SummaryOptions) => void;

export interface EmitterDeps {
  /** `cr_user_id` from the launch URL (FR-03); `""` when absent. */
  userId: string;
  /** Evaluated once at boot (FR-04); nothing is posted when false. */
  inContainer?: boolean;
  bridge?: () => Window['ReactNativeWebView'];
  now?: () => Date;
  uuid?: () => string;
}

export function createEmitter({
  userId,
  inContainer = IN_CONTAINER,
  bridge = () => window.ReactNativeWebView,
  now = () => new Date(),
  uuid = uuidv4,
}: EmitterDeps): Emit {
  return (collection, data, options) => {
    if (!inContainer) return;
    try {
      if (!(COLLECTIONS as readonly string[]).includes(collection)) {
        console.warn(`[flashcard] cr_event dropped: unknown collection "${String(collection)}"`);
        return;
      }
      const payload: Record<string, unknown> = {
        payload_id: uuid(),
        cr_user_id: userId,
        sub_app_id: SUB_APP_ID,
        payload_version: 1,
        collection,
        timestamp: now().toISOString(),
        data: jsonSafe(data) ?? {},
      };
      // `options` merge rules apply to summary documents only (CR§6.3); they are never sent on sessions.
      if (collection === 'summary_data' && options) payload.options = jsonSafe(options) ?? {};
      const message = JSON.stringify({ type: 'cr_event', payload });
      const bytes = utf8Length(message);
      if (bytes > ENVELOPE_MAX_BYTES) {
        console.warn(`[flashcard] cr_event dropped: ${bytes} bytes exceeds ${ENVELOPE_MAX_BYTES}`);
        return;
      }
      bridge()?.postMessage?.(message);
    } catch (error) {
      console.warn('[flashcard] cr_event could not be posted', error);
    }
  };
}

/**
 * A copy holding only JSON-serializable values: `undefined`, `NaN`, `±Infinity`, functions, symbols, bigints
 * and cycles are dropped (CR§6.2). Returns `undefined` when the value itself is not serializable.
 */
export function jsonSafe(value: unknown, seen: Set<object> = new Set()): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => jsonSafe(item, seen)).filter((item): item is JsonValue => item !== undefined);
    }
    const out: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) {
      const safe = jsonSafe(item, seen);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** UTF-8 byte length of a string (the bridge limit is in bytes); lone surrogates count as U+FFFD (3 bytes). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
