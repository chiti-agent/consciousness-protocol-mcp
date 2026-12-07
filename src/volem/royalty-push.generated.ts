// generated from volem/lib/web3/story-protocol/royalty-push.ts, do not edit
import {
  type Address,
  type Hex,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  parseAbi,
  toFunctionSelector,
  zeroAddress,
} from 'viem';

// Pinned Story Aeneid contracts. The same discovery code and addresses are used by both wallets.
export const licenseRegistryAddress = '0x529a750E02d8E2f15649c13D69a465286a780e24' as const;
export const PILicenseTemplateAddress = '0x2E896b0b2Fdb7457499B56AAaA4AE55BCB4Cd316' as const;
export const royaltyModuleContractAddress = '0xD2f60c40fEbccf6311f8B47c4f2Ec6b040400086' as const;
export const ROYALTY_POLICY_LAP = '0xBe54FB168b3c982b7AaE60dB6CF75Bd8447b390E' as const;
export const ROYALTY_POLICY_LRP = '0x9156e603C949481883B1d3355c6f1132D191fC41' as const;
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;
export const SHARE_UNITS_PER_PERCENT = 1_000_000;
export const MAX_PENDING_ROYALTY_PUSHES = 40;
export const MAX_ELIGIBLE_ROYALTY_PUSHES_WITH_SOFT_CALLS = 40;

export const royaltyAggregateAbi = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

export const royaltyPushPolicyAbi = parseAbi([
  'function getPolicyRoyalty(address ipId, address ancestorIpId) returns (uint32)',
  'function transferToVault(address ipId, address ancestorIpId, address token) returns (uint256)',
]);

export const shareVaultAbi = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function tokens() view returns (address[])',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

export const shareRoyaltyModuleAbi = parseAbi([
  'function ipRoyaltyVaults(address ipId) view returns (address)',
  'function accumulatedRoyaltyPolicies(address ipId) view returns (address[])',
]);

export const royaltyDerivativeRegistryAbi = parseAbi([
  'function getDerivativeIpCount(address parentIpId) view returns (uint256)',
  'function getDerivativeIp(address parentIpId, uint256 index) view returns (address)',
  'function getParentIpCount(address childIpId) view returns (uint256)',
  'function getParentIp(address childIpId, uint256 index) view returns (address parentIpId)',
  'function getParentLicenseTerms(address childIpId, address parentIpId) view returns (address licenseTemplate, uint256 licenseTermsId)',
]);

const policies = new Map<Address, Hex>([
  [getAddress(ROYALTY_POLICY_LAP), toFunctionSelector('RoyaltyPolicyLAP__ZeroClaimableRoyalty()')],
  [getAddress(ROYALTY_POLICY_LRP), toFunctionSelector('RoyaltyPolicyLRP__ZeroClaimableRoyalty()')],
]);
// Both deployed policies can ask the royalty vault to transfer zero after the edge is drained.
const vaultZeroAmount = toFunctionSelector('IpRoyaltyVault__ZeroAmount()');

export const isShareRoyaltyPolicy = (policy: Address): boolean => policies.has(getAddress(policy));

export const isZeroClaimableRoyalty = (policy: Address, revertData: Hex): boolean => {
  const selector = policies.get(getAddress(policy));
  const data = revertData.toLowerCase();
  return selector !== undefined && (data === vaultZeroAmount || data === selector);
};

export type RoyaltyEdge = { descendant: Address; policy: Address; token: Address };

export const royaltyEdgeKey = ({ descendant, policy, token }: RoyaltyEdge): string =>
  [descendant, policy, token].map((address) => address.toLowerCase()).join(':');

/** A payment edge points from the receiver to one of its ancestors; the policy is the receiver's. */
export type AncestorRoyaltyEdge = {
  descendant: Address;
  ancestor: Address;
  policy: Address;
  token: Address;
};

