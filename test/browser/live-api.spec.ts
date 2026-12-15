import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { createServer } from '../../dist/service/server.js';
import { AuthenticationError } from '../../dist/service/auth.js';
import { WalletProviderError } from '../../dist/domain/signing.js';
import type { EmbeddedWalletService } from '../../dist/domain/embedded-wallet.js';

const contract = JSON.parse(
  await readFile(
    new URL('../../spec/provider-api.json', import.meta.url),
    'utf8',
  ),
);
const endpointCount = Object.values(
  contract.paths as Record<string, Record<string, unknown>>,
).reduce((count, methods) => count + Object.keys(methods).length, 0);

// Offline HTTP fixture: no vendor adapters, keys, identity data or financial effects.
let app: Awaited<ReturnType<typeof createServer>>;
let url: string;
let redirectsFollowed = 0;
const calls: { authorization?: string; scope: string }[] = [];
test.beforeAll(async () => {
  app = await createServer({
    documentation: true,
    configurationProfile: 'provider-service-v1',
    ready: async () => true,
    authenticate: async (authorization, scope) => {
      calls.push({ authorization, scope });
      if (authorization !== 'Bearer offline-application-token')
        throw new AuthenticationError(401);
      return {
        issuer: 'offline-fixture',
        subject: 'owner',
        clientId: 'app',
        scopes: [scope],
      };
    },
    service: {
      provision: async () => {
        throw new WalletProviderError('wallet_provider_unavailable');
      },
    } as unknown as EmbeddedWalletService,
  });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
});
test.afterAll(async () => {
  await app.close();
});

test('deployed Swagger executes same-origin HTTP and displays real success/auth/authority responses', async ({
  page,
}) => {
  test.setTimeout(60000);
  const external: string[] = [];
  const errors: string[] = [];
  page.on('request', (request) => {
    if (!request.url().startsWith(url)) external.push(request.url());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page
    .context()
    .addCookies([{ name: 'offline-owner-session', value: 'fixture', url }]);
  await page.goto(`${url}/docs/`);
  await expect(
    page.getByRole('heading', { name: /Wallet service API · Try a request/ }),
  ).toBeVisible();
  await expect(
    page.getByLabel('Browse requests by task', { exact: true }),
  ).toHaveValue('Wallet access');
  await expect(page.locator('.opblock')).toHaveCount(10);
  for (const operation of [
    'createAccountWithoutKyc',
    'getAccountKyc',
    'updateAccountKyc',
    'renewManagedAccountAccess',
  ]) {
    await expect(
      page.locator(`#operations-Wallet_access-${operation}`),
    ).toBeVisible();
  }
  await expect(page.locator('.opblock').first()).toHaveAttribute(
    'id',
    'operations-Wallet_access-getAccountAccessPolicy',
  );
  expect(calls).toHaveLength(0);
  await page
    .getByLabel('Browse requests by task', { exact: true })
    .selectOption('Wallets and members');
  await expect(page.locator('.opblock')).toHaveCount(3);
  await expect(page.locator('.opblock')).toContainText([
    'Find a person’s approved wallets',
    'Review a shared wallet’s members',
    'Invite someone or change their wallet access',
  ]);
  expect(calls).toHaveLength(0);
  await page
    .getByLabel('Browse requests by task', { exact: true })
    .selectOption('Service status');
  await expect(page.locator('.opblock')).toHaveCount(3);
  expect(calls).toHaveLength(0);
  await page
    .getByLabel('Browse requests by task', { exact: true })
    .selectOption('');
  await expect(page.locator('.opblock')).toHaveCount(endpointCount);
  const discovery = page.locator('#operations-Service_status-getCapabilities');
  await discovery.locator('.opblock-summary-control').click();
  await discovery
    .getByRole('button', { name: 'Try it out', exact: true })
    .click();
  expect(calls).toHaveLength(0);
  const success = page.waitForResponse(`${url}/v1/capabilities`);
  await discovery.getByRole('button', { name: 'Execute', exact: true }).click();
  const successResponse = await success;
  expect(successResponse.status()).toBe(200);
  expect((await successResponse.request().allHeaders()).cookie).toBeUndefined();
  await expect(discovery.locator('.responses-inner')).toContainText(
    '"configured": true',
  );
  await expect(discovery.locator('.responses-inner')).toContainText(
    'Request duration',
  );
  const provision = page.locator('#operations-Wallet_access-provisionAccount');
  await provision.locator('.opblock-summary-control').click();
  await expect(provision).toContainText('wallet:provision');
  await provision
    .getByRole('button', { name: 'Try it out', exact: true })
    .click();
  await provision
    .getByPlaceholder('accountId')
    .fill('10000000-0000-4000-8000-000000000001');
  await provision
    .getByPlaceholder('idempotency-key')
    .fill('10000000-0000-4000-8000-000000000002');
  const unauthorized = page.waitForResponse(
    `${url}/v1/accounts/10000000-0000-4000-8000-000000000001/provision`,
  );
  await provision.getByRole('button', { name: 'Execute', exact: true }).click();
  expect((await unauthorized).status()).toBe(401);
  await expect(provision.locator('.responses-inner')).toContainText(
    'invalid_token',
  );
  await page
    .getByRole('button', { name: 'Authorize', exact: true })
    .first()
    .click();
  const applicationAuth = page
    .locator('.auth-container')
    .filter({ hasText: 'accessToken (http, Bearer)' });
  await applicationAuth.locator('input').fill('offline-application-token');
  await applicationAuth
    .locator('.auth-btn-wrapper')
    .getByRole('button', { name: 'Apply credentials', exact: true })
    .click();
  await applicationAuth
    .locator('.auth-btn-wrapper')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  const denied = page.waitForResponse(
    `${url}/v1/accounts/10000000-0000-4000-8000-000000000001/provision`,
  );
  await provision.getByRole('button', { name: 'Execute', exact: true }).click();
  expect((await denied).status()).toBe(503);
  await expect(provision.locator('.responses-inner')).toContainText(
    'service_unavailable',
  );
  expect(calls.at(-1)).toEqual({
    authorization: 'Bearer offline-application-token',
    scope: 'wallet:provision',
  });
  expect(
    await page.evaluate(() => ({
      local: localStorage.length,
      session: sessionStorage.length,
    })),
  ).toEqual({ local: 0, session: 0 });
  await page.reload();
  await page
    .getByLabel('Browse requests by task', { exact: true })
    .selectOption('');
  await page
    .getByRole('button', { name: 'Authorize', exact: true })
    .first()
    .click();
  await expect(applicationAuth.locator('input')).toHaveValue('');

  await applicationAuth
    .locator('.auth-btn-wrapper')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await page.route('**/v1/capabilities', (route) =>
    route.fulfill({
      status: 302,
      headers: { location: `${url}/fixture-redirect-target` },
    }),
  );
  await page.route('**/fixture-redirect-target', (route) => {
    redirectsFollowed++;
    return route.fulfill({ json: {} });
  });
  const reloadedDiscovery = page.locator(
    '#operations-Service_status-getCapabilities',
  );
  await reloadedDiscovery.locator('.opblock-summary-control').click();
  await reloadedDiscovery
    .getByRole('button', { name: 'Try it out', exact: true })
    .click();
  await reloadedDiscovery
    .getByRole('button', { name: 'Execute', exact: true })
    .click();
  await expect(reloadedDiscovery).toContainText('Failed to fetch');
  expect(redirectsFollowed).toBe(0);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});
