import { type Address, type Hex, decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, hashTypedData, parseAbi, toFunctionSelector, verifyTypedData, zeroAddress } from 'viem';
import { storyAeneid } from 'viem/chains';
import { z } from 'zod';

const royaltyModule = '0xD2f60c40fEbccf6311f8B47c4f2Ec6b040400086';
const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const lap = getAddress('0xBe54FB168b3c982b7AaE60dB6CF75Bd8447b390E');
const lrp = getAddress('0x9156e603C949481883B1d3355c6f1132D191fC41');
const zeroRoyalty = new Map<Address, Hex>([
  [lap, toFunctionSelector('RoyaltyPolicyLAP__ZeroClaimableRoyalty()')],
  [lrp, toFunctionSelector('RoyaltyPolicyLRP__ZeroClaimableRoyalty()')],
]);
const vaultZero = toFunctionSelector('IpRoyaltyVault__ZeroAmount()');
const scale = BigInt(100_000_000);

const grant = "Once the stated share of the product's royalty tokens reaches my wallet, I grant the owner of the product, and every later owner of it, a perpetual and irrevocable right to use my contribution in the product and to license the product with it to others.";
const types = {
  ContributionShareConsent: [
    { name: 'product', type: 'address' }, { name: 'contribution', type: 'address' },
    { name: 'contributionMetadataHash', type: 'bytes32' }, { name: 'contributor', type: 'address' },
    { name: 'shareUnits', type: 'uint32' }, { name: 'acceptBy', type: 'uint64' },
    { name: 'nonce', type: 'bytes32' }, { name: 'grant', type: 'string' },
  ],
} as const;
const address = z.custom<Address>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value));
const bytes = z.custom<Hex>((value) => typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(value));
const bytes32 = bytes.refine((value) => value.length === 66);
const unsigned = z.string().regex(/^\d{1,78}$/).transform(BigInt);
const consentSchema = z.object({
  product: address, contribution: address, contributor: address, contributionMetadataHash: bytes32,
  shareUnits: z.number().int().min(1_000_000).max(50_000_000).refine((units) => units % 1_000_000 === 0),
  acceptBy: unsigned.refine((value) => value < (BigInt(1) << BigInt(64))), nonce: bytes32, grant: z.literal(grant),
}).strict();

const shareBatch = parseAbi(['function executeBatch((address target,uint256 value,bytes data)[] calls,uint8 operation) payable returns (bytes[])']);
const pushAbi = parseAbi(['function transferToVault(address ipId,address ancestorIpId,address token) returns (uint256)']);
const collectionAbi = parseAbi(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])']);
const vaultAbi = parseAbi([
  'function transfer(address to,uint256 amount) returns (bool)', 'function totalSupply() view returns (uint256)',
  'function balanceOf(address holder) view returns (uint256)',
]);
const royaltyModuleAbi = parseAbi(['function ipRoyaltyVaults(address ipId) view returns (address)']);
const ownerAbi = parseAbi(['function owner() view returns (address)']);

const sameAddress = (a: Address, b: Address) => getAddress(a) === getAddress(b);
const dataMatches = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
const refused = (message: string): never => { throw new Error(message); };

export const readShareConsent = (input: unknown) => {
  const message = consentSchema.parse(input);
  const typedData = {
    domain: { name: 'Volem', version: '1', chainId: storyAeneid.id }, types,
    primaryType: 'ContributionShareConsent' as const, message,
  };
  return { typedData, digest: hashTypedData(typedData) };
};

export const verifyReviewedShareConsent = async (input: unknown, signature: unknown, product: Address) => {
  const reviewed = readShareConsent(input);
  const { message } = reviewed.typedData;
  if (!sameAddress(message.product, product) || !await verifyTypedData({
    ...reviewed.typedData, address: message.contributor, signature: bytes.parse(signature),
  })) return refused('The offer has no valid consent from the contributor for this product.');
  return reviewed;
};

