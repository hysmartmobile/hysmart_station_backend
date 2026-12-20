/**
 * Per-process overload protection. This is a safety valve, not a substitute for
 * horizontal scaling or a shared rate-limit store at the ingress/load balancer.
 */
export function createRuntimeProtection({ maxInFlight = 1000 } = {}) {
  const limit = Number(maxInFlight);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100000) {
    throw new Error('MAX_IN_FLIGHT_REQUESTS must be an integer between 1 and 100000.');
  }

  let inFlight = 0;
  let draining = false;

  function middleware(req, res, next) {
    // Keep liveness/readiness probes reachable while the API is busy or draining.
    if (req.path === '/health' || req.path === '/health/ready') return next();
    if (draining) {
      res.setHeader('Retry-After', '3');
      return res.status(503).json({ error: {
        code: 'SERVICE_DRAINING',
        message: 'The service is restarting. Please retry shortly.',
        requestId: req.requestId,
      } });
    }
    if (inFlight >= limit) {
      res.setHeader('Retry-After', '2');
      return res.status(503).json({ error: {
        code: 'SERVICE_BUSY',
        message: 'The service is handling high traffic. Please retry shortly.',
        requestId: req.requestId,
      } });
    }

    inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  }

  return {
    middleware,
    beginDrain() { draining = true; },
    snapshot() { return { inFlight, maxInFlight: limit, draining }; },
    isReady() { return !draining && inFlight < limit; },
  };
}
