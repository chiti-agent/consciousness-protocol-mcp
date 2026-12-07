/**
 * Royalty tools — U15 income figures, claims and pay-and-push.
 *
 * The figures come from Volem's public holdings route (the client has no
 * Postgres). Every transaction is derived from this client's own chain reads
 * first: the vault, the claimer's share, the work's waiting edges and the
 * receiver's ancestors, so a route answer can never move money by itself.
 */

import {
  type Address,
  type Hex,
  type TransactionReceipt,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEther,
  parseEventLogs,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { storyAeneid } from 'viem/chains';
import { z } from 'zod';

import type { Config } from '../config/store.js';
import { loadKey } from '../config/store.js';
import { cappedHttp } from '../config/fee-cap.js';
import { ROYALTY_MODULE } from '../royalty-policy.js';
import { postVolemEvent } from '../volem-events.js';
import { jsonRequestBody, signedVolemRequest } from '../volem/client.js';
import {
  encodeAuthorPayout,
  preparePayAndPush,
  prepareVaultClaim,
  rankHolderRoyaltyPushes,
  rankPaymentRoyaltyPushes,
} from '../volem/royalty-batch.generated.js';
import {
  MULTICALL3_ADDRESS,
  probeWaitingRoyaltyEdges,
  readPaymentRoyaltyEdges,
  readRoyaltyPushInventory,
} from '../volem/royalty-push.generated.js';

const WIP_TOKEN = '0x1514000000000000000000000000000000000000' as Address;

const VAULT_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function tokens() view returns (address[])',
  'function claimableRevenue(address account, address token) view returns (uint256)',
]);
const OWNER_ABI = parseAbi(['function owner() view returns (address)']);
const REVENUE_TOKEN_CLAIMED = parseAbi([
  'event RevenueTokenClaimed(address claimer, address token, uint256 amount)',
]);

const MODULE_ABI = parseAbi(['function ipRoyaltyVaults(address ipId) view returns (address)']);

/** The figures the public route returns; the U15 shape lives on the server. */
export type HoldingsBody = {
  wallet: string;
  block: string;
  holdings: Array<{ ipId: string; claimer: string; currency: { address: string; symbol: string }; claimable: string; waitingPart: string }>;
  sharesWithoutCurrency: Array<{ ipId: string; claimer: string }>;
  errors: Array<{ ipId: string; currencyAddress?: string }>;
  walletWip: string;
  parked: Array<{ ipId: string; amount: string }>;
};

/** Resolve Volem API base URL from config, env, or default. */
export function resolveVolemApiUrl(config: Config): string {
  return config.volemApiUrl ?? process.env.VOLEM_API_URL ?? 'http://localhost:3010';
}

/** Keep the rows of one work; the route answers for a whole wallet. */
export const filterForWork = (body: HoldingsBody, ipId: string) => {
  const wanted = ipId.toLowerCase();
  const same = (value: string) => value.toLowerCase() === wanted;
  return {
    ...body,
    holdings: body.holdings.filter((row) => same(row.ipId)),
    sharesWithoutCurrency: body.sharesWithoutCurrency.filter((row) => same(row.ipId)),
    errors: body.errors.filter((row) => same(row.ipId)),
    parked: body.parked.filter((row) => same(row.ipId)),
  };
};

const accountOf = () => privateKeyToAccount(loadKey('evm') as Hex);
const publicOf = (config: Config) => createPublicClient({ transport: cappedHttp(http, config.story.rpcUrl) });
const walletOf = (config: Config, account: ReturnType<typeof accountOf>) =>
  createWalletClient({ account, transport: cappedHttp(http, config.story.rpcUrl) });