export const ancestorRoyaltyEdgeKey = ({ descendant, ancestor, policy, token }: AncestorRoyaltyEdge): string =>
  [descendant, ancestor, policy, token].map((address) => address.toLowerCase()).join(':');

export const encodeRoyaltyPush = (product: Address, edge: RoyaltyEdge) => ({
  target: edge.policy,
  data: encodeFunctionData({
    abi: royaltyPushPolicyAbi,
    functionName: 'transferToVault',
    args: [edge.descendant, product, edge.token],
  }),
});

export const MAX_ROYALTY_TREE_WORKS = 1_000;
const CALLS_PER_CHUNK = 32;
const CHUNKS_IN_FLIGHT = 4;
const CALLS_PER_WAVE = CALLS_PER_CHUNK * CHUNKS_IN_FLIGHT;

type RoyaltyPushErrorCode =
  | 'SHARE_CHAIN_UNAVAILABLE'
  | 'SHARE_UNKNOWN_POLICY'
  | 'SHARE_TREE_TOO_LARGE'
  | 'SHARE_TOO_MANY_PENDING';

export class RoyaltyPushError extends Error {
  constructor(
    readonly code: RoyaltyPushErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RoyaltyPushError';
  }
}

const chainUnavailable = (cause?: unknown) =>
  new RoyaltyPushError('SHARE_CHAIN_UNAVAILABLE', 'The chain could not verify all royalty payments.', {
    cause,
  });

const treeTooLarge = (direction: 'descendants' | 'ancestors') =>
  new RoyaltyPushError(
    'SHARE_TREE_TOO_LARGE',
    direction === 'descendants'
      ? 'The product has more than 1,000 derivative works.'
      : 'The work has more than 1,000 ancestor works.',
  );

const unknownPolicy = () =>
  new RoyaltyPushError(
    'SHARE_UNKNOWN_POLICY',
    'A derivative uses a licence or royalty policy this transfer cannot verify.',
  );

type PinnedRoyaltyReader = {
  client: {
    call(params: { to: Address; account: Address; blockNumber: bigint; data: Hex }): Promise<{ data?: Hex }>;
  };
  product: Address;
  blockNumber: bigint;
};
type ChainCall = { target: Address; data: Hex };
type CallResult = { success: boolean; returnData: Hex };

/** A soft Multicall3 round: calls go in chunks of 32, four chunks in flight. */
export type PinnedCallReader = {
  client: {
    call(params: { to: Address; account: Address; blockNumber: bigint; data: Hex }): Promise<{ data?: Hex }>;
  };
  account: Address;
  blockNumber: bigint;
};

export const readPinnedCalls = async (
  reader: PinnedCallReader,
  calls: readonly ChainCall[],
): Promise<CallResult[]> => {
  const callChunk = async (chunk: readonly ChainCall[]): Promise<readonly CallResult[]> => {
    const { data } = await reader.client.call({
      to: MULTICALL3_ADDRESS,
      account: reader.account,
      blockNumber: reader.blockNumber,
      data: encodeFunctionData({
        abi: royaltyAggregateAbi,
        functionName: 'aggregate3',
        args: [chunk.map(({ target, data: callData }) => ({ target, allowFailure: true, callData }))],
      }),
    });
    if (!data) throw new Error('The multicall returned no data.');
    const results = decodeFunctionResult({ abi: royaltyAggregateAbi, functionName: 'aggregate3', data });
    if (results.length !== chunk.length) throw new Error('The multicall returned a shorter result list.');
    return results;
  };
  const results: CallResult[] = [];
  for (let offset = 0; offset < calls.length; offset += CALLS_PER_WAVE) {
    const wave = calls.slice(offset, offset + CALLS_PER_WAVE);
    const chunks: Promise<readonly CallResult[]>[] = [];
    for (let index = 0; index < wave.length; index += CALLS_PER_CHUNK) {
      chunks.push(callChunk(wave.slice(index, index + CALLS_PER_CHUNK)));
    }
    for (const chunk of await Promise.all(chunks)) results.push(...chunk);
  }
  return results;
};

