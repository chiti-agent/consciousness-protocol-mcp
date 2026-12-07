/**
 * Unit tests for the U15 royalty tool helpers — the public route answer is
 * narrowed to one work, the API base URL comes from the config, and an author
 * payout reports its hash to the route even when the receipt reverted.
 *
 * Offline and deterministic: no network calls and no file system.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'viem';

import { filterForWork, resolveVolemApiUrl, runAuthorPayout, type HoldingsBody } from '../src/tools/royalty.js';
import { encodeAuthorPayout } from '../src/volem/royalty-batch.generated.js';
import type { Config } from '../src/config/store.js';

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    network: 'testnet',
    near: { accountId: 'test.near', registryContract: 'registry.near' },
    story: {
      evmAddress: '0x0000000000000000000000000000000000000001',
      chainId: 'aeneid',
      rpcUrl: 'http://localhost:8545',
    },
    ipfs: {},
    ...overrides,
  };
}

const body: HoldingsBody = {
  wallet: '0x00000000000000000000000000000000000000a1',
  block: '11',
  holdings: [
    {
      ipId: '0x00000000000000000000000000000000000000c3',
      claimer: '0x00000000000000000000000000000000000000a1',
      currency: { address: '0x1514000000000000000000000000000000000000', symbol: 'WIP' },
      claimable: '1',
      waitingPart: '0',
    },
    {
      ipId: '0x00000000000000000000000000000000000000c4',
      claimer: '0x00000000000000000000000000000000000000a1',
      currency: { address: '0x1514000000000000000000000000000000000000', symbol: 'WIP' },
      claimable: '2',
      waitingPart: '0',
    },
  ],
  sharesWithoutCurrency: [
    { ipId: '0x00000000000000000000000000000000000000c3', claimer: '0x00000000000000000000000000000000000000a1' },
    { ipId: '0x00000000000000000000000000000000000000c4', claimer: '0x00000000000000000000000000000000000000a1' },
  ],
  errors: [
    { ipId: '0x00000000000000000000000000000000000000c3' },
    { ipId: '0x00000000000000000000000000000000000000c4' },
  ],
  walletWip: '0',
  parked: [{ ipId: '0x00000000000000000000000000000000000000c4', amount: '5' }],
};

describe('filterForWork', () => {
  it('keeps every row of the asked work and drops the others, case-insensitively', () => {
    const filtered = filterForWork(body, '0x00000000000000000000000000000000000000C3');
    assert.equal(filtered.holdings.length, 1);
    assert.equal(filtered.holdings[0].ipId, '0x00000000000000000000000000000000000000c3');
    assert.equal(filtered.sharesWithoutCurrency.length, 1);
    assert.equal(filtered.errors.length, 1);
    assert.equal(filtered.parked.length, 0);
    assert.equal(filtered.wallet, body.wallet);
    assert.equal(filtered.block, body.block);
  });
});

describe('resolveVolemApiUrl', () => {
  it('uses the configured URL, then the environment, then localhost', () => {
    assert.equal(resolveVolemApiUrl(makeConfig({ volemApiUrl: 'https://volem.example' })), 'https://volem.example');
    const previous = process.env.VOLEM_API_URL;
    process.env.VOLEM_API_URL = 'http://127.0.0.1:3011';
    assert.equal(resolveVolemApiUrl(makeConfig()), 'http://127.0.0.1:3011');
    delete process.env.VOLEM_API_URL;
    assert.equal(resolveVolemApiUrl(makeConfig()), 'http://localhost:3010');
    if (previous !== undefined) process.env.VOLEM_API_URL = previous;
  });
});

describe('runAuthorPayout', () => {
  const WIP = '0x1514000000000000000000000000000000000000';
  const owner = '0x00000000000000000000000000000000000000a1';
  const ipAccount = '0x00000000000000000000000000000000000000c3';
  const claimTxHash = `0x${'11'.repeat(32)}`;
  const payoutHash = `0x${'ab'.repeat(32)}`;
  const claims = [{ token: WIP, amount: BigInt(12) }];

  const preparedTransaction = () => {
    const expected = encodeAuthorPayout({ ipAccount, owner, claims });
    assert(expected);
    return {
      chainId: 1315,
      to: ipAccount,
      data: expected.data,
      value: '0',
      nonce: '3',
      calldataHash: keccak256(expected.data),
      anchorBlock: '100',
      claims: [{ token: WIP, amount: '12' }],
    };
  };
  const fakeClient = (status: 'success' | 'reverted') =>
    ({ getTransactionCount: async () => 3, waitForTransactionReceipt: async () => ({ status }) }) as never;
  const fakeWallet = { sendTransaction: async () => payoutHash } as never;

  const run = async (status: 'success' | 'reverted') => {
    const calls: Array<Record<string, unknown>> = [];
    const payoutAction = async (body: Record<string, unknown>) => {
      calls.push(body);
      return body.action === 'prepare'
        ? { status: 'PREPARED', transaction: preparedTransaction() }
        : { status: 'CLOSED' };
    };
    const result = await runAuthorPayout({
      client: fakeClient(status),
      wallet: fakeWallet,
      sender: owner,
      ipAccount,
      claimTxHash,
      claims,
      payoutAction,
    });
    return { calls, result };
  };

  it('resolves a reverted payout with its hash before reporting the revert', async () => {
    const { calls, result } = await run('reverted');
    assert.equal(result.reverted, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { action: 'resolve', ipId: ipAccount, claimTxHash, txHash: payoutHash });
  });

  it('resolves a successful payout and reports it as settled', async () => {
    const { calls, result } = await run('success');
    assert.equal(result.reverted, false);
    assert.equal(result.hash, payoutHash);
    assert.deepEqual(calls[1], { action: 'resolve', ipId: ipAccount, claimTxHash, txHash: payoutHash });
  });
});
