import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { serviceFixture } from './helpers/uniswapx.js';
const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];
async function fixture(permission = true, transfers = false) {
  const f = await serviceFixture(permission, false, transfers);
  fixtures.push(f);
  return f;
}
afterEach(async () => {
  vi.useRealTimers();
  for (const f of fixtures.splice(0)) await f.close();
});
describe('durable exact-order provider signing', () => {
  it('discovers acceptance after a lost response without treating discovery as settlement', async () => {
    const f = await fixture();
    f.state.postFails = true;
    const order = await f.service.submit(f.context, f.accountId, f.quote());
    expect(order.status).toBe('unknown');
    f.state.publicOpen = true;
    const observed = await f.service.read(
      f.context.principal,
      f.accountId,
      order.order_id,
    );
    expect(observed.status).toBe('open');
    expect(observed.fill).toBeUndefined();
    expect(observed.chain_finalized).toBe(false);
    expect(observed.submission_error).toEqual({ reason: 'transport' });
    expect(f.state.posts).toBe(1);
    expect(f.state.signs).toBe(1);
  });
  it('signs a SafeMessage once, encrypts both retained copies, and never posts twice across restart', async () => {
    const f = await fixture();
    const result = await f.service.submit(f.context, f.accountId, f.quote());
    expect(result.status).toBe('open');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
    const signature = JSON.parse(
      String(
        f.send.mock.calls.find(([url]) =>
          String(url).includes('/v1/order'),
        )![1]!.body,
      ),
    ).signature;
    expect(signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    for (const name of await readdir(f.directory)) {
      const bytes = await readFile(f.directory + '/' + name);
      expect(bytes.includes(Buffer.from(signature)), name).toBe(false);
    }
    expect(JSON.stringify(result)).not.toContain(signature);
    await f.restart();
    const replay = await f.service.submit(f.context, f.accountId, f.quote());
    expect(replay.order_id).toBe(result.order_id);
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
  });
  it('retains a lost POST outcome without replacement posting or signing', async () => {
    const f = await fixture();
    f.state.postFails = true;
    const first = await f.service.submit(f.context, f.accountId, f.quote());
    expect(first.status).toBe('unknown');
    expect(first.code).toBe('post_unknown');
    expect(first.submission_error).toEqual({ reason: 'transport' });
    await f.restart();
    await f.service.runOnce();
    expect(
      (await f.service.read(f.context.principal, f.accountId, first.order_id))
        .submission_error,
    ).toEqual({ reason: 'transport' });
    await f.service.submit(f.context, f.accountId, f.quote());
    expect(f.state.posts).toBe(1);
    expect(f.state.signs).toBe(1);
  });
  it('requires the distinct order permission before RPC, approval or signing', async () => {
    const f = await fixture(false);
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(f.state.rpc).toBe(0);
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(0);
    expect(
      await f.db.onboardingStore.transaction((s) =>
        Object.keys(s.uniswapXOrders ?? {}),
      ),
    ).toHaveLength(0);
  });
  it('refuses to infer an order-policy revision for fresh consent', async () => {
    const f = await fixture();
    const input = await f.db.onboardingStore.transaction((s) =>
      structuredClone(Object.values(s.requests)[0].input),
    );
    input.mode = 'connect';
    input.account_id = f.accountId;
    delete input.user!.consent.action_policy_revision;
    await expect(
      f.onboarding.request(
        { ...f.context, idempotencyKey: randomUUID() },
        input,
      ),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(
      await f.db.onboardingStore.transaction((s) => Object.keys(s.grants)),
    ).toHaveLength(1);
    expect(f.state.rpc).toBe(0);
    expect(f.state.signs).toBe(0);
  });
  it('denies expired current identity before RPC and all financial effects', async () => {
    const f = await fixture();
    await f.db.onboardingStore.transaction((s) => {
      s.accounts[f.accountId].acceptedUntil = Date.now() - 1;
    });
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(f.state.rpc).toBe(0);
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(0);
  });
  it('returns only a bounded approval call while allowance is missing', async () => {
    const f = await fixture();
    f.state.allowance = 0n;
    const result = await f.service.submit(f.context, f.accountId, f.quote());
    expect(result.status).toBe('requires_approval');
    expect(result.approval_calls).toHaveLength(1);
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(0);
    f.state.allowance = 1000000n;
    expect(
      (await f.service.submit(f.context, f.accountId, f.quote())).status,
    ).toBe('open');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
  });
  it('rejects a reused idempotency key with a different quote', async () => {
    const f = await fixture();
    await f.service.submit(f.context, f.accountId, f.quote());
    await expect(
      f.service.submit(f.context, f.accountId, {
        ...f.quote(),
        quoteId: 'changed',
      }),
    ).rejects.toThrow('wallet_attempt_conflict');
    expect(f.state.posts).toBe(1);
  });
  it('holds unknown backend signing across restart without a second backend dispatch', async () => {
    const f = await fixture();
    const original = vi
      .mocked(f.backend.signTypedData)
      .getMockImplementation()!;
    vi.mocked(f.backend.signTypedData).mockImplementation(async (...args) => {
      await original(...args);
      throw new Error('offline response lost');
    });
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow();
    await f.restart();
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow();
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(0);
  });
  it('retains the lifetime gross-input reservation for a second order', async () => {
    const f = await fixture();
    await f.service.submit(f.context, f.accountId, f.quote());
    f.order.info.nonce += 1;
    await expect(
      f.service.submit(
        { ...f.context, idempotencyKey: randomUUID() },
        f.accountId,
        f.quote(),
      ),
    ).rejects.toThrow('wallet_attempt_unavailable');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
  });
  it('fences budget writers against the current separate order-policy head', async () => {
    const f = await fixture();
    const revision = await f.db.onboardingStore.transaction(
      (s) => s.deploymentBindings!['service-v1'].uniswapXOrderPolicyRevision!,
    );
    await f.db.setBudget(
      'offline-order-limit',
      '5',
      revision,
      'uniswapXOrderPolicyRevision',
    );
    await f.db.onboardingStore.transaction((s) => {
      s.deploymentBindings!['service-v1'].uniswapXOrderPolicyRevision =
        'replacement';
    });
    await expect(
      f.db.setBudget(
        'offline-order-limit',
        '10',
        revision,
        'uniswapXOrderPolicyRevision',
      ),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(await f.db.budget('offline-order-limit')).toEqual({
      maximum: '5',
      reserved: '0',
    });
  });
  it('holds a previously observed fill when its canonical block changes', async () => {
    const f = await fixture();
    const admitted = await f.service.submit(f.context, f.accountId, f.quote());
    await f.db.onboardingStore.transaction((s) => {
      const record = s.uniswapXOrders![admitted.order_id];
      record.state = 'succeeded';
      record.chainFinalized = false;
      record.fill = {
        transactionHash: '0x' + 'ee'.repeat(32),
        blockHash: '0x' + '34'.repeat(32),
        blockNumber: 100,
        finality: 'base-safe',
        safeBlockHash: '0x' + 'ab'.repeat(32),
        inputAmountUnits: '1000000',
        outputAmountUnits: '990000',
        feeAmountUnits: '10000',
      };
    });
    expect(
      await f.service.read(f.context.principal, f.accountId, admitted.order_id),
    ).toMatchObject({
      status: 'needs_review',
      chain_finalized: false,
      code: 'unexpected_effect',
    });
    expect(f.state.posts).toBe(1);
    expect(f.state.signs).toBe(1);
  });
});

it('binds an explicitly consented transfer recipient through signing, restart and idempotency', async () => {
  const f = await fixture(true, true);
  const recipient = '0x7777777777777777777777777777777777777777';
  f.order.baseOutputs[0].recipient = recipient;
  const result = await f.service.submit(
    f.context,
    f.accountId,
    f.quote(),
    recipient,
  );
  expect(result.status).toBe('open');
  expect(result.review.recipient).toBe(recipient);
  expect(result.review.swapper).toBe(f.safe);
  await f.restart();
  expect(
    (await f.service.submit(f.context, f.accountId, f.quote(), recipient))
      .order_id,
  ).toBe(result.order_id);
  await expect(
    f.service.submit(f.context, f.accountId, f.quote(), f.safe),
  ).rejects.toThrow('wallet_attempt_conflict');
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
});
it('denies third-party outputs under existing self-swap consent before any RPC or signature', async () => {
  const f = await fixture();
  const recipient = '0x7777777777777777777777777777777777777777';
  f.order.baseOutputs[0].recipient = recipient;
  await expect(
    f.service.submit(f.context, f.accountId, f.quote(), recipient),
  ).rejects.toThrow('wallet_provider_input');
  expect(f.state.rpc).toBe(0);
  expect(f.state.signs).toBe(0);
  expect(f.state.posts).toBe(0);
});
it('rejects missing or substituted transfer recipients even with transfer consent', async () => {
  const f = await fixture(true, true);
  f.order.baseOutputs[0].recipient =
    '0x7777777777777777777777777777777777777777';
  for (const recipient of [
    undefined,
    '0x8888888888888888888888888888888888888888',
  ]) {
    await expect(
      f.service.submit(f.context, f.accountId, f.quote(), recipient),
    ).rejects.toThrow('wallet_provider_input');
  }
  expect(f.state.rpc).toBe(0);
  expect(f.state.signs).toBe(0);
});

it('requires fresh consent after enabling transfers while retaining read access to old self-swap orders', async () => {
  const f = await fixture();
  const old = await f.service.submit(f.context, f.accountId, f.quote());
  f.policy.recipientPolicy = 'bound-transfer';
  await f.restart();
  const saved = await f.service.read(
    f.context.principal,
    f.accountId,
    old.order_id,
    false,
  );
  expect(saved.review.recipient).toBeUndefined();
  expect(saved.order_id).toBe(old.order_id);
  const before = f.state.rpc;
  await expect(
    f.service.submit(
      { ...f.context, idempotencyKey: randomUUID() },
      f.accountId,
      f.quote(),
    ),
  ).rejects.toThrow('wallet_authorization_denied');
  expect(f.state.rpc).toBe(before);
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
});
it('keeps one lifetime input budget across different transfer recipients', async () => {
  const f = await fixture(true, true);
  const first = '0x7777777777777777777777777777777777777777';
  f.order.baseOutputs[0].recipient = first;
  await f.service.submit(f.context, f.accountId, f.quote(), first);
  const second = '0x8888888888888888888888888888888888888888';
  f.order.baseOutputs[0].recipient = second;
  f.order.info.nonce = Number(f.order.info.nonce) + 1;
  await expect(
    f.service.submit(
      { ...f.context, idempotencyKey: randomUUID() },
      f.accountId,
      f.quote(),
      second,
    ),
  ).rejects.toThrow();
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
});

describe('complete order RPC proof failover', () => {
  it('restarts the final proof when ERC-1271 is throttled without signing or posting twice', async () => {
    const f = await fixture();
    vi.mocked(f.runtime.rpcEndpoints).mockResolvedValue([
      'https://limited.example.test',
      'https://healthy.example.test',
    ]);
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (
        String(url) === 'https://limited.example.test' &&
        body.method === 'eth_call' &&
        body.params[0].data.startsWith('0x1626ba7e')
      )
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limit' },
          }),
          { status: 429 },
        );
      return send(url, init);
    });
    expect(
      (await f.service.submit(f.context, f.accountId, f.quote())).status,
    ).toBe('open');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
    const methods = f.send.mock.calls
      .filter(([url]) => String(url) === 'https://healthy.example.test')
      .map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(methods).toContain('eth_chainId');
    expect(methods).toContain('eth_getCode');
  });
  it('retains a signature across a final-proof outage and resumes without a new signing attempt', async () => {
    const f = await fixture();
    let unavailable = true;
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (
        unavailable &&
        body.method === 'eth_call' &&
        body.params[0].data.startsWith('0x1626ba7e')
      )
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limit' },
          }),
          { status: 429 },
        );
      return send(url, init);
    });
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_provider_unavailable');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(0);
    unavailable = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5000);
    await f.restart();
    await f.service.runOnce();
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
  });
  it('never posts when the pinned Safe rejects the retained signature', async () => {
    const f = await fixture();
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (
        body.method === 'eth_call' &&
        body.params[0].data.startsWith('0x1626ba7e')
      )
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: '0x' + '0'.repeat(64),
          }),
        );
      return send(url, init);
    });
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_authorization_denied');
    await f.service.runOnce();
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(0);
  });
  it('restarts verification on a healthy endpoint after code reads are throttled, with one signature and POST', async () => {
    const f = await fixture();
    vi.mocked(f.runtime.rpcEndpoints).mockResolvedValue([
      'https://limited.example.test',
      'https://healthy.example.test',
    ]);
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      if (
        String(url) === 'https://limited.example.test' &&
        JSON.parse(String(init?.body)).method === 'eth_getCode'
      )
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limit' },
          }),
          { status: 429 },
        );
      return send(url, init);
    });
    const result = await f.service.submit(f.context, f.accountId, f.quote());
    expect(result.status).toBe('open');
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
    const healthyMethods = f.send.mock.calls
      .filter(([url]) => String(url) === 'https://healthy.example.test')
      .map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(healthyMethods).toContain('eth_chainId');
    expect(healthyMethods).toContain('eth_getBlockByNumber');
    expect(healthyMethods).toContain('eth_getCode');
  });
  it('does not retry a failed contract proof on another endpoint', async () => {
    const f = await fixture();
    vi.mocked(f.runtime.rpcEndpoints).mockResolvedValue([
      'https://invalid-proof.example.test',
      'https://healthy-proof.example.test',
    ]);
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      if (
        String(url) === 'https://invalid-proof.example.test' &&
        JSON.parse(String(init?.body)).method === 'eth_getCode'
      )
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x6000' }),
        );
      return send(url, init);
    });
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_authorization_denied');
    expect(
      f.send.mock.calls.some(
        ([url]) => String(url) === 'https://healthy-proof.example.test',
      ),
    ).toBe(false);
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(0);
  });
  it('fails closed if every registered endpoint is throttled', async () => {
    const f = await fixture();
    vi.mocked(f.runtime.rpcEndpoints).mockResolvedValue([
      'https://limited-one.example.test',
      'https://limited-two.example.test',
    ]);
    f.send.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limit' },
          }),
          { status: 429 },
        ),
    );
    await expect(
      f.service.submit(f.context, f.accountId, f.quote()),
    ).rejects.toThrow('wallet_provider_unavailable');
    expect(f.state.signs).toBe(0);
    expect(f.state.posts).toBe(0);
  });
  it('retries chain observation without signing or posting again', async () => {
    const f = await fixture();
    const order = await f.service.submit(f.context, f.accountId, f.quote());
    vi.mocked(f.runtime.rpcEndpoints).mockResolvedValue([
      'https://recovery-limited.example.test',
      'https://recovery-healthy.example.test',
    ]);
    const send = f.send.getMockImplementation()!;
    f.send.mockImplementation(async (url, init) => {
      if (String(url) === 'https://recovery-limited.example.test')
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limit' },
          }),
          { status: 429 },
        );
      return send(url, init);
    });
    const result = await f.service.read(
      f.context.principal,
      f.accountId,
      order.order_id,
    );
    expect(result.code).toBeUndefined();
    expect(
      f.send.mock.calls.some(
        ([url]) => String(url) === 'https://recovery-healthy.example.test',
      ),
    ).toBe(true);
    expect(f.state.signs).toBe(1);
    expect(f.state.posts).toBe(1);
  });
});

