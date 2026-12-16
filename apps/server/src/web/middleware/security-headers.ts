/**
 * Baseline security response headers for every response.
 *
 * Applied app-wide (before any route) so that `/healthz`, `/readyz`,
 * `/metrics`, `/api/*` and static assets all carry the same defensive headers.
 * HSTS is only emitted when the request actually arrived over HTTPS (directly
 * or via a trusted reverse proxy reporting `x-forwarded-proto: https`), since
 * sending it over plain HTTP has no effect and can be misleading.
 */
import type { Request, RequestHandler } from 'express';

/** Whether the request reached us over HTTPS. */
function isHttps(req: Request): boolean {
  if (req.secure) {
    return true;
  }
  const forwarded = req.headers['x-forwarded-proto'];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return typeof value === 'string' && value.split(',')[0].trim().toLowerCase() === 'https';
}

/** Builds the security-headers middleware. */
export function securityHeaders(): RequestHandler {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (isHttps(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    next();
  };
}