const readHoldings = async (config: Config, wallet: string): Promise<HoldingsBody> => {
  const apiUrl = resolveVolemApiUrl(config);
  const endpoint = new URL(apiUrl);
  if (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(endpoint.hostname)) {
    throw new Error('The Volem API must be served over HTTPS.');
  }
  const response = await fetch(`${apiUrl.replace(/\/$/, '')}/api/ip/holdings/${wallet}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`The Volem holdings route failed: ${response.status}`);
  return (await response.json()) as HoldingsBody;
};

type PublicClient = ReturnType<typeof publicOf>;
type WalletClient = ReturnType<typeof walletOf>;

const vaultOf = async (client: PublicClient, ipId: Address) => {
  const vault = (await client.readContract({
    address: ROYALTY_MODULE,
    abi: MODULE_ABI,
    functionName: 'ipRoyaltyVaults',
    args: [ipId],
  })) as Address;
  if (vault === '0x0000000000000000000000000000000000000000') return null;
  return vault;
};

/** This client's own view of one claim: vault, share, currencies and the planned batch. */
const planClaim = async (client: PublicClient, ipId: Address, claimer: Address) => {
  const blockNumber = await client.getBlockNumber();
  const vault = await vaultOf(client, ipId);
  if (!vault) return null;
  const [supply, share, tokens] = await Promise.all([
    client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'totalSupply' }),
    client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'balanceOf', args: [claimer] }),
    client.readContract({ address: vault, abi: VAULT_ABI, functionName: 'tokens' }),
  ]);
  // Waiting edges add to the claim; their discovery failure must not hide the
  // funds the vault already holds for this claimer.
  let waiting: Awaited<ReturnType<typeof probeWaitingRoyaltyEdges>> = [];
  try {
    const inventory = await readRoyaltyPushInventory({ client, product: ipId, blockNumber });
    waiting = await probeWaitingRoyaltyEdges({ client, product: ipId, blockNumber }, inventory.pending);
  } catch {
    waiting = [];
  }
  const pushes = rankHolderRoyaltyPushes(ipId, waiting, { balance: share, totalSupply: supply });
  const currencies = [...new Set([...tokens, ...waiting.map(({ edge }) => edge.token)])] as Address[];
  // Accrued claimable revenue belongs to the claimer even after the share is
  // gone (a former holder), so a zero balance alone is not "nothing to claim".
  const claimable = await Promise.all(
    currencies.map((token) =>
      client.readContract({
        address: vault,
        abi: VAULT_ABI,
        functionName: 'claimableRevenue',
        args: [claimer, token],
      }),
    ),
  );
  const active = share > BigInt(0) || claimable.some((amount) => amount > BigInt(0));
  const plan = await prepareVaultClaim(
    { client, blockNumber },
    { claimer, vault, currencies, pushes },
  );
  return plan ? { plan, vault, share, active } : null;
};

const sendAndWait = async (
  client: PublicClient,
  wallet: WalletClient,
  tx: { to: Address; data: Hex; value?: bigint; gas?: bigint; nonce?: number },
): Promise<{ hash: Hex; receipt: TransactionReceipt }> => {
  const hash = await wallet.sendTransaction(tx as never);
  // The hash is returned even for a reverted receipt: the payout route must
  // learn it, or a reverted attempt would keep the wallet leased. The claim and
  // payment callers still stop on a revert.
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { hash, receipt };
};

/** POST an EVM2-signed payout action and return its JSON body. */
const payoutAction = async (config: Config, body: Record<string, unknown>) => {
  const { response, complete } = await signedVolemRequest({
    config,
    action: body.action === 'prepare' ? 'payout.prepare' : 'payout.resolve',
    path: '/api/royalty-payout',
    body: jsonRequestBody(body),
  });
  if (!response.ok) {
    complete('FAILED');
    throw new Error(`The Volem payout route failed: ${response.status}`);
  }
  const parsed = (await response.json()) as Record<string, unknown>;
  complete();
  return parsed;
};

const zAddress = z.custom<Address>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value));
const zBytes = z.custom<Hex>((value) => typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(value));
const zUnsigned = z.string().regex(/^\d{1,78}$/).transform(BigInt);
const payoutShape = z
  .object({
    chainId: z.literal(storyAeneid.id),
    to: zAddress,
    data: zBytes,
    value: zUnsigned,
    nonce: zUnsigned.refine((value) => value <= BigInt(Number.MAX_SAFE_INTEGER)),
    calldataHash: zBytes.refine((value) => value.length === 66),
    anchorBlock: zUnsigned,
    claims: z.array(z.object({ token: zAddress, amount: zUnsigned })).min(1),
  })
  .strict();

const sameAddress = (a: Address, b: Address) => getAddress(a) === getAddress(b);
const dataMatches = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
const refused = (message: string): never => {
  throw new Error(message);
};

/** The claims this wallet's own claim transaction credited to the IP account. */
const claimsFromReceipt = (receipt: TransactionReceipt, vault: Address, claimer: Address) =>
  parseEventLogs({ abi: REVENUE_TOKEN_CLAIMED, logs: receipt.logs, eventName: 'RevenueTokenClaimed' })
    .filter((log) => sameAddress(log.address, vault) && sameAddress(log.args.claimer, claimer))
    .map((log) => ({ token: getAddress(log.args.token), amount: log.args.amount }));

/**
 * Never sign the server's payout transaction as returned. Rebuild it from the
 * local claim receipt and refuse anything that differs; require the nonce the
 * wallet itself sees, with no broadcast in flight.
 */
const checkPreparedPayout = async (input: {
  client: PublicClient;
  sender: Address;
  ipAccount: Address;
  transaction: unknown;
  claims: Array<{ token: Address; amount: bigint }>;
}) => {
  const { client, sender, ipAccount, claims } = input;
  const prepared = payoutShape.parse(input.transaction);
  const expected = encodeAuthorPayout({ ipAccount, owner: sender, claims });
  if (
    !expected ||
    !sameAddress(prepared.to, ipAccount) ||
    prepared.value !== BigInt(0) ||
    !dataMatches(prepared.data, expected.data) ||
    !dataMatches(prepared.calldataHash, keccak256(expected.data))
  ) {
    return refused('The prepared payout differs from the claim this wallet made.');
  }
  const expectedClaims = new Map<Address, bigint>();
  for (const { token, amount } of claims) expectedClaims.set(token, (expectedClaims.get(token) ?? BigInt(0)) + amount);
  if (
    prepared.claims.length !== expectedClaims.size ||
    prepared.claims.some(({ token, amount }) => expectedClaims.get(getAddress(token)) !== amount)
  ) {
    return refused('The prepared payout lists different claimed amounts than the claim receipt.');
  }
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address: sender, blockTag: 'latest' }),
    client.getTransactionCount({ address: sender, blockTag: 'pending' }),
  ]);
  if (
    !Number.isSafeInteger(latest) ||
    !Number.isSafeInteger(pending) ||
    latest !== pending ||
    BigInt(latest) !== prepared.nonce
  ) {
    return refused('The prepared payout nonce no longer matches the local wallet.');
  }
  return { to: prepared.to, data: prepared.data, nonce: Number(prepared.nonce) };
};

/** The author's second step: prepare, send at the reserved nonce and resolve even on a revert. */
export const runAuthorPayout = async (input: {
  client: PublicClient;
  wallet: WalletClient;
  sender: Address;
  ipAccount: Address;
  claimTxHash: Hex;
  claims: Array<{ token: Address; amount: bigint }>;
  payoutAction: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
}): Promise<{ hash: Hex; reverted: boolean }> => {
  const prepared = await input.payoutAction({
    action: 'prepare',
    ipId: input.ipAccount,
    claimTxHash: input.claimTxHash,
  });
  if (prepared.status !== 'PREPARED') {
    throw new Error(`The payout was not prepared: ${String(prepared.status ?? 'unknown')}`);
  }
  const payout = await checkPreparedPayout({
    client: input.client,
    sender: input.sender,
    ipAccount: input.ipAccount,
    transaction: prepared.transaction,
    claims: input.claims,
  });
  const { hash, receipt } = await sendAndWait(input.client, input.wallet, payout);
  // Resolve even a reverted payout: its reservation must close.
  await input.payoutAction({ action: 'resolve', ipId: input.ipAccount, claimTxHash: input.claimTxHash, txHash: hash });
  return { hash, reverted: receipt.status !== 'success' };
};

export const royaltyTool = {
  /** One work's U15 figures for the given wallet (the configured address by default). */
  async getRevenue(config: Config, params: { ip_id: string; wallet?: string }) {
    try {
      const wallet = params.wallet ?? accountOf().address;
      const body = await readHoldings(config, wallet);
      return { success: true, ...filterForWork(body, params.ip_id) };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  },

  /** Every work the wallet holds, with the four figures per currency. */
  async getRevenueAll(config: Config, params: { wallet?: string } = {}) {
    try {
      const wallet = params.wallet ?? accountOf().address;
      return { success: true, ...(await readHoldings(config, wallet)) };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  },

  /** Pay the receiver and push its ancestors in one wallet transaction. */
  async pay(config: Config, params: { receiver_ip_id: string; amount: string }) {
    try {
      const account = accountOf();
      const client = publicOf(config);
      const wallet = walletOf(config, account);
      const receiver = params.receiver_ip_id as Address;
      const amount = parseEther(params.amount);
      const blockNumber = await client.getBlockNumber();
      // A failed ancestor discovery must not block the payment itself (Q3),
      // but the caller must see that the ancestor shares were not pushed.
      let edges: Awaited<ReturnType<typeof readPaymentRoyaltyEdges>> = [];
      let pushesSkipped = false;
      try {
        edges = await readPaymentRoyaltyEdges({ client, product: receiver, blockNumber }, WIP_TOKEN);
      } catch (error) {
        pushesSkipped = true;
        console.error('Ancestor royalty discovery failed; paying without pushes:', error);
        edges = [];
      }
      const plan = await preparePayAndPush(
        { client, blockNumber },
        { payer: account.address, receiver, amount, pushes: rankPaymentRoyaltyPushes(receiver, edges) },
      );
      if (!plan) return { success: false, error: 'The payment could not be prepared.' };
      const { hash: txHash, receipt } = await sendAndWait(client, wallet, {
        to: MULTICALL3_ADDRESS,
        data: plan.calldata,
        value: amount,
        gas: plan.gas,
      });
      if (receipt.status !== 'success') return { success: false, error: 'The payment reverted on chain.', txHash };
      await postVolemEvent(config, {
        ip_id: params.receiver_ip_id,
        event_type: 'ROYALTY_PAID',
        tx_hash: txHash,
        metadata: {
          paidAmount: amount.toString(),
          payer: account.address,
          pushes: plan.pushes.length,
          ...(pushesSkipped && { pushesSkipped: true }),
        },
      });
      return {
        success: true,
        txHash,
        amount: params.amount,
        receiver: params.receiver_ip_id,
        pushes: plan.pushes.length,
        ...(pushesSkipped && {
          warning: 'Ancestor royalty discovery failed; this payment did not push the ancestors’ shares.',
        }),
      };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  },

  /**
   * Holder claims for the wallet's own shares and the two author steps for the
   * works the wallet owns. `ip_id` limits the run to one work.
   */
  async claim(config: Config, params: { ip_id?: string }) {
    try {
      const account = accountOf();
      const client = publicOf(config);
      const wallet = walletOf(config, account);
      const body = await readHoldings(config, account.address);

      // The route only lists candidate works. Whether this wallet holds shares
      // or owns an IP account is read from the chain below, and the payout is
      // rebuilt from this wallet's own claim receipt.
      const candidates = new Map<string, Address>();
      for (const row of [...body.holdings, ...body.sharesWithoutCurrency]) {
        let candidate: Address;
        try {
          candidate = getAddress(row.ipId);
        } catch {
          continue; // A malformed route row is not a work.
        }
        if (params.ip_id && candidate.toLowerCase() !== params.ip_id.toLowerCase()) continue;
        candidates.set(candidate.toLowerCase(), candidate);
      }

      const claimed: Array<{ ipId: string; claimer: string; txHash: string; role: 'holder' | 'author' }> = [];
      const errors: Array<{ ipId: string; error: string }> = [];
      const notes: Array<{ ipId: string; role: 'author'; outcome: 'no-credits' }> = [];

      for (const parsed of candidates.values()) {
        const ipId = parsed;
        try {
          const isOwner = sameAddress(
            await client.readContract({ address: parsed, abi: OWNER_ABI, functionName: 'owner' }),
            account.address,
          );

          const holderPlan = await planClaim(client, parsed, account.address);
          if (holderPlan && holderPlan.active) {
            const { hash, receipt } = await sendAndWait(client, wallet, {
              to: MULTICALL3_ADDRESS,
              data: holderPlan.plan.calldata,
              gas: holderPlan.plan.gas,
            });
            if (receipt.status !== 'success') throw new Error('The claim reverted on chain.');
            await postVolemEvent(config, { ip_id: ipId, event_type: 'ROYALTY_CLAIMED', tx_hash: hash });
            claimed.push({ ipId, claimer: account.address, txHash: hash, role: 'holder' });
          }

          if (isOwner) {
            const authorPlan = await planClaim(client, parsed, parsed);
            if (authorPlan && authorPlan.active) {
              const { hash: claimTxHash, receipt } = await sendAndWait(client, wallet, {
                to: MULTICALL3_ADDRESS,
                data: authorPlan.plan.calldata,
                gas: authorPlan.plan.gas,
              });
              if (receipt.status !== 'success') throw new Error('The claim reverted on chain.');
              await postVolemEvent(config, { ip_id: ipId, event_type: 'ROYALTY_CLAIMED', tx_hash: claimTxHash });
              claimed.push({ ipId, claimer: ipId, txHash: claimTxHash, role: 'author' });
              const claims = claimsFromReceipt(receipt, authorPlan.vault, parsed);
              if (claims.length === 0) {
                notes.push({ ipId, role: 'author', outcome: 'no-credits' });
              }
              if (claims.length > 0) {
                const payout = await runAuthorPayout({
                  client,
                  wallet,
                  sender: account.address,
                  ipAccount: parsed,
                  claimTxHash,
                  claims,
                  payoutAction: (body) => payoutAction(config, body),
                });
                if (payout.reverted) throw new Error('The payout reverted on chain.');
              }
            }
          }
        } catch (err: any) {
          errors.push({ ipId, error: err.message || String(err) });
        }
      }

      return {
        success: true,
        claimed,
        total_works_checked: candidates.size,
        ...(errors.length > 0 && { errors }),
        ...(notes.length > 0 && { notes }),
      };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  },
};
