/**
 * The walk behind the verify_receipt tool (0.6.15, board 583). receipts.ts stays the published
 * verifier, byte for byte with Common.Web's copy; this walk adds what an agent's call needs and
 * the web callers each did for themselves.
 *
 * A run of receipts that starts past chain position 1 names a receipt that is not in hand, so
 * its first link cannot be checked. The receipt page and the reader seed a single receipt with
 * its own prevHash; the tool did not, and answered "chain breaks" for every receipt past the
 * first of a chain. Here the walk says where it started and what that start was checked against.
 *
 * A cleared chain is not a broken chain (Core/CLAUDE.md, board 582). Positions with no receipt
 * are accepted only when a clear entry later in the run accounts for them: the clear document's
 * bytes carry the bodySha256 its signed receipt names, and its cleared.from to cleared.to covers
 * the positions. A gap no clear accounts for is still a break. Same rule as the export's
 * verifier (Core.Logic/Resources/locker-verify.mjs) and the reader's LockerChainCheck.ts.
 */

import { GENESIS_PREV_HASH, jcs, receiptHash, sha256Hex, verifySignature, type ReceiptJwk, type SignedReceipt } from './receipts.js';

export const CLEAR_SCHEMA = 'locker.clear/1';

export interface ClearedSpan {
  from: number;
  to: number;
  /** The chain position of the clear entry whose document accounts for the span. */
  clearAt: number;
  clearedAt: string | null;
}

export type RunStart = 'genesis' | 'given' | 'clear' | 'unchecked';
export type RunBreak = 'link' | 'hash' | 'order' | 'gap';

export interface ReceiptRunResult {
  intact: boolean;
  signaturesValid: boolean;
  brokenAt: number | null;
  breakKind: RunBreak | null;
  /** The positions no receipt and no clear document accounts for, when breakKind is gap. */
  gap: { from: number; to: number } | null;
  count: number;
  nextPrevHash: string;
  keyIds: string[];
  badSignatures: number[];
  /** Where the run starts and what its first link was checked against. */
  start: { position: number; checkedAgainst: RunStart };
  cleared: ClearedSpan[];
  /** Clear documents passed in that no receipt in the run names; they account for nothing. */
  clearDocumentsUnmatched: number;
}

interface Clear {
  at: number;
  from: number;
  to: number;
  clearedAt: string | null;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * The clear documents that can be believed: the clear schema, a range that ends below the
 * position of a receipt in the run, and bytes that hash to that receipt's bodySha256. A document
 * arrives as its stored text or as the parsed object get_locker_run returns; the stored form is
 * canonical (RFC 8785), so the object is hashed in that form.
 */
async function believableClears(receipts: SignedReceipt[], documents: unknown[]): Promise<{ clears: Clear[]; unmatched: number }> {
  const clears: Clear[] = [];
  let unmatched = 0;
  for (const raw of documents) {
    // A clear document is a few hundred bytes; anything large is not one.
    if (typeof raw === 'string' && raw.length > 100_000) {
      unmatched++;
      continue;
    }
    const doc = (typeof raw === 'string' ? safeJson(raw) : raw) as Record<string, unknown> | null;
    const span = doc && typeof doc === 'object' ? (doc.cleared as Record<string, unknown> | undefined) : undefined;
    const from = span?.from;
    const to = span?.to;
    if (
      !doc || doc.schema !== CLEAR_SCHEMA ||
      typeof from !== 'number' || typeof to !== 'number' ||
      !Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from
    ) {
      unmatched++;
      continue;
    }
    const digests = new Set<string>();
    if (typeof raw === 'string') digests.add(await sha256Hex(raw));
    digests.add(await sha256Hex(jcs(doc)));
    const receipt = receipts.find((r) => digests.has(r.bodySha256) && r.chainIndex > to);
    if (!receipt) {
      unmatched++;
      continue;
    }
    clears.push({ at: receipt.chainIndex, from, to, clearedAt: typeof doc.clearedAt === 'string' ? doc.clearedAt : null });
  }
  return { clears, unmatched };
}

/** Walks a run of receipts oldest first: where it starts, linkage, cleared positions, hashes, signatures. */
export async function verifyReceiptRun(
  receipts: SignedReceipt[],
  opts: { publicKey?: ReceiptJwk; genesisPrevHash?: string; clearDocuments?: unknown[] } = {},
): Promise<ReceiptRunResult> {
  const { clears, unmatched } = await believableClears(receipts, opts.clearDocuments ?? []);
  const accountsFor = (from: number, to: number) => clears.find((c) => c.at > to && c.from <= from && to <= c.to);

  const badSignatures: number[] = [];
  const keyIds = new Set<string>();
  const cleared: ClearedSpan[] = [];
  const first = receipts[0];
  const start: ReceiptRunResult['start'] = { position: first.chainIndex, checkedAgainst: 'unchecked' };
  let prev = opts.genesisPrevHash ?? GENESIS_PREV_HASH;
  let last = 0;

  const stop = (i: number, breakKind: RunBreak, gap: ReceiptRunResult['gap'] = null): ReceiptRunResult => ({
    intact: false,
    signaturesValid: badSignatures.length === 0,
    brokenAt: i,
    breakKind,
    gap,
    count: receipts.length,
    nextPrevHash: prev,
    keyIds: [...keyIds],
    badSignatures,
    start,
    cleared,
    clearDocumentsUnmatched: unmatched,
  });

  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    keyIds.add(r.keyId);
    if (i === 0) {
      if (opts.genesisPrevHash !== undefined) {
        start.checkedAgainst = 'given';
        if (r.prevHash !== opts.genesisPrevHash) return stop(i, 'link');
      } else if (r.chainIndex <= 1) {
        start.checkedAgainst = 'genesis';
        if (r.prevHash !== GENESIS_PREV_HASH) return stop(i, 'link');
      } else {
        // The receipt before this one is not in hand. A clear that covers everything before it
        // says why; otherwise the run stands on its own and its first link is not checked.
        const clear = accountsFor(1, r.chainIndex - 1);
        if (clear) {
          start.checkedAgainst = 'clear';
          cleared.push({ from: 1, to: r.chainIndex - 1, clearAt: clear.at, clearedAt: clear.clearedAt });
        }
      }
    } else if (r.chainIndex === last + 1) {
      if (r.prevHash !== prev) return stop(i, 'link');
    } else if (r.chainIndex <= last) {
      return stop(i, 'order');
    } else {
      const from = last + 1;
      const to = r.chainIndex - 1;
      const clear = accountsFor(from, to);
      if (!clear) return stop(i, 'gap', { from, to });
      cleared.push({ from, to, clearAt: clear.at, clearedAt: clear.clearedAt });
    }
    if ((await receiptHash(r)) !== r.hash) return stop(i, 'hash');
    if (!(await verifySignature(r, opts.publicKey))) badSignatures.push(i);
    prev = r.hash;
    last = r.chainIndex;
  }

  return {
    intact: true,
    signaturesValid: badSignatures.length === 0,
    brokenAt: null,
    breakKind: null,
    gap: null,
    count: receipts.length,
    nextPrevHash: prev,
    keyIds: [...keyIds],
    badSignatures,
    start,
    cleared,
    clearDocumentsUnmatched: unmatched,
  };
}