it('journals a scoped zero-fee order once and retains its lifetime reservation across restart', async () => {
  const f = await serviceFixture(true, false, false, undefined, true);
  fixtures.push(f);
  const result = await f.service.submit(f.context, f.accountId, f.quote());
  expect(result.review.fee).toMatchObject({
    basisPoints: 0,
    minimumAmountUnits: '0',
    quotedStartAmountUnits: '0',
  });
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
  await f.restart();
  const saved = await f.service.read(
    f.context.principal,
    f.accountId,
    result.order_id,
    false,
  );
  expect(saved.review.fee.basisPoints).toBe(0);
  f.order.info.nonce++;
  await expect(
    f.service.submit(
      { ...f.context, idempotencyKey: randomUUID() },
      f.accountId,
      f.quote(),
    ),
  ).rejects.toThrow();
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
});

it('uses the regular durable route budget for a zero-fee policy without a waiver', async () => {
  const f = await serviceFixture(true, false, false, undefined, false, true);
  fixtures.push(f);
  const result = await f.service.submit(f.context, f.accountId, f.quote());
  expect(result.review.fee).toMatchObject({
    basisPoints: 0,
    minimumAmountUnits: '0',
    quotedStartAmountUnits: '0',
  });
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
  await f.restart();
  expect(
    (
      await f.service.read(
        f.context.principal,
        f.accountId,
        result.order_id,
        false,
      )
    ).review.fee.basisPoints,
  ).toBe(0);
  f.order.info.nonce++;
  await expect(
    f.service.submit(
      { ...f.context, idempotencyKey: randomUUID() },
      f.accountId,
      f.quote(),
    ),
  ).rejects.toThrow();
  expect(f.state.signs).toBe(1);
  expect(f.state.posts).toBe(1);
});