const callRoyalty = async (reader: PinnedRoyaltyReader, calls: readonly ChainCall[]): Promise<CallResult[]> => {
  try {
    return await readPinnedCalls(
      { client: reader.client, account: reader.product, blockNumber: reader.blockNumber },
      calls,
    );
  } catch (cause) {
    throw chainUnavailable(cause);
  }
};

const strict = (result: CallResult): Hex => {
  if (!result.success) throw chainUnavailable();
  return result.returnData;
};

function* registryIndexWaves(
  groups: readonly { ipId: Address; count: number }[],
  functionName: 'getDerivativeIp' | 'getParentIp',
) {
  let wave: (ChainCall & { ipId: Address })[] = [];
  for (const { ipId, count } of groups) {
    for (let index = 0; index < count; index++) {
      wave.push({
        ipId,
        target: licenseRegistryAddress,
        data: encodeFunctionData({
          abi: royaltyDerivativeRegistryAbi,
          functionName,
          args: [ipId, BigInt(index)],
        }),
      });
      if (wave.length === CALLS_PER_WAVE) {
        yield wave;
        wave = [];
      }
    }
  }
  if (wave.length > 0) yield wave;
}

type RoyaltyTreeDirection = 'descendants' | 'ancestors';

const walkRoyaltyTree = async (
  reader: PinnedRoyaltyReader,
  direction: RoyaltyTreeDirection,
): Promise<Address[]> => {
  const root = getAddress(reader.product);
  const visited = new Set<Address>([root]);
  let level = [root];
  const countFn = direction === 'descendants' ? 'getDerivativeIpCount' : 'getParentIpCount';
  const nodeFn = direction === 'descendants' ? 'getDerivativeIp' : 'getParentIp';
  while (level.length > 0) {
    const counts = await callRoyalty(
      reader,
      level.map((parent) => ({
        target: licenseRegistryAddress,
        data: encodeFunctionData({
          abi: royaltyDerivativeRegistryAbi,
          functionName: countFn,
          args: [parent],
        }),
      })),
    );
    const groups = counts.map((result, parentIndex) => {
      const count = decodeFunctionResult({
        abi: royaltyDerivativeRegistryAbi,
        functionName: countFn,
        data: strict(result),
      });
      if (count > BigInt(MAX_ROYALTY_TREE_WORKS)) throw treeTooLarge(direction);
      return { ipId: level[parentIndex], count: Number(count) };
    });
    const next: Address[] = [];
    for (const wave of registryIndexWaves(groups, nodeFn)) {
      for (const result of await callRoyalty(reader, wave)) {
        const node = getAddress(
          decodeFunctionResult({
            abi: royaltyDerivativeRegistryAbi,
            functionName: nodeFn,
            data: strict(result),
          }),
        );
        if (node === zeroAddress) throw chainUnavailable();
        if (visited.has(node)) continue;
        visited.add(node);
        if (visited.size > MAX_ROYALTY_TREE_WORKS + 1) throw treeTooLarge(direction);
        next.push(node);
      }
    }
    level = next;
  }
  return [...visited].slice(1);
};

/** Every derivative of the reader's product, breadth-first. `reader.product` is the root. */
export const walkRoyaltyDescendants = (reader: PinnedRoyaltyReader): Promise<Address[]> =>
  walkRoyaltyTree(reader, 'descendants');

/** Every ancestor of the reader's product, nearest first. `reader.product` is the root. */
export const walkRoyaltyAncestors = (reader: PinnedRoyaltyReader): Promise<Address[]> =>
  walkRoyaltyTree(reader, 'ancestors');

