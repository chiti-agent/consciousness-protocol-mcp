// generated from volem/lib/web3/story-protocol/royalty-batch.ts, do not edit
import { type Address, type Hex, decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, zeroAddress } from 'viem';

import {
  type AncestorRoyaltyEdge,
  MULTICALL3_ADDRESS,
  royaltyAggregateAbi,
  royaltyModuleContractAddress,
  type WaitingRoyaltyEdge,
  encodeRoyaltyPush,
} from './royalty-push.generated.js';

/**
 * The WIP token, pinned like the Story contracts above it. `WIPContractAddress`
 * in `lib/web3/contracts/addresses.ts` reads the same value from the SDK; the
 * shared module cannot import the SDK because it is copied into the client MCP.
 */
export const WIP_TOKEN_ADDRESS = '0x1514000000000000000000000000000000000000' as const;

/** At most this many pushes go into one U15 batch (Q3, I2); the rest stays waiting. */
export const MAX_SOFT_BATCH_PUSHES = 40;

export const royaltyAggregateValueAbi = parseAbi([
  'function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

export const ipAccountBatchAbi = parseAbi([
  'function executeBatch((address target, uint256 value, bytes data)[] calls, uint8 operation) payable returns (bytes[] results)',
]);

export const wipBatchAbi = parseAbi([
  'function deposit() payable',
  'function withdraw(uint256 value)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export const royaltyTokenTransferAbi = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);

export const royaltyPaymentModuleAbi = parseAbi([
  'function payRoyaltyOnBehalf(address receiverIpId, address payerIpId, address token, uint256 amount)',
]);

export const royaltyVaultClaimAbi = parseAbi([
  'function claimRevenueOnBehalf(address account, address token) returns (uint256)',
]);

export type SoftBatchCall = { target: Address; data: Hex; value?: bigint };

/** A push call with its priority; the planner keeps the highest ranks and drops from the end. */
export type RankedRoyaltyPush = { target: Address; data: Hex; rank: bigint };

export type SoftBatchPlan = { calldata: Hex; gas: bigint; pushes: RankedRoyaltyPush[] };

type BatchPlanReader = {
  client: {
    call(params: {
      to: Address;
      account: Address;
      blockNumber: bigint;
      data: Hex;
      value?: bigint;
      gas?: bigint;
    }): Promise<{ data?: Hex }>;
    estimateGas(params: {
      to: Address;
      account: Address;
      blockNumber: bigint;
      data: Hex;
      value?: bigint;
    }): Promise<bigint>;
    getBlock(params: { blockNumber: bigint }): Promise<{ gasLimit: bigint }>;
  };
  blockNumber: bigint;
};

type BatchKind = 'aggregate3' | 'aggregate3Value';

type AssembledCall = { target: Address; data: Hex; value: bigint; allowFailure: boolean };

export type SoftBatchRequest = {
  kind: BatchKind;
  account: Address;
  value?: bigint;
  required: readonly SoftBatchCall[];
  pushes: readonly RankedRoyaltyPush[];
  /** Calls whose usefulness depends on the kept pushes; rebuilt after every trim. */
  follow?: (keptPushes: readonly RankedRoyaltyPush[]) => readonly SoftBatchCall[];
};

const encodeBatch = (kind: BatchKind, calls: readonly AssembledCall[]): Hex =>
  kind === 'aggregate3'
    ? encodeFunctionData({
        abi: royaltyAggregateAbi,
        functionName: 'aggregate3',
        args: [calls.map((call) => ({ target: call.target, allowFailure: call.allowFailure, callData: call.data }))],
      })
    : encodeFunctionData({
        abi: royaltyAggregateValueAbi,
        functionName: 'aggregate3Value',
        args: [
          calls.map((call) => ({
            target: call.target,
            allowFailure: call.allowFailure,
            value: call.value,
            callData: call.data,
          })),
        ],
      });

const decodeBatch = (kind: BatchKind, data: Hex) =>
  kind === 'aggregate3'
    ? decodeFunctionResult({ abi: royaltyAggregateAbi, functionName: 'aggregate3', data })
    : decodeFunctionResult({ abi: royaltyAggregateValueAbi, functionName: 'aggregate3Value', data });

const callKey = ({ target, data }: SoftBatchCall): string => `${target.toLowerCase()}:${data.toLowerCase()}`;

/** The batch plan's gas for required calls: the strict estimate plus 1 % (P5, Q-A). */
export const withRequiredGasMargin = (estimate: bigint): bigint => (estimate * BigInt(101)) / BigInt(100) + BigInt(1);

const assemble = (request: SoftBatchRequest, pushes: readonly RankedRoyaltyPush[], follow: readonly SoftBatchCall[]) => [
  ...request.required.map((call) => ({
    target: call.target,
    data: call.data,
    value: call.value ?? BigInt(0),
    allowFailure: false,
  })),
  ...pushes.map((push) => ({ target: push.target, data: push.data, value: BigInt(0), allowFailure: true })),
  ...follow.map((call) => ({
    target: call.target,
    data: call.data,
    value: call.value ?? BigInt(0),
    allowFailure: true,
  })),
];

const planAtSize = async (
  reader: BatchPlanReader,
  request: SoftBatchRequest,
  initialPushes: readonly RankedRoyaltyPush[],
): Promise<SoftBatchPlan | null> => {
  let pushes = [...initialPushes];
  const droppedFollow = new Set<string>();
  const block = await reader.client.getBlock({ blockNumber: reader.blockNumber });
  const gasCap = block.gasLimit / BigInt(3);
  let limitRetries = 0;
  for (let step = 0; step < 64; step++) {
    const follow = (request.follow?.(pushes) ?? []).filter((call) => !droppedFollow.has(callKey(call)));
    const calls = assemble(request, pushes, follow);
    if (calls.length === 0) return null;
    const simulate = async (gas?: bigint) => {
      const { data } = await reader.client.call({
        to: MULTICALL3_ADDRESS,
        account: request.account,
        blockNumber: reader.blockNumber,
        data: encodeBatch(request.kind, calls),
        ...(request.value !== undefined ? { value: request.value } : {}),
        ...(gas !== undefined ? { gas } : {}),
      });
      if (!data) throw new Error('The batch simulation returned no data.');
      const results = decodeBatch(request.kind, data);
      if (results.length !== calls.length) throw new Error('The batch simulation returned a shorter result list.');
      return results;
    };
    const requiredCount = request.required.length;
    const pushCount = pushes.length;
    // (2) Simulate the whole soft batch and drop every soft call that fails.
    const simulated = await simulate();
    let changed = false;
    const failedPush = pushes.map((_, index) => !simulated[requiredCount + index].success);
    if (failedPush.some(Boolean)) {
      pushes = pushes.filter((_, index) => !failedPush[index]);
      changed = true;
    }
    follow.forEach((call, index) => {
      if (!simulated[requiredCount + pushCount + index].success) {
        droppedFollow.add(callKey(call));
        changed = true;
      }
    });
    if (changed) {
      limitRetries = 0;
      continue;
    }
    // (3) Estimate gas for the same batch with every call required, plus 1 %.
    const estimate = await reader.client.estimateGas({
      to: MULTICALL3_ADDRESS,
      account: request.account,
      blockNumber: reader.blockNumber,
      data: encodeBatch(request.kind, calls.map((call) => ({ ...call, allowFailure: false }))),
      ...(request.value !== undefined ? { value: request.value } : {}),
    });
    const gas = withRequiredGasMargin(estimate);
    // (5) Keep the batch within a third of the live block; the lowest-ranked push goes first.
    if (gas > gasCap) {
      if (pushes.length === 0) return null;
      pushes = pushes.slice(0, -1);
      limitRetries = 0;
      continue;
    }
    // (4) Simulate the exact soft calldata at the planned limit; drop what the limit starves and repeat once.
    const recheck = await simulate(gas);
    const failedAtLimit = calls.some((call, index) => call.allowFailure && !recheck[index].success);
    if (!failedAtLimit) return { calldata: encodeBatch(request.kind, calls), gas, pushes };
    if (limitRetries > 0) return null;
    limitRetries += 1;
    const keepPush = pushes.map((_, index) => recheck[requiredCount + index].success);
    follow.forEach((call, index) => {
      if (!recheck[requiredCount + pushCount + index].success) droppedFollow.add(callKey(call));
    });
    pushes = pushes.filter((_, index) => keepPush[index]);
  }
  return null;
};

/**
 * The U15 batch plan: simulate the whole soft batch, drop failing calls, take
 * the strict estimate plus 1 %, re-simulate at that limit, trim the lowest-ranked
 * pushes to 40 and to a third of the block, and simulate the exact final calldata.
 * `null` means "use the plain action": the payment or the claim without pushes.
 */
export const planSoftBatch = async (
  reader: BatchPlanReader,
  request: SoftBatchRequest,
): Promise<SoftBatchPlan | null> => {
  let pushes = request.pushes.slice(0, MAX_SOFT_BATCH_PUSHES);
  for (let trim = 0; trim < 4; trim++) {
    try {
      return await planAtSize(reader, request, pushes);
    } catch {
      // A batch the node cannot simulate within its gas envelope is retried smaller.
      if (pushes.length === 0) return null;
      pushes = pushes.slice(0, Math.floor(pushes.length / 2));
    }
  }
  return null;
};

/** Holder's part of each waiting edge, largest first; a part that rounds to zero is not pushed. */
export const rankHolderRoyaltyPushes = (
  product: Address,
  waiting: readonly WaitingRoyaltyEdge[],
  share: { balance: bigint; totalSupply: bigint },
): RankedRoyaltyPush[] => {
  if (share.balance <= BigInt(0) || share.totalSupply <= BigInt(0)) return [];
  return waiting
    .map(({ edge, amount }) => {
      const { target, data } = encodeRoyaltyPush(product, edge);
      return { target, data, rank: (amount * share.balance) / share.totalSupply };
    })
    .filter((push) => push.rank > BigInt(0))
    .sort((left, right) => (left.rank === right.rank ? 0 : left.rank > right.rank ? -1 : 1));
};

/** Payment pushes, nearest ancestor first; the ancestor walk already returns that order. */
export const rankPaymentRoyaltyPushes = (
  receiver: Address,
  edges: readonly AncestorRoyaltyEdge[],
): RankedRoyaltyPush[] =>
  edges.map((edge, index) => {
    const { target, data } = encodeRoyaltyPush(edge.ancestor, {
      descendant: getAddress(receiver),
      policy: edge.policy,
      token: edge.token,
    });
    return { target, data, rank: BigInt(edges.length - index) };
  });

/**
 * A holder claim and the author's first claim step share this shape: soft pushes
 * and a soft claim per currency, claimer = the wallet or the work's IP account.
 */
export const prepareVaultClaim = async (
  reader: BatchPlanReader,
  input: {
    claimer: Address;
    vault: Address;
    currencies: readonly Address[];
    pushes: readonly RankedRoyaltyPush[];
  },
): Promise<SoftBatchPlan | null> => {
  const claimer = getAddress(input.claimer);
  const vault = getAddress(input.vault);
  const currencies = [...new Set(input.currencies.map((token) => getAddress(token)))];
  const follow = () =>
    currencies.map((token) => ({
      target: vault,
      data: encodeFunctionData({
        abi: royaltyVaultClaimAbi,
        functionName: 'claimRevenueOnBehalf',
        args: [claimer, token],
      }),
    }));
  const request: SoftBatchRequest = { kind: 'aggregate3', account: claimer, required: [], pushes: input.pushes, follow };
  return (await planSoftBatch(reader, request)) ?? (await planSoftBatch(reader, { ...request, pushes: [] }));
};

/** One transaction: wrap and approve WIP, pay the receiver, and push its ancestors, all soft except the payment. */
export const preparePayAndPush = async (
  reader: BatchPlanReader,
  input: { payer: Address; receiver: Address; amount: bigint; pushes: readonly RankedRoyaltyPush[] },
): Promise<SoftBatchPlan | null> => {
  if (input.amount <= BigInt(0)) return null;
  const request: SoftBatchRequest = {
    kind: 'aggregate3Value',
    account: getAddress(input.payer),
    value: input.amount,
    required: [
      {
        target: WIP_TOKEN_ADDRESS,
        data: encodeFunctionData({ abi: wipBatchAbi, functionName: 'deposit' }),
        value: input.amount,
      },
      {
        target: WIP_TOKEN_ADDRESS,
        data: encodeFunctionData({
          abi: wipBatchAbi,
          functionName: 'approve',
          args: [royaltyModuleContractAddress, input.amount],
        }),
      },
      {
        target: royaltyModuleContractAddress,
        data: encodeFunctionData({
          abi: royaltyPaymentModuleAbi,
          functionName: 'payRoyaltyOnBehalf',
          args: [getAddress(input.receiver), zeroAddress, WIP_TOKEN_ADDRESS, input.amount],
        }),
      },
    ],
    pushes: input.pushes,
  };
  return (await planSoftBatch(reader, request)) ?? (await planSoftBatch(reader, { ...request, pushes: [] }));
};

/**
 * The author's second signature: the IP account withdraws exactly the WIP its
 * claim receipt credited and sends it, and every other claimed currency, to the
 * owner. Money the IP account held before the claim is not touched.
 */
export const encodeAuthorPayout = (input: {
  ipAccount: Address;
  owner: Address;
  claims: readonly { token: Address; amount: bigint }[];
}): { to: Address; data: Hex } | null => {
  const owner = getAddress(input.owner);
  const amounts = new Map<Address, bigint>();
  for (const { token, amount } of input.claims) {
    if (amount <= BigInt(0)) continue;
    const address = getAddress(token);
    amounts.set(address, (amounts.get(address) ?? BigInt(0)) + amount);
  }
  const wip = amounts.get(WIP_TOKEN_ADDRESS) ?? BigInt(0);
  const calls: { target: Address; value: bigint; data: Hex }[] = [];
  for (const [token, amount] of amounts) {
    if (token === WIP_TOKEN_ADDRESS) continue;
    calls.push({
      target: token,
      value: BigInt(0),
      data: encodeFunctionData({ abi: royaltyTokenTransferAbi, functionName: 'transfer', args: [owner, amount] }),
    });
  }
  if (wip > BigInt(0)) {
    calls.unshift(
      {
        target: WIP_TOKEN_ADDRESS,
        value: BigInt(0),
        data: encodeFunctionData({ abi: wipBatchAbi, functionName: 'withdraw', args: [wip] }),
      },
      { target: owner, value: wip, data: '0x' },
    );
  }
  if (calls.length === 0) return null;
  return {
    to: getAddress(input.ipAccount),
    data: encodeFunctionData({ abi: ipAccountBatchAbi, functionName: 'executeBatch', args: [calls, 0] }),
  };
};
