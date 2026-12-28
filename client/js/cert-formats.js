// cert-formats.js - which certificate format versions this client can check, and the dispatch to their verifier. It never
// parses or verifies anything itself: certificate.js stays the one parser and verifier, and every verdict here is its verdict.
// An unknown popper-certificate/vN is UNSUPPORTED_VERSION (a newer tool may read it); anything else without a known format is
// FORMAT (malformed). Both are INVALID, never a pass. Pure, no I/O. Licence: MIT.

import { CERTIFICATE_FORMAT, verifyCertificate } from './certificate.js';

export const SUPPORTED = Object.freeze({ [CERTIFICATE_FORMAT]: verifyCertificate });

// A version number is a positive decimal without leading zeros; anything else is not "a later version of ours".
const FAMILY = /^popper-certificate\/v[1-9][0-9]{0,8}$/;

/**
 * Check a parsed certificate of any format. Same arguments, same verdict shape and same option errors as verifyCertificate.
 * @param {unknown} cert
 * @param {Parameters<typeof verifyCertificate>[1]} [options]
 */
export function verifyAnyVersion(cert, options = {}) {
  const format = cert !== null && typeof cert === 'object' && Object.hasOwn(cert, 'format') ? cert.format : undefined;
  if (typeof format === 'string' && Object.hasOwn(SUPPORTED, format)) return SUPPORTED[format](cert, options);
  // The v1 verifier still runs: it rejects bad options and gives the verdict shape. It refuses this file in any case, and the
  // reason is replaced by the one that says why.
  const verdict = verifyCertificate(cert, options);
  const failure = typeof format === 'string' && FAMILY.test(format)
    ? { code: 'UNSUPPORTED_VERSION', message: 'this certificate format version is not supported by this client' }
    : { code: 'FORMAT', message: 'not a popper-certificate file: the format field is missing or foreign' };
  return { ...verdict, failure };
}