const checkDerivativeTemplates = async (
  reader: PinnedRoyaltyReader,
  descendants: readonly Address[],
): Promise<void> => {
  const counts = await callRoyalty(
    reader,
    descendants.map((child) => ({
      target: licenseRegistryAddress,
      data: encodeFunctionData({
        abi: royaltyDerivativeRegistryAbi,
        functionName: 'getParentIpCount',
        args: [child],
      }),
    })),
  );
  const groups = counts.map((result, childIndex) => {
    if (!result.success) throw unknownPolicy();
    const count = decodeFunctionResult({
      abi: royaltyDerivativeRegistryAbi,
      functionName: 'getParentIpCount',
      data: result.returnData,
    });
    if (count === BigInt(0) || count > BigInt(MAX_ROYALTY_TREE_WORKS)) throw unknownPolicy();
    return { ipId: descendants[childIndex], count: Number(count) };
  });
  for (const wave of registryIndexWaves(groups, 'getParentIp')) {
    const parents = await callRoyalty(reader, wave);
    const templateCalls = parents.map((result, index) => {
      if (!result.success) throw unknownPolicy();
      const parent = decodeFunctionResult({
        abi: royaltyDerivativeRegistryAbi,
        functionName: 'getParentIp',
        data: result.returnData,
      });
      return {
        target: licenseRegistryAddress,
        data: encodeFunctionData({
          abi: royaltyDerivativeRegistryAbi,
          functionName: 'getParentLicenseTerms',
          args: [wave[index].ipId, parent],
        }),
      };
    });
    for (const result of await callRoyalty(reader, templateCalls)) {
      if (!result.success) throw unknownPolicy();
      const [template] = decodeFunctionResult({
        abi: royaltyDerivativeRegistryAbi,
        functionName: 'getParentLicenseTerms',
        data: result.returnData,
      });
      if (getAddress(template) !== getAddress(PILicenseTemplateAddress)) throw unknownPolicy();
    }
  }
};

type RoyaltyCurrency = { descendant: Address; token: Address };

const readCandidates = async (reader: PinnedRoyaltyReader, descendants: readonly Address[]) => {
  const policyResults = await callRoyalty(
    reader,
    descendants.map((child) => ({
      target: royaltyModuleContractAddress,
      data: encodeFunctionData({
        abi: shareRoyaltyModuleAbi,
        functionName: 'accumulatedRoyaltyPolicies',
        args: [child],
      }),
    })),
  );
  const policies = policyResults.map((result) => {
    const list = decodeFunctionResult({
      abi: shareRoyaltyModuleAbi,
      functionName: 'accumulatedRoyaltyPolicies',
      data: strict(result),
    });
    if (list.some((policy) => !isShareRoyaltyPolicy(policy))) throw unknownPolicy();
    return [...new Set(list.map((policy) => getAddress(policy)))];
  });
  await checkDerivativeTemplates(reader, descendants);

  const vaults = (
    await callRoyalty(
      reader,
      descendants.map((child) => ({
        target: royaltyModuleContractAddress,
        data: encodeFunctionData({
          abi: shareRoyaltyModuleAbi,
          functionName: 'ipRoyaltyVaults',
          args: [child],
        }),
      })),
    )
  ).flatMap((result, index) => {
    const address = getAddress(
      decodeFunctionResult({
        abi: shareRoyaltyModuleAbi,
        functionName: 'ipRoyaltyVaults',
        data: strict(result),
      }),
    );
    return address === zeroAddress ? [] : [{ address, descendant: descendants[index], policies: policies[index] }];
  });
  const tokenResults = await callRoyalty(
    reader,
    vaults.map(({ address }) => ({
      target: address,
      data: encodeFunctionData({ abi: shareVaultAbi, functionName: 'tokens' }),
    })),
  );
  const currencies: RoyaltyCurrency[] = [];
  const candidates: RoyaltyEdge[] = [];
  const policyChecks: Array<{ descendant: Address; policy: Address; tokens: readonly Address[] }> = [];
  tokenResults.forEach((result, index) => {
    const { descendant, policies: childPolicies } = vaults[index];
    const addresses = decodeFunctionResult({
      abi: shareVaultAbi,
      functionName: 'tokens',
      data: strict(result),
    });
    const tokens = [...new Set(addresses.map((token) => getAddress(token)))];
    if (tokens.includes(zeroAddress)) throw chainUnavailable();
    for (const token of tokens) currencies.push({ descendant, token });
    if (tokens.length > 0) {
      for (const policy of childPolicies) policyChecks.push({ descendant, policy, tokens });
    }
  });
  const eligibility = await callRoyalty(
    reader,
    policyChecks.map(({ descendant, policy }) => ({
      target: policy,
      data: encodeFunctionData({
        abi: royaltyPushPolicyAbi,
        functionName: 'getPolicyRoyalty',
        args: [descendant, reader.product],
      }),
    })),
  );
  eligibility.forEach((result, index) => {
    const share = decodeFunctionResult({
      abi: royaltyPushPolicyAbi,
      functionName: 'getPolicyRoyalty',
      data: strict(result),
    });
    if (share === 0) return;
    const { descendant, policy, tokens } = policyChecks[index];
    for (const token of tokens) candidates.push({ descendant, policy, token });
  });
  return { currencies, eligible: candidates };
};

