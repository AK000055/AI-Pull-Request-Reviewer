import { ValidationError } from './errors.js';

export const DECIMAL_STRING_REGEX = /^\d+$/;

/**
 * Converts a native BigInt to a canonical decimal string for JSON/BullMQ/log boundaries.
 */
export function bigIntToDecimalString(value: bigint): string {
  return value.toString(10);
}

/**
 * Strictly parses a decimal string into a native BigInt at external serialization boundaries.
 * Rejects negative signs, whitespace, hex prefixes, and non-digit characters.
 */
export function parseBigIntFromDecimalString(value: string, fieldName = 'id'): bigint {
  if (!DECIMAL_STRING_REGEX.test(value)) {
    throw new ValidationError(`Invalid decimal BigInt string for ${fieldName}`);
  }
  return BigInt(value);
}

/**
 * Recursively converts bigint values in arbitrary metadata objects into decimal strings
 * so JSON serialization and structured logging never throw TypeError.
 */
export function sanitizeBigIntsForJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      return value.map((item) => sanitizeBigIntsForJson(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === 'object') {
    if (value instanceof Date) {
      return value.toISOString();
    }
    // Preserve Error, HTTP stream objects, and other non-plain instances so Pino serializers handle them.
    const prototype: unknown = Object.getPrototypeOf(value);
    if (value instanceof Error || (prototype !== Object.prototype && prototype !== null)) {
      return value;
    }
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        output[key] = sanitizeBigIntsForJson(entry, seen);
      }
      return output;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}
