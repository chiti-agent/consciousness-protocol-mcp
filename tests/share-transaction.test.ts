import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkPreparedShare, checkShareVoid, readShareConsent, verifyReviewedShareConsent } from '../src/volem/share-transaction.js';
import {
  PILicenseTemplateAddress,
  ROYALTY_POLICY_LAP,
  licenseRegistryAddress,
  royaltyDerivativeRegistryAbi,
  royaltyModuleContractAddress,
  royaltyPushPolicyAbi,
  shareRoyaltyModuleAbi,
  shareVaultAbi,
} from '../src/volem/royalty-push.generated.js';

const addr = (n: string) => `0x${n.padStart(40, '0')}` as Address;
const product = addr('10');
const vault = addr('11');
const signer = addr('12');
const token = addr('13');
const policy = ROYALTY_POLICY_LAP;
const descendant = addr('15');
const descendantVault = addr('16');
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
const push = encodeFunctionData({ abi: pushAbi, functionName: 'transferToVault', args: [descendant, product, token] });
const aggregate = (target = policy) => ({
  target: multicall, value: 0n,
  data: encodeFunctionData({ abi: aggregateAbi, functionName: 'aggregate3', args: [[{ target, allowFailure: true, callData: push }]] }),
});
const operation = (...calls: { target: Address; value: bigint; data: Hex }[]) => ({
  id: 'op', attemptId: 'attempt', from: signer, to: product, value: '0', gas: '70000', nonce: '19', anchorBlock: '20',
  chainId: 1315, status: 'PREPARED', txHash: null, sendDeadline: new Date(Date.now() + 60_000).toISOString(),
  data: encodeFunctionData({ abi: batchAbi, functionName: 'executeBatch', args: [calls, 0] }),
});
const registryReply = (data: Hex, hasPendingEdge: boolean) => {
  const abi = royaltyDerivativeRegistryAbi;
  const { functionName, args } = decodeFunctionData({ abi, data });
  switch (functionName) {
    case 'getDerivativeIpCount':
      return encodeFunctionResult({ abi, functionName, result: hasPendingEdge && args[0] === product ? 1n : 0n });
    case 'getDerivativeIp':
      return encodeFunctionResult({ abi, functionName, result: descendant });
    case 'getParentIpCount':
      return encodeFunctionResult({ abi, functionName, result: 1n });
    case 'getParentIp':
      return encodeFunctionResult({ abi, functionName, result: product });
    case 'getParentLicenseTerms':
      return encodeFunctionResult({ abi, functionName, result: [PILicenseTemplateAddress, 1n] });
  }
};

