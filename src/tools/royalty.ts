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
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { Config } from '../config/store.js';
import { loadKey } from '../config/store.js';
import { cappedHttp } from '../config/fee-cap.js';
import { ROYALTY_MODULE } from '../royalty-policy.js';
import { postVolemEvent } from '../volem-events.js';
import { jsonRequestBody, signedVolemRequest } from '../volem/client.js';
import {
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
  const response = await fetch(`${resolveVolemApiUrl(config)}/api/ip/holdings/${wallet}`, {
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
  const inventory = await readRoyaltyPushInventory({ client, product: ipId, blockNumber });
  const waiting = await probeWaitingRoyaltyEdges({ client, product: ipId, blockNumber }, inventory.pending);
  const pushes = rankHolderRoyaltyPushes(ipId, waiting, { balance: share, totalSupply: supply });
  const currencies = [...new Set([...tokens, ...waiting.map(({ edge }) => edge.token)])] as Address[];
  const plan = await prepareVaultClaim(
    { client, blockNumber },
    { claimer, vault, currencies, pushes },
  );
  return plan ? { plan, vault } : null;
};

const sendAndWait = async (client: PublicClient, wallet: WalletClient, tx: { to: Address; data: Hex; value?: bigint; gas?: bigint; nonce?: number }) => {
  const hash = await wallet.sendTransaction(tx as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error('The transaction reverted on chain.');
  return hash;
};

/** POST an EVM2-signed payout action and return its JSON body. */
const payoutAction = async (config: Config, body: Record<string, unknown>) => {
  const { response, complete } = await signedVolemRequest({
    config,
    action: body.action === 'prepare' ? 'payout.prepare' : 'payout.resolve',
    path: '/api/royalty-payout',
    body: jsonRequestBody(body),
  });
  const parsed = (await response.json()) as Record<string, unknown>;
  if (response.ok) complete();
  return parsed;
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
      const edges = await readPaymentRoyaltyEdges({ client, product: receiver, blockNumber }, WIP_TOKEN);
      const plan = await preparePayAndPush(
        { client, blockNumber },
        { payer: account.address, receiver, amount, pushes: rankPaymentRoyaltyPushes(receiver, edges) },
      );
      if (!plan) return { success: false, error: 'The payment could not be prepared.' };
      const txHash = await sendAndWait(client, wallet, {
        to: MULTICALL3_ADDRESS,
        data: plan.calldata,
        value: amount,
        gas: plan.gas,
      });
      await postVolemEvent(config, {
        ip_id: params.receiver_ip_id,
        event_type: 'ROYALTY_PAID',
        tx_hash: txHash,
        metadata: { paidAmount: amount.toString(), payer: account.address, pushes: plan.pushes.length },
      });
      return { success: true, txHash, amount: params.amount, receiver: params.receiver_ip_id, pushes: plan.pushes.length };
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

      const targets = new Map<string, Set<string>>();
      const add = (ipId: string, claimer: string) => {
        if (params.ip_id && ipId.toLowerCase() !== params.ip_id.toLowerCase()) return;
        const key = ipId.toLowerCase();
        targets.set(key, (targets.get(key) ?? new Set()).add(claimer));
      };
      for (const row of body.holdings) add(row.ipId, row.claimer);
      for (const row of body.sharesWithoutCurrency) add(row.ipId, row.claimer);

      const claimed: Array<{ ipId: string; claimer: string; txHash: string; role: 'holder' | 'author' }> = [];
      const errors: Array<{ ipId: string; error: string }> = [];

      for (const [ipId, claimers] of targets) {
        const parsed = ipId as Address;
        try {
          if (claimers.has(account.address.toLowerCase()) || claimers.has(account.address)) {
            const planned = await planClaim(client, parsed, account.address);
            if (planned) {
              const txHash = await sendAndWait(client, wallet, {
                to: MULTICALL3_ADDRESS,
                data: planned.plan.calldata,
                gas: planned.plan.gas,
              });
              await postVolemEvent(config, { ip_id: ipId, event_type: 'ROYALTY_CLAIMED', tx_hash: txHash });
              claimed.push({ ipId, claimer: account.address, txHash, role: 'holder' });
            }
          }
          if ([...claimers].some((claimer) => claimer.toLowerCase() === ipId)) {
            const planned = await planClaim(client, parsed, parsed);
            if (planned) {
              const claimTxHash = await sendAndWait(client, wallet, {
                to: MULTICALL3_ADDRESS,
                data: planned.plan.calldata,
                gas: planned.plan.gas,
              });
              await postVolemEvent(config, { ip_id: ipId, event_type: 'ROYALTY_CLAIMED', tx_hash: claimTxHash });
              claimed.push({ ipId, claimer: ipId, txHash: claimTxHash, role: 'author' });
              const prepared = (await payoutAction(config, {
                action: 'prepare',
                ipId,
                claimTxHash,
              })) as { status?: string; transaction?: { to: Address; data: Hex; nonce: string } };
              if (prepared.status === 'PREPARED' && prepared.transaction) {
                const payoutHash = await sendAndWait(client, wallet, {
                  to: prepared.transaction.to,
                  data: prepared.transaction.data,
                  nonce: Number(prepared.transaction.nonce),
                });
                await payoutAction(config, { action: 'resolve', ipId, claimTxHash, txHash: payoutHash });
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
        total_works_checked: targets.size,
        ...(errors.length > 0 && { errors }),
      };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  },
};
