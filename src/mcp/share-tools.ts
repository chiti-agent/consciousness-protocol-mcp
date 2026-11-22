import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getAddress, type Hash } from 'viem';
import { z } from 'zod';

import type { Config } from '../config/store.js';
import { runVolemShare } from '../volem/agent-api.js';
import {
  broadcastRoyaltyCollection, broadcastShareVoid, broadcastVolemShare, readVolemShareOffer, recoverVolemShare,
} from '../volem/share-broadcast.js';

const offerId = z.string().min(1).describe('The private contribution offer ID');
const attemptId = z.string().min(1).describe('The share transfer attempt ID');
const product = z.string().regex(/^0x[0-9a-fA-F]{40}$/).describe('The selected product IP account');

export const registerShareTools = (server: McpServer, getConfig: () => Config | null) => {
  const run = async (work: (config: Config) => Promise<unknown>) => {
    const config = getConfig();
    const result = config ? await work(config) : { success: false, error: 'Not configured. Run setup first.' };
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  };

  server.tool('share_preview', 'Verify and review the signed contributor, contribution IP and royalty token share before asking the owner to accept.',
    { offer_id: offerId, product_ip_id: product },
    ({ offer_id, product_ip_id }) => run((config) => readVolemShareOffer(config, offer_id, getAddress(product_ip_id))),
  );
  server.tool('share_accept', 'Transfer the exact reviewed royalty token share from the product to the contributor. Ask the owner to approve the preview first. The transaction handles pending royalties before the transfer.',
    {
      offer_id: offerId, product_ip_id: product,
      reviewed_consent_digest: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      reviewed_revision: z.number().int().positive(), reconfirmed: z.boolean().default(false),
      idempotency_key: z.string().uuid().optional(),
    },
    (input) => run((config) => broadcastVolemShare({
      config, offerId: input.offer_id, product: getAddress(input.product_ip_id),
      reviewedDigest: input.reviewed_consent_digest as Hash, reviewedRevision: input.reviewed_revision,
      reconfirmed: input.reconfirmed, idempotencyKey: input.idempotency_key,
    })),
  );
  server.tool('share_recover', 'Check whether the wallet sent a share transaction or its transfer already settled. This does not send another transaction.',
    { attempt_id: attemptId }, ({ attempt_id }) => run((config) => recoverVolemShare(config, attempt_id)),
  );
  for (const action of ['cancel', 'check'] as const) {
    server.tool(`share_${action}`, action === 'cancel'
      ? 'Cancel a share transfer that has not been submitted.' : 'Check a share attempt that needs manual recovery.',
    { attempt_id: attemptId }, ({ attempt_id }) => run(async (config) =>
      (await runVolemShare({ config, action, body: { attemptId: attempt_id } })).result),
    );
  }
  server.tool('share_collect', 'Collect pending royalty payments in the product’s vault. The transaction does not transfer royalty tokens to the contributor.',
    { offer_id: offerId, product_ip_id: product },
    ({ offer_id, product_ip_id }) => run((config) => broadcastRoyaltyCollection(config, offer_id, getAddress(product_ip_id))),
  );
  server.tool('share_void', 'Cancel a possible transfer signature for a product the wallet previously owned. Confirm the reserved nonce with the owner before sending the zero-value self-transaction.',
    { attempt_id: attemptId, reviewed_nonce: z.string().regex(/^\d{1,16}$/) },
    ({ attempt_id, reviewed_nonce }) => run((config) => broadcastShareVoid(config, attempt_id, BigInt(reviewed_nonce))),
  );
};
