import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import {
  requestsAtSlot,
  walletIndexFor,
  walletRequestFor,
} from './workloads.mjs';

const fixture = JSON.parse(open(__ENV.SOAK_FIXTURE));
const requestCount = Math.ceil((fixture.rate * fixture.seconds) / 60);
const concurrentGroups = new Counter('concurrent_request_groups');
const sameWalletGroups = new Counter('concurrent_same_wallet_groups');
export const options = {
  scenarios: {
    wallet_requests: {
      executor: 'constant-arrival-rate',
      rate: fixture.rate,
      timeUnit: '1m',
      duration: fixture.duration,
      preAllocatedVUs: 10,
      maxVUs: 30,
      gracefulStop: '30s',
    },
  },
  // Keep dynamic account paths, request bodies and authentication out of reports.
  systemTags: [
    'status',
    'method',
    'name',
    'scenario',
    'expected_response',
    'error_code',
  ],
  thresholds: {
    checks: ['rate==1'],
    dropped_iterations: ['count==0'],
    http_req_failed: ['rate==0'],
  },
};
export default function () {
  const slot = exec.scenario.iterationInTest;
  const count = requestsAtSlot(slot, requestCount);
  if (count === 0) return;
  const wallets = new Set();
  const requests = Array.from({ length: count }, (_, index) => {
    const ordinal = slot + index;
    const wallet = walletIndexFor(
      ordinal,
      fixture.pattern,
      fixture.accounts.length,
    );
    wallets.add(wallet);
    return [
      'POST',
      `${fixture.origin}/v1/accounts/${fixture.accounts[wallet]}/wallet`,
      JSON.stringify(walletRequestFor(ordinal, fixture, wallet)),
      {
        headers: {
          authorization: 'Bearer offline-soak',
          'content-type': 'application/json',
        },
        tags: { name: 'wallet-send' },
        timeout: '30s',
      },
    ];
  });
  if (count === 1) {
    const [, url, body, params] = requests[0];
    checkAdmission(http.post(url, body, params));
    return;
  }
  http.batch(requests).forEach(checkAdmission);
  concurrentGroups.add(1);
  if (wallets.size < count) sameWalletGroups.add(1);
}

function checkAdmission(response) {
  let admitted = false;
  try {
    const body = response.json();
    admitted =
      response.status === 200 &&
      body.error === undefined &&
      body.result !== undefined;
  } catch {
    /* A malformed response fails the admission check without logging its content. */
  }
  check(response, { 'durable batch admitted': () => admitted });
}
