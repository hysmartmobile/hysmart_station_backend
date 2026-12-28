import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const failures = new Rate('request_failures');
const latency = new Trend('authenticated_read_latency', true);
const base = (__ENV.BASE_URL || '').replace(/\/$/, '');
const tokens = (__ENV.AUTH_TOKENS || '').split(',').map((v) => v.trim()).filter(Boolean);
const stationIds = (__ENV.STATION_IDS || '').split(',').map((v) => v.trim()).filter(Boolean);

export const options = {
  scenarios: {
    authenticated_reads: {
      executor: 'ramping-vus',
      startVUs: Number(__ENV.START_VUS || 25),
      stages: [
        { duration: __ENV.RAMP_DURATION || '2m', target: Number(__ENV.TARGET_VUS || 1000) },
        { duration: __ENV.HOLD_DURATION || '5m', target: Number(__ENV.TARGET_VUS || 1000) },
        { duration: '1m', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1500', 'p(99)<3000'],
    request_failures: ['rate<0.01'],
  },
};

export default function () {
  if (!base || tokens.length === 0) {
    throw new Error('Set BASE_URL and AUTH_TOKENS (comma-separated staging user access tokens).');
  }
  const targetVus = Number(__ENV.TARGET_VUS || 1000);
  if (tokens.length < targetVus) {
    throw new Error(`Provide at least ${targetVus} distinct staging user tokens to model ${targetVus} independently rate-limited users.`);
  }
  if (stationIds.length > 0 && stationIds.length !== tokens.length) {
    throw new Error('When STATION_IDS is supplied, provide one authorised branch ID for each AUTH_TOKENS entry in the same order.');
  }
  const token = tokens[__VU - 1];
  const headers = { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeout: '20s' };
  const paths = ['/api/me', '/api/stations'];
  if (stationIds.length) paths.push(`/api/controls?stationId=${encodeURIComponent(stationIds[__VU - 1])}`);
  for (const path of paths) {
    const response = http.get(`${base}${path}`, headers);
    const ok = check(response, {
      'read endpoint returns 2xx': (r) => r.status >= 200 && r.status < 300,
      'response is JSON': (r) => String(r.headers['Content-Type'] || '').includes('application/json'),
    });
    failures.add(!ok);
    latency.add(response.timings.duration);
  }
  sleep(1 + Math.random() * 2);
}