const fixture = async (optionalPending = false, head = 21n, hasPendingEdge = false) => {
  const signature = await contributor.signTypedData(readShareConsent(consents).typedData);
  const reviewed = await verifyReviewedShareConsent(consents, signature, product);
  const pinned: string[] = [];
  const atHead = (name: string, actual: bigint) => {
    assert.equal(actual, head, name);
    pinned.push(name);
  };
  const rpc = {
    readContract: async ({ address, functionName, blockNumber }: { address: Address; functionName: string; blockNumber: bigint }) => {
      atHead(functionName, blockNumber);
      return ({
      ipRoyaltyVaults: vault, owner: address === consents.contribution ? contributor.address : signer,
      totalSupply: 100_000_000n, balanceOf: 55_000_000n,
      })[functionName];
    },
    getCode: async ({ blockNumber }: { blockNumber: bigint }) => { atHead('getCode', blockNumber); return undefined; },
    call: async ({ data, blockNumber }: { data: Hex; blockNumber: bigint }) => {
      const { args: [calls] } = decodeFunctionData({ abi: aggregateAbi, data });
      atHead(calls[0].target === licenseRegistryAddress ? 'registry' : 'optional probe', blockNumber);
      const result = calls.map(({ target, callData }) => {
        if (target === licenseRegistryAddress)
          return { success: true, returnData: registryReply(callData, hasPendingEdge) };
        if (target === royaltyModuleContractAddress) {
          const abi = shareRoyaltyModuleAbi;
          const { functionName } = decodeFunctionData({ abi, data: callData });
          const returnData = functionName === 'ipRoyaltyVaults'
            ? encodeFunctionResult({ abi, functionName, result: descendantVault })
            : encodeFunctionResult({ abi, functionName, result: [policy] });
          return { success: true, returnData };
        }
        if (target === descendantVault)
          return { success: true, returnData: encodeFunctionResult({ abi: shareVaultAbi, functionName: 'tokens', result: [token] }) };
        assert.equal(target, policy);
        const abi = royaltyPushPolicyAbi;
        const { functionName } = decodeFunctionData({ abi, data: callData });
        if (functionName === 'getPolicyRoyalty')
          return { success: true, returnData: encodeFunctionResult({ abi, functionName, result: 1_000_000 }) };
        return hasPendingEdge || optionalPending
          ? { success: true, returnData: encodeFunctionResult({ abi, functionName, result: 1n }) }
          : { success: false, returnData: '0xa05b90b8' as const };
      });
      return { data: encodeFunctionResult({ abi: aggregateAbi, functionName: 'aggregate3', result }) };
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      atHead('getBlock', blockNumber);
      return { gasLimit: 30_000_000n };
    },
    getBlockNumber: async () => head,
    estimateGas: async ({ blockNumber }: { blockNumber: bigint }) => { atHead('estimateGas', blockNumber); return 60_000n; },
    getTransactionCount: async () => 19,
  } as unknown as Parameters<typeof checkPreparedShare>[0]['rpc'];
  return { checkedConsent: consents, checkedBlock: '21', simulatedGas: '65000', product, signer,
    attemptId: 'attempt', reviewed, rpc, operation: operation(aggregate(), transfer()), pinned };
};

test('authorizes only the signed share with the exact prepared gas, sender, and nonce', async () => {
  const input = await fixture();
  assert.equal((await checkPreparedShare(input)).gas, 70_000n);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, gas: '64999' } }), /gas or nonce/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, nonce: '20' } }), /gas or nonce/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, to: addr('13') } }), /reviewed contribution/);
  await assert.rejects(checkPreparedShare({ ...input, operation: { ...input.operation, value: '1' } }), /reviewed contribution/);
});

test('still verifies all state at the wallet head after a slower server recheck', async () => {
  const input = await fixture(false, 26n);
  assert.equal((await checkPreparedShare(input)).gas, 70_000n);
  assert.deepEqual(input.pinned.sort(), [
    'balanceOf', 'estimateGas', 'getBlock', 'getCode', 'ipRoyaltyVaults',
    'optional probe', 'owner', 'owner', 'registry', 'totalSupply',
  ]);
  await assert.rejects(checkPreparedShare({ ...input, checkedBlock: '19' }), /reviewed contribution/);
});

test('requires a real pending royalty in the strict batch before authorizing the share', async () => {
  const input = await fixture(false, 26n, true);
  const reviewedBatch = operation({ target: policy, value: 0n, data: push }, transfer());
  assert.equal((await checkPreparedShare({ ...input, operation: reviewedBatch })).data, reviewedBatch.data);
  await assert.rejects(
    checkPreparedShare({ ...input, operation: operation(transfer()) }),
    /does not match the pending royalty payments/,
  );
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

test('requires the current contribution owner to receive the share at a wallet without code', async () => {
  const input = await fixture();
  const rpc = { ...input.rpc, readContract: async (args: Parameters<typeof input.rpc.readContract>[0]) =>
    args.functionName === 'owner' ? signer : input.rpc.readContract(args) } as typeof input.rpc;
  await assert.rejects(checkPreparedShare({ ...input, rpc }), /current wallet owner/);
  await assert.rejects(checkPreparedShare({
    ...input, rpc: { ...input.rpc, getCode: async () => '0x6000' },
  }), /current wallet owner/);
});

test('only voids the reviewed nonce with a zero-value self transaction', () => {
  const plan = { to: signer, data: '0x', value: '0', chainId: 1315, nonce: '19' };
  assert.equal(checkShareVoid(plan, signer, 19n).nonce, 19n);
  assert.throws(() => checkShareVoid(plan, signer, 20n), /reviewed nonce/);
  assert.throws(() => checkShareVoid({ ...plan, to: vault }, signer, 19n), /self-transaction/);
});