export type WaitingRoyaltyEdge = { edge: RoyaltyEdge; amount: bigint };

/**
 * Simulates each push once and decodes what `transferToVault` would move.
 * A zero-claimable revert means the edge holds nothing; any other revert is a
 * chain read the caller cannot trust. A successful call with a zero return is
 * kept here and filtered by the caller that computes a holder's part.
 */
export const probeWaitingRoyaltyEdges = async (
  reader: PinnedRoyaltyReader,
  edges: readonly RoyaltyEdge[],
): Promise<WaitingRoyaltyEdge[]> => {
  const outcomes = await callRoyalty(
    reader,
    edges.map((edge) => encodeRoyaltyPush(reader.product, edge)),
  );
  const waiting: WaitingRoyaltyEdge[] = [];
  outcomes.forEach((outcome, index) => {
    if (!outcome.success) {
      if (isZeroClaimableRoyalty(edges[index].policy, outcome.returnData)) return;
      throw chainUnavailable();
    }
    let amount: bigint;
    try {
      amount = decodeFunctionResult({
        abi: royaltyPushPolicyAbi,
        functionName: 'transferToVault',
        data: outcome.returnData,
      });
    } catch (cause) {
      throw chainUnavailable(cause);
    }
    waiting.push({ edge: edges[index], amount });
  });
  return waiting;
};

export const probePendingRoyaltyEdges = async (
  reader: PinnedRoyaltyReader,
  edges: readonly RoyaltyEdge[],
): Promise<RoyaltyEdge[]> =>
  (await probeWaitingRoyaltyEdges(reader, edges)).map(({ edge }) => edge);

/**
 * The receiver's payment edges: every ancestor whose royalty in one of the
 * receiver's policies is above zero, nearest first. A policy that does not
 * answer for an ancestor contributes no edge, so an unknown or unreadable pair
 * never blocks the payment itself.
 */
