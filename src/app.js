import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { requestContext } from './middleware/requestContext.js';
import { createRuntimeProtection } from './middleware/runtimeProtection.js';
import { authMiddleware } from './middleware/auth.js';
import { subscriptionAccess } from './middleware/subscriptionAccess.js';
import { enterpriseFeatureAccess } from './middleware/enterpriseFeatureAccess.js';
import { notFound, errorHandler } from './middleware/errors.js';
import healthRoutes from './routes/health.js';
import meRoutes from './routes/me.js';
import stationRoutes from './routes/stations.js';
import teamRoutes from './routes/team.js';
import publicInvitationRoutes from './routes/publicInvitations.js';
import companyRoutes from './routes/companies.js';
import attendanceRoutes from './routes/attendance.js';
import operationsRoutes from './routes/operations.js';
import controlsRoutes from './routes/controls.js';
import governanceRoutes from './routes/governance.js';
import billingRoutes, { billingWebhookRoutes } from './routes/billing.js';
import alertRoutes from './routes/alerts.js';
import notificationRoutes from './routes/notifications.js';
import messageRoutes from './routes/messages.js';
import payrollRoutes from './routes/payroll.js';
import accountabilityRoutes from './routes/accountability.js';
import advancedOperationsRoutes from './routes/advancedOperations.js';
import supportRoutes from './routes/support.js';
import creatorAdminRoutes from './routes/creatorAdmin.js';
import atgManagementRoutes, { atgIngestRoutes } from './routes/atg.js';
import priceIntelligenceRoutes from './routes/priceIntelligence.js';
import groupEnterpriseRoutes from './routes/groupEnterprise.js';
import branchSubmissionRoutes from './routes/branchSubmissions.js';
import managementQueryRoutes from './routes/managementQueries.js';

export function createApp(config, supabase) {
  const app = express();
  const runtimeProtection = createRuntimeProtection({ maxInFlight: config.maxInFlightRequests || 1000 });
  app.locals.runtimeProtection = runtimeProtection;
  app.disable('x-powered-by');
  app.set('trust proxy', config.nodeEnv === 'production' ? 1 : false);
  app.use(requestContext);
  app.use(helmet({ contentSecurityPolicy: config.nodeEnv === 'production' ? undefined : false }));
  const allowedOrigins = new Set(config.frontendOrigins || []);
  app.use(cors({
    credentials: false,
    origin(origin, callback) {
      // Non-browser clients have no Origin header; authentication still applies to /api.
      if (!origin || allowedOrigins.has(origin.replace(/\/$/, ''))) return callback(null, true);
      return callback(new Error('ORIGIN_NOT_ALLOWED'));
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset'],
  }));
  app.use(express.json({ limit: config.requestBodyLimit || '100kb', strict: true, verify(req, _res, buffer) { req.rawBody = Buffer.from(buffer); } }));
  // Public invitation previews are rate-limited separately by source IP. Do not
  // apply a low IP-wide limit to every authenticated API request: an entire
  // filling station may share one NAT address.
  const publicInvitationLimiter = rateLimit({
    windowMs: 60_000,
    limit: config.publicInvitationRateLimitPerMinute || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many invitation preview requests. Please try again shortly.' } },
  });
  // Mount the router, not a Router object as a single GET handler; this exposes /api/health and /api/health/ready.
  app.use('/api/health', healthRoutes(config, supabase));
  // Bound concurrent API work, including webhook and hardware ingestion traffic.
  // Health probes bypass admission control so orchestrators can still inspect readiness.
  app.use('/api', runtimeProtection.middleware);
  app.use('/api/billing', billingWebhookRoutes(config, supabase));
  // Read-only token-validated invitation preview must be available before authentication.
  app.use('/api/invitations/preview', publicInvitationLimiter);
  app.use('/api', publicInvitationRoutes(supabase));
  // Hardware devices authenticate with their own per-device credentials.
  app.use('/api/integrations/atg', atgIngestRoutes(supabase));
  app.use('/api', authMiddleware(supabase));
  // Authenticated traffic is keyed by verified user ID rather than shared IP.
  // This in-memory limiter is per Node process; multi-instance production
  // deployments must configure a shared rate-limit store at the edge/gateway.
  app.use('/api', rateLimit({
    windowMs: 60_000,
    limit: config.authenticatedRateLimitPerMinute || 600,
    keyGenerator: (req) => `user:${req.user.id}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many requests for this account. Please slow down and retry shortly.' } },
  }));
  app.use('/api/me', meRoutes());
  // Apply narrowly scoped Enterprise overdue feature locks after identity is known.
  // Core station operations and Group Enterprise routes remain outside these locks.
  app.use('/api', enterpriseFeatureAccess(supabase));
  app.use('/api/atg', subscriptionAccess(supabase), atgManagementRoutes());
  app.use('/api/billing', billingRoutes(config));
  app.use('/api/companies', companyRoutes());
  app.use('/api/alerts', subscriptionAccess(supabase), alertRoutes());
  app.use('/api/notifications', subscriptionAccess(supabase), notificationRoutes());
  app.use('/api/messages', subscriptionAccess(supabase), messageRoutes());
  app.use('/api/creator', creatorAdminRoutes(config));
  app.use('/api/group-enterprise', groupEnterpriseRoutes(config));
  app.use('/api/support', supportRoutes(config));
  // Enforce the seven-day trial / paid-entitlement policy on operational and
  // team APIs server-side. Billing, /me, company bootstrap/audit, and invitees
  // who have not joined a company remain reachable for recovery/onboarding.
  app.use('/api/attendance', subscriptionAccess(supabase), attendanceRoutes());
  app.use('/api/operations', subscriptionAccess(supabase), operationsRoutes());
  app.use('/api/price-intelligence', subscriptionAccess(supabase), priceIntelligenceRoutes());
  app.use('/api/advanced-operations', subscriptionAccess(supabase), advancedOperationsRoutes());
  app.use('/api/payroll', subscriptionAccess(supabase), payrollRoutes());
  app.use('/api/accountability', subscriptionAccess(supabase), accountabilityRoutes());
  app.use('/api/controls', subscriptionAccess(supabase), controlsRoutes());
  app.use('/api/governance', subscriptionAccess(supabase), governanceRoutes());
  app.use('/api/branch-submissions', subscriptionAccess(supabase), branchSubmissionRoutes());
  app.use('/api/management-queries', subscriptionAccess(supabase), managementQueryRoutes());
  app.use('/api/stations', stationRoutes());
  app.use('/api', subscriptionAccess(supabase), teamRoutes(config));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
