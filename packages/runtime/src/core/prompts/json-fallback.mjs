import { z } from 'zod';

/**
 * Appendix B.9. Appended by drivers that have no native structured output.
 * @param {import('zod').ZodType} schema
 * @returns {string}
 */
export function jsonFallbackPrompt(schema) {
  return `Reply with one JSON object only, no prose, matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(schema))}`;
}