const callShape = z.object({ to: address, data: bytes, value: unsigned });
const preparedShape = callShape.extend({
  id: z.string().min(1), attemptId: z.string().min(1), status: z.literal('PREPARED'), from: address,
  chainId: z.literal(storyAeneid.id), gas: unsigned.refine((value) => value > BigInt(0)),
  nonce: unsigned.refine((value) => value <= BigInt(Number.MAX_SAFE_INTEGER)), sendDeadline: z.string(),
  anchorBlock: unsigned, txHash: z.null(),
}).strict();
export type SharePreparedTransaction = z.infer<typeof preparedShape>;

const readPush = (product: Address, target: Address, data: Hex) => {
  const policy = getAddress(target);
  if (!zeroRoyalty.has(policy)) return refused('The contribution transaction calls an unknown royalty policy.');
  const { args } = decodeFunctionData({ abi: pushAbi, data });
  const [descendant, ancestor, token] = args;
  if (!sameAddress(ancestor, product) || sameAddress(descendant, product) || descendant === zeroAddress || token === zeroAddress ||
      !dataMatches(data, encodeFunctionData({ abi: pushAbi, functionName: 'transferToVault', args }))) {
    return refused('The royalty call does not pay the selected product.');
  }
  return { policy, descendant, token };
};

const readCollection = (product: Address, data: Hex) => {
  const { args: [calls] } = decodeFunctionData({ abi: collectionAbi, data });
  if (calls.length < 1 || calls.length > 40 || calls.some(({ allowFailure }) => !allowFailure) ||
      !dataMatches(data, encodeFunctionData({ abi: collectionAbi, functionName: 'aggregate3', args: [calls] }))) {
    return refused('The collection does not contain the expected royalty calls.');
  }
  const edges = calls.map(({ target, callData }) => readPush(product, target, callData));
  assertDistinct(edges);
  return { edges, calls };
};

const assertDistinct = (pushes: readonly ReturnType<typeof readPush>[]) => {
  const keys = pushes.map(({ policy, descendant, token }) => `${policy}:${descendant}:${token}`.toLowerCase());
  if (new Set(keys).size !== keys.length) refused('The contribution transaction repeats a royalty push.');
};

type Rpc = Pick<ReturnType<typeof import('viem').createPublicClient>, 'readContract' | 'call' | 'getBlock' | 'estimateGas' | 'getTransactionCount'>;