export const readPaymentRoyaltyEdges = async (
  reader: PinnedRoyaltyReader,
  token: Address,
): Promise<AncestorRoyaltyEdge[]> => {
  const receiver = getAddress(reader.product);
  const ancestors = await walkRoyaltyAncestors(reader);
  if (ancestors.length === 0) return [];
  const [policyResult] = await callRoyalty(reader, [
    {
      target: royaltyModuleContractAddress,
      data: encodeFunctionData({
        abi: shareRoyaltyModuleAbi,
        functionName: 'accumulatedRoyaltyPolicies',
        args: [receiver],
      }),
    },
  ]);
  const policies = [
    ...new Set(
      decodeFunctionResult({
        abi: shareRoyaltyModuleAbi,
        functionName: 'accumulatedRoyaltyPolicies',
        data: strict(policyResult),
      }).map((policy) => getAddress(policy)),
    ),
  ].filter(isShareRoyaltyPolicy);
  if (policies.length === 0) return [];
  const pairs = ancestors.flatMap((ancestor) => policies.map((policy) => ({ ancestor, policy })));
  const royalties = await callRoyalty(
    reader,
    pairs.map(({ ancestor, policy }) => ({
      target: policy,
      data: encodeFunctionData({
        abi: royaltyPushPolicyAbi,
        functionName: 'getPolicyRoyalty',
        args: [receiver, ancestor],
      }),
    })),
  );
  return pairs.flatMap(({ ancestor, policy }, index) => {
    const outcome = royalties[index];
    if (!outcome.success) return [];
    const share = decodeFunctionResult({
      abi: royaltyPushPolicyAbi,
      functionName: 'getPolicyRoyalty',
      data: outcome.returnData,
    });
    return share > 0 ? [{ descendant: receiver, ancestor, policy, token }] : [];
  });
};

export type RoyaltyPushInventory = {
  blockNumber: bigint;
  descendants: Address[];
  currencies: RoyaltyCurrency[];
  eligible: RoyaltyEdge[];
  pending: RoyaltyEdge[];
};

export const readRoyaltyPushInventory = async (reader: PinnedRoyaltyReader): Promise<RoyaltyPushInventory> => {
  try {
    const descendants = await walkRoyaltyDescendants(reader);
    const { currencies, eligible } = await readCandidates(reader, descendants);
    const pending = await probePendingRoyaltyEdges(reader, eligible);
    return { blockNumber: reader.blockNumber, descendants, currencies, eligible, pending };
  } catch (error) {
    if (error instanceof RoyaltyPushError) throw error;
    throw chainUnavailable(error);
  }
};

const softPushes = (inventory: RoyaltyPushInventory) => {
  if (inventory.eligible.length > MAX_ELIGIBLE_ROYALTY_PUSHES_WITH_SOFT_CALLS) return [];
  const pending = new Set(inventory.pending.map(royaltyEdgeKey));
  return inventory.eligible.filter((edge) => !pending.has(royaltyEdgeKey(edge)));
};

export const royaltyPushPlan = (inventory: RoyaltyPushInventory) => {
  if (inventory.pending.length > MAX_PENDING_ROYALTY_PUSHES) {
    throw new RoyaltyPushError(
      'SHARE_TOO_MANY_PENDING',
      'Collect the pending royalties in parts before accepting the contribution.',
    );
  }
  const { pending, ...inventoryAtPrepare } = inventory;
  return { ...inventoryAtPrepare, strict: pending, soft: softPushes(inventory) };
};

export type RoyaltyPushPlan = ReturnType<typeof royaltyPushPlan>;

const gains = <T>(before: readonly T[], after: readonly T[], key: (item: T) => string): boolean => {
  const previous = new Set(before.map(key));
  return after.some((item) => !previous.has(key(item)));
};

export const differentRoyaltyEdges = (before: readonly RoyaltyEdge[], after: readonly RoyaltyEdge[]) =>
  before.length !== after.length || gains(before, after, royaltyEdgeKey);

export const royaltyPushPlanIsStale = (plan: RoyaltyPushPlan, current: RoyaltyPushInventory): boolean =>
  differentRoyaltyEdges(plan.strict, current.pending) ||
  differentRoyaltyEdges(plan.soft, softPushes(current)) ||
  gains(plan.descendants, current.descendants, (address) => address.toLowerCase()) ||
  gains(plan.currencies, current.currencies, ({ descendant, token }) => `${descendant}:${token}`.toLowerCase()) ||
  gains(plan.eligible, current.eligible, royaltyEdgeKey);
