import { createPublicClient, createWalletClient, getAddress, http, keccak256, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { storyAeneid } from 'viem/chains';

import { loadKey, type Config } from '../config/store.js';
import { runVolemShare } from './agent-api.js';
import { defaultVolemRequestJournal } from './request-journal.js';
import { checkPreparedShare, checkShareCollection, checkShareVoid, verifyReviewedShareConsent } from './share-transaction.js';

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Volem returned an incomplete share result.');
  return value as Record<string, unknown>;
};

const localClients = (config: Config) => {
  if (config.story.chainId !== 'aeneid') throw new Error('Volem share transactions require the configured Story Aeneid chain.');
  const account = privateKeyToAccount(loadKey('evm') as Hex);
  const rpc = createPublicClient({ chain: storyAeneid, transport: http(config.story.rpcUrl) });
  const wallet = createWalletClient({ account, chain: storyAeneid, transport: http(config.story.rpcUrl) });
  return { account, rpc, wallet };
};

export const readVolemShareOffer = async (config: Config, offerId: string, product: Address) => {
  const response = await runVolemShare({ config, action: 'preview', body: { offerId } });
  if (!response.result.success) return response.result;
  const preview = record(response.result.preview);
  if (preview.offerId !== offerId) throw new Error('The response is for another contribution offer.');
  const consent = await verifyReviewedShareConsent(preview.consent, preview.consentSignature, product);
  return { success: true, ...preview, reviewedConsentDigest: consent.digest };
};

export const broadcastVolemShare = async (input: {
  config: Config; offerId: string; product: Address; reviewedDigest: Hex; reviewedRevision: number;
  reconfirmed: boolean; idempotencyKey?: string;
}) => {
  const { config, offerId, product, reviewedDigest, reviewedRevision, reconfirmed } = input;
  const { account, rpc, wallet } = localClients(config);
  const journal = defaultVolemRequestJournal;
  if (journal.pendingBroadcasts().some((entry) => getAddress(entry.sender) === account.address)) {
    return { success: false, code: 'LOCAL_BROADCAST_RECOVERY_REQUIRED', error: 'Resolve the wallet’s locally recorded broadcast before signing again.' };
  }
  const preview = await readVolemShareOffer(config, offerId, product);
  if (!preview.success) return preview;
  const reviewed = await verifyReviewedShareConsent(preview.consent, preview.consentSignature, product);
  if (reviewed.digest !== reviewedDigest.toLowerCase() || preview.revision !== reviewedRevision) {
    throw new Error('The offer or its product revision changed after review.');
  }
  const started = await runVolemShare({ config, action: 'start', body: {
    offerId, reviewedConsentDigest: reviewed.digest, reviewedRevision, reconfirmed,
  }, idempotencyKey: input.idempotencyKey, journal });
  if (!started.result.success) return started.result;
  const attempt = record(started.result.attempt);
  if (attempt.offerId !== offerId || typeof attempt.id !== 'string') throw new Error('The response has a different acceptance attempt.');
  const attemptId = attempt.id;
  const prepared = await runVolemShare({ config, action: 'prepare', body: { attemptId }, journal });
  if (!prepared.result.success) return prepared.result;
  const proposed = record(prepared.result.operation);
  const rechecked = await runVolemShare({ config, action: 'recheck', body: { attemptId }, journal });
  if (!rechecked.result.success) return rechecked.result;
  const operation = await checkPreparedShare({
    operation: rechecked.result.operation, checkedBlock: rechecked.result.blockNumber,
    simulatedGas: rechecked.result.simulatedGas, checkedConsent: rechecked.result.consent,
    reviewed, product, signer: account.address, attemptId, rpc,
  });
  if (proposed.id !== operation.id || proposed.data !== operation.data || proposed.gas !== operation.gas.toString() ||
      proposed.nonce !== operation.nonce.toString()) {
    throw new Error('The checked transaction differs from the transaction prepared for this attempt.');
  }

  journal.recordBroadcastIntent({
    requestId: prepared.requestId, attemptId, operationId: operation.id, sender: operation.from,
    transactionNonce: operation.nonce.toString(), target: operation.to, calldataHash: keccak256(operation.data),
    value: operation.value.toString(),
  });
  let txHash: Hex;
  try {
    txHash = await wallet.sendTransaction({ account, chain: storyAeneid, to: operation.to, data: operation.data,
      nonce: Number(operation.nonce), gas: operation.gas, value: operation.value });
  } catch {
    return { success: false, code: 'LOCAL_BROADCAST_RECOVERY_REQUIRED', attemptId, error: 'Use share_recover to check whether this transaction was sent.' };
  }
  journal.recordBroadcastHash({ requestId: prepared.requestId, operationId: operation.id, transactionHash: txHash });
  const recorded = await runVolemShare({ config, action: 'record', body: { attemptId, txHash }, journal });
  if (recorded.result.success) journal.closeBroadcast(operation.id, 'RECORDED');
  return { ...recorded.result, attemptId, txHash };
};

export const recoverVolemShare = async (config: Config, attemptId: string) => {
  const journal = defaultVolemRequestJournal;
  const pending = journal.pendingBroadcasts().find((entry) => entry.attemptId === attemptId);
  if (pending?.transactionHash) {
    const recorded = await runVolemShare({ config, action: 'record', body: { attemptId, txHash: pending.transactionHash }, journal });
    if (!recorded.result.success) return recorded.result;
    journal.closeBroadcast(pending.operationId, 'RECORDED');
  }
  const checked = await runVolemShare({ config, action: 'reconcile', body: { attemptId }, journal });
  if (pending && checked.result.success && ['APPLIED', 'REVERTED', 'SUPERSEDED'].includes(String(checked.result.outcome))) {
    journal.closeBroadcast(pending.operationId, 'RECONCILED');
  }
  return checked.result;
};

export const broadcastRoyaltyCollection = async (config: Config, offerId: string, product: Address) => {
  const { account, wallet } = localClients(config);
  const response = await runVolemShare({ config, action: 'collectPlan', body: { offerId } });
  if (!response.result.success) return response.result;
  if (response.result.transaction === null) return { success: true, pending: 0, message: 'No royalties are pending.' };
  const call = checkShareCollection(response.result.transaction, product);
  const txHash = await wallet.sendTransaction({ account, chain: storyAeneid, ...call });
  return { success: true, txHash };
};

export const broadcastShareVoid = async (config: Config, attemptId: string, reviewedNonce: bigint) => {
  const { account, wallet, rpc } = localClients(config);
  const response = await runVolemShare({ config, action: 'voidSignature', body: { attemptId } });
  if (!response.result.success) return response.result;
  const call = checkShareVoid(response.result.transaction, account.address, reviewedNonce);
  const [latest, pending] = await Promise.all([
    rpc.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    rpc.getTransactionCount({ address: account.address, blockTag: 'pending' }),
  ]);
  if (!Number.isSafeInteger(latest) || !Number.isSafeInteger(pending) || latest < 0 || pending < latest) {
    throw new Error('The wallet nonce could not be verified.');
  }
  if (BigInt(latest) > call.nonce) throw new Error('The reviewed wallet nonce is already consumed.');
  if (call.nonce > BigInt(pending)) throw new Error('The reviewed wallet nonce is ahead of the wallet’s pending nonce.');
  const txHash = await wallet.sendTransaction({ account, chain: storyAeneid, to: call.to, data: call.data,
    value: call.value, nonce: Number(call.nonce) });
  return { success: true, txHash };
};
