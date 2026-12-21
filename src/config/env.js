import 'dotenv/config';

function parseOrigins(value) {
  return String(value || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

export function getConfig(env = process.env) {
  const config = {
    port: Number(env.PORT || 3001),
    nodeEnv: env.NODE_ENV || 'development',
    version: env.APP_VERSION || '2.45.16',
    frontendOrigins: parseOrigins(env.FRONTEND_ORIGIN),
    frontendOrigin: parseOrigins(env.FRONTEND_ORIGIN)[0] || 'http://localhost:5173',
    supabaseUrl: env.SUPABASE_URL || '',
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || '',
    paystackSecretKey: env.PAYSTACK_SECRET_KEY || '',
    requestBodyLimit: env.REQUEST_BODY_LIMIT || '100kb',
    authenticatedRateLimitPerMinute: Number(env.AUTHENTICATED_RATE_LIMIT_PER_MINUTE || 600),
    publicInvitationRateLimitPerMinute: Number(env.PUBLIC_INVITATION_RATE_LIMIT_PER_MINUTE || 30),
    maxInFlightRequests: Number(env.MAX_IN_FLIGHT_REQUESTS || 1000),
  };
  if (!Number.isInteger(config.authenticatedRateLimitPerMinute) || config.authenticatedRateLimitPerMinute < 1 || config.authenticatedRateLimitPerMinute > 100000) {
    throw new Error('AUTHENTICATED_RATE_LIMIT_PER_MINUTE must be an integer between 1 and 100000.');
  }
  if (!Number.isInteger(config.publicInvitationRateLimitPerMinute) || config.publicInvitationRateLimitPerMinute < 1 || config.publicInvitationRateLimitPerMinute > 10000) {
    throw new Error('PUBLIC_INVITATION_RATE_LIMIT_PER_MINUTE must be an integer between 1 and 10000.');
  }
  if (!Number.isInteger(config.maxInFlightRequests) || config.maxInFlightRequests < 1 || config.maxInFlightRequests > 100000) {
    throw new Error('MAX_IN_FLIGHT_REQUESTS must be an integer between 1 and 100000.');
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  if (config.nodeEnv === 'production') {
    if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in production.');
    }
    if (!config.paystackSecretKey || !config.paystackSecretKey.startsWith('sk_live_')) {
      throw new Error('PAYSTACK_SECRET_KEY must be a live Paystack secret key in production.');
    }
    let parsed;
    try { parsed = new URL(config.supabaseUrl); } catch { throw new Error('SUPABASE_URL must be a valid URL.'); }
    if (parsed.protocol !== 'https:') throw new Error('SUPABASE_URL must use HTTPS in production.');
    if (!env.FRONTEND_ORIGIN || !config.frontendOrigins.length) {
      throw new Error('FRONTEND_ORIGIN must explicitly list the production frontend origin(s).');
    }
    if (config.frontendOrigins.some((origin) => origin === '*' || /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/i.test(origin))) {
      throw new Error('Wildcard and localhost frontend origins are not allowed in production.');
    }
    if (config.frontendOrigins.some((origin) => { try { return new URL(origin).protocol !== 'https:'; } catch { return true; } })) {
      throw new Error('Every production FRONTEND_ORIGIN must be a valid HTTPS URL.');
    }
  }
  return config;
}
