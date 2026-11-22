import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFunctionData, encodeFunctionResult, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkPreparedShare, checkShareVoid, readShareConsent, verifyReviewedShareConsent } from '../src/volem/share-transaction.js';

const addr = (n: string) => `0x${n.padStart(40, '0')}` as Address;
const product = addr('10');
const vault = addr('11');
const signer = addr('12');
const token = addr('13');
const policy = '0xBe54FB168b3c982b7AaE60dB6CF75Bd8447b390E';
const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const contributor = privateKeyToAccount(generatePrivateKey());
const consents = {
  product, contribution: addr('14'), contributor: contributor.address,
  contributionMetadataHash: `0x${'01'.repeat(32)}`, shareUnits: 5_000_000,
  nonce: `0x${'02'.repeat(32)}`, acceptBy: '2000000000',
  grant: "Once the stated share of the product's royalty tokens reaches my wallet, I grant the owner of the product, and every later owner of it, a perpetual and irrevocable right to use my contribution in the product and to license the product with it to others.",
};
const batchAbi = parseAbi(['function executeBatch((address target,uint256 value,bytes data)[] calls,uint8 operation) payable returns (bytes[])']);
const vaultAbi = parseAbi(['function transfer(address to,uint256 amount) returns (bool)']);
const pushAbi = parseAbi(['function transferToVault(address ipId,address ancestorIpId,address token) returns (uint256)']);
const aggregateAbi = parseAbi(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])']);
const transfer = (recipient = contributor.address, amount = 5_000_000n) => ({
  target: vault, value: 0n, data: encodeFunctionData({ abi: vaultAbi, functionName: 'transfer', args: [recipient, amount] }),
});
const push = encodeFunctionData({ abi: pushAbi, functionName: 'transferToVault', args: [addr('15'), product, token] });
const aggregate = (target = policy) => ({
  target: multicall, value: 0n,
  data: encodeFunctionData({ abi: aggregateAbi, functionName: 'aggregate3', args: [[{ target, allowFailure: true, callData: push }]] }),
});
const operation = (...calls: { target: Address; value: bigint; data: Hex }[]) => ({
  id: 'op', attemptId: 'attempt', from: signer, to: product, value: '0', gas: '70000', nonce: '19', anchorBlock: '20',
  chainId: 1315, status: 'PREPARED', txHash: null, sendDeadline: new Date(Date.now() + 60_000).toISOString(),
  data: encodeFunctionData({ abi: batchAbi, functionName: 'executeBatch', args: [calls, 0] }),
});
const fixture = async (optionalPending = false) => {
  const signature = await contributor.signTypedData(readShareConsent(consents).typedData);
  const reviewed = await verifyReviewedShareConsent(consents, signature, product);
  const rpc = {
    readContract: async ({ functionName }: { functionName: string }) => ({
      ipRoyaltyVaults: vault, owner: signer, totalSupply: 100_000_000n, balanceOf: 55_000_000n,
    })[functionName],
    call: async () => ({ data: encodeFunctionResult({
      abi: aggregateAbi, functionName: 'aggregate3',
      result: [{ success: optionalPending, returnData: optionalPending ? '0x' : '0xa05b90b8' }],
    }) }),
    getBlock: async () => ({ gasLimit: 30_000_000n }),
    estimateGas: async () => 60_000n,
    getTransactionCount: async () => 19,
  } as unknown as Parameters<typeof checkPreparedShare>[0]['rpc'];
  return { checkedConsent: consents, checkedBlock: '21', simulatedGas: '65000', product, signer,
    attemptId: 'attempt', reviewed, rpc, operation: operation(aggregate(), transfer()) };
};

test('authorizes only the signed share with the exact prepared gas, sender, and nonce', async () => {
  const input = await fixture();
  assert.equal((await checkPreparedShare(input)).gas, 70_000n);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, gas: '64999' } }), /gas or nonce/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, nonce: '20' } }), /gas or nonce/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, to: addr('13') } }), /reviewed contribution/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, value: '1' } }), /reviewed contribution/);
});

test('rejects another valid consent, a different recipient, amount, vault or policy', async () => {
  const input = await fixture();
  const other = { ...consents, nonce: `0x${'03'.repeat(32)}` };
  const otherSignature = await contributor.signTypedData(readShareConsent(other).typedData);
  await verifyReviewedShareConsent(other, otherSignature, product);
  await assert.rejects(checkPreparedShare({ ...input, checkedConsent: other }), /reviewed contribution/);
  for (const wrong of [transfer(signer), transfer(contributor.address, 5_000_001n), { ...transfer(), target: token }]) {
    await assert.rejects(checkPreparedShare({ ...input, operation: operation(wrong) }), /vault transfer/);
  }
  await assert.rejects(checkPreparedShare({ ...input, operation: operation(aggregate(token), transfer()) }), /unknown royalty policy/);
  await assert.rejects(checkPreparedShare(await fixture(true)), /optional push/);
});

test('only voids the reviewed nonce with a zero-value self transaction', () => {
  const plan = { to: signer, data: '0x', value: '0', chainId: 1315, nonce: '19' };
  assert.equal(checkShareVoid(plan, signer, 19n).nonce, 19n);
  assert.throws(() => checkShareVoid(plan, signer, 20n), /reviewed nonce/);
  assert.throws(() => checkShareVoid({ ...plan, to: vault }, signer, 19n), /self-transaction/);
});