export const checkPreparedShare = async (input: {
  operation: unknown; checkedBlock: unknown; simulatedGas: unknown; checkedConsent: unknown;
  reviewed: Awaited<ReturnType<typeof verifyReviewedShareConsent>>; product: Address; signer: Address; attemptId: string; rpc: Rpc;
}): Promise<SharePreparedTransaction> => {
  const { rpc, product, signer } = input;
  const operation = preparedShape.parse(input.operation);
  const blockNumber = unsigned.parse(input.checkedBlock);
  const { message: consent } = input.reviewed.typedData;
  if (readShareConsent(input.checkedConsent).digest !== input.reviewed.digest ||
      !sameAddress(operation.to, product) || !sameAddress(operation.from, signer) ||
      operation.value !== BigInt(0) || operation.attemptId !== input.attemptId || blockNumber < operation.anchorBlock ||
      !Number.isFinite(Date.parse(operation.sendDeadline)) || Date.parse(operation.sendDeadline) <= Date.now()) {
    return refused('The prepared transaction differs from the reviewed contribution and product.');
  }
  const { args: [calls, kind] } = decodeFunctionData({ abi: shareBatch, data: operation.data });
  if (kind !== 0 || calls.length < 1 || calls.length > 42 || calls.some(({ value }) => value !== BigInt(0)) ||
      !dataMatches(operation.data, encodeFunctionData({ abi: shareBatch, functionName: 'executeBatch', args: [calls, kind] }))) {
    return refused('The contribution transaction is not a standard zero-value share batch.');
  }
  const [vault, owner] = await Promise.all([
    rpc.readContract({ address: royaltyModule, abi: royaltyModuleAbi, functionName: 'ipRoyaltyVaults', args: [product], blockNumber }),
    rpc.readContract({ address: product, abi: ownerAbi, functionName: 'owner', blockNumber }),
  ]);
  if (vault === zeroAddress || !sameAddress(owner, signer)) return refused('The local wallet no longer owns the product or its vault is unavailable.');
  const [supply, balance] = await Promise.all([
    rpc.readContract({ address: vault, abi: vaultAbi, functionName: 'totalSupply', blockNumber }),
    rpc.readContract({ address: vault, abi: vaultAbi, functionName: 'balanceOf', args: [product], blockNumber }),
  ]);
  const scaled = supply * BigInt(consent.shareUnits);
  const amount = scaled / scale;
  const transfer = calls[calls.length - 1];
  if (amount <= BigInt(0) || scaled % scale !== BigInt(0) || (balance - amount) * BigInt(2) < supply ||
      !sameAddress(transfer.target, vault) || !dataMatches(transfer.data, encodeFunctionData({
        abi: vaultAbi, functionName: 'transfer', args: [consent.contributor, amount],
      }))) return refused('The vault transfer does not match the reviewed recipient, token share or balance floor.');

  const required = [];
  const soft = [];
  for (const [index, call] of calls.slice(0, -1).entries()) {
    if (!sameAddress(call.target, multicall)) {
      required.push(readPush(product, call.target, call.data));
      continue;
    }
    if (index !== calls.length - 2) return refused('The optional royalty group is out of order.');
    const optional = readCollection(product, call.data);
    soft.push(...optional.edges);
    const { data } = await rpc.call({ to: multicall, data: call.data, account: product, blockNumber });
    if (!data) return refused('The node did not verify the optional royalty pushes.');
    const outcomes = decodeFunctionResult({ abi: collectionAbi, functionName: 'aggregate3', data });
    if (outcomes.length !== optional.edges.length || outcomes.some((result, position) =>
      result.success || (result.returnData.toLowerCase() !== vaultZero && result.returnData.toLowerCase() !== zeroRoyalty.get(optional.edges[position].policy)),
    )) return refused('An optional push may have a pending payment or an unreadable outcome.');
  }
  if (required.length > 40 || (soft.length > 0 && required.length + soft.length > 40)) return refused('The contribution transfer exceeds the approved royalty bounds.');
  assertDistinct([...required, ...soft]);
  const [block, estimatedGas, latest, pending] = await Promise.all([
    rpc.getBlock({ blockNumber }),
    rpc.estimateGas({ account: signer, to: product, data: operation.data, value: BigInt(0), blockNumber, prepare: false }),
    rpc.getTransactionCount({ address: signer, blockTag: 'latest' }),
    rpc.getTransactionCount({ address: signer, blockTag: 'pending' }),
  ]);
  if (operation.gas < unsigned.parse(input.simulatedGas) || operation.gas < estimatedGas || operation.gas > block.gasLimit ||
      !Number.isSafeInteger(latest) || latest !== pending || BigInt(latest) !== operation.nonce) {
    return refused('The prepared gas or nonce no longer matches the local chain evidence.');
  }
  return operation;
};

export const checkShareCollection = (input: unknown, product: Address) => {
  const call = callShape.extend({ gas: unsigned.refine((value) => value > BigInt(0)) }).strict().parse(input);
  if (!sameAddress(call.to, multicall) || call.value !== BigInt(0)) return refused('The collection must call Multicall3 with zero value.');
  readCollection(product, call.data);
  return call;
};

export const checkShareVoid = (input: unknown, signer: Address, reviewedNonce: bigint) => {
  const call = callShape.extend({ nonce: unsigned, chainId: z.literal(storyAeneid.id) }).strict().parse(input);
  if (!sameAddress(call.to, signer) || call.data !== '0x' || call.value !== BigInt(0) || call.nonce !== reviewedNonce || call.nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
    return refused('Cancel the signature with a zero-value self-transaction at the reviewed nonce.');
  }
  return call;
};
