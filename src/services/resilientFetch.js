/**
 * Bounded network protection for the server-side Supabase client.
 *
 * GET/HEAD requests may be retried once after transient transport failures or
 * gateway errors. Mutations are never retried here to avoid duplicate writes.
 * Every request has a timeout, but caller-provided abort signals are preserved.
 */
const SAFE_READ_METHODS = new Set(['GET', 'HEAD']);
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function combineSignals(callerSignal, timeoutSignal) {
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = (signal) => controller.abort(signal.reason);
  if (callerSignal.aborted) abort(callerSignal);
  else callerSignal.addEventListener('abort', () => abort(callerSignal), { once: true });
  if (timeoutSignal.aborted) abort(timeoutSignal);
  else timeoutSignal.addEventListener('abort', () => abort(timeoutSignal), { once: true });
  return controller.signal;
}

export function createResilientFetch({
  fetchImpl = globalThis.fetch,
  readTimeoutMs = 20000,
  writeTimeoutMs = 30000,
  maxReadRetries = 1,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A Fetch-compatible implementation is required.');
  }

  return async function resilientFetch(input, init = {}) {
    const method = String(init.method || input?.method || 'GET').toUpperCase();
    const safeRead = SAFE_READ_METHODS.has(method);
    const retries = safeRead ? Math.max(0, Math.min(2, Number(maxReadRetries) || 0)) : 0;
    const callerSignal = init.signal || input?.signal || null;
    let lastError;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const timeoutController = new AbortController();
      const timeout = setTimeout(
        () => timeoutController.abort(new DOMException('Supabase request timed out.', 'TimeoutError')),
        safeRead ? readTimeoutMs : writeTimeoutMs,
      );
      try {
        const response = await fetchImpl(input, {
          ...init,
          signal: combineSignals(callerSignal, timeoutController.signal),
        });
        if (safeRead && RETRYABLE_STATUSES.has(response.status) && attempt < retries) {
          await delay(350 * (attempt + 1));
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (callerSignal?.aborted || !safeRead || attempt >= retries) throw error;
        await delay(350 * (attempt + 1));
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError || new Error('Supabase request failed.');
  };
}
