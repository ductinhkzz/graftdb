import { createHmac } from 'node:crypto';
import type { HmacSha256Fn } from '@ghost-alpha/graftdb-core';

/**
 * Node.js built-in HMAC-SHA256 PRF adapter injected into @ghost-alpha/graftdb-core.
 */
export const nodeHmacSha256: HmacSha256Fn = (key: Uint8Array, message: Uint8Array): Uint8Array => {
  return createHmac('sha256', key).update(message).digest();
};
