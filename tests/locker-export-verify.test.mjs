// Locker export bundle (slice 4, 2026-11-07): the offline verifier that ships in every bundle
// (Core.Logic/Resources/locker-verify.mjs, embedded and written into the zip) is run here under
// node against a bundle folder built from the receipt vector file, so the file that leaves
// with a customer is the one that is tested, byte for byte.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERIFIER = join(__dirname, '..', '..', 'Core.Logic', 'Resources', 'locker-verify.mjs');
const VECTORS = JSON.parse(readFileSync(join(__dirname, '..', '..', 'docs', 'receipts', 'locker-receipt-vectors.json'), 'utf8'));
const { verifyBundle } = await import(pathToFileURL(VERIFIER).href);

function bundle(receipts, documents = {}, withInstall = true) {
  const dir = mkdtempSync(join(tmpdir(), 'locker-export-'));
  writeFileSync(join(dir, 'receipts.jsonl'), receipts.map((r) => JSON.stringify(r)).join('\n') + '\n');
  mkdirSync(join(dir, 'runs'));
  for (const [index, body] of Object.entries(documents)) writeFileSync(join(dir, 'runs', `${String(index).padStart(8, '0')}.json`), body);
  if (withInstall)
    writeFileSync(
      join(dir, 'install.json'),
      JSON.stringify({ schema: 'locker.export/1', installId: receipts[0].installId, keyId: VECTORS.chain.keyId, publicKey: VECTORS.chain.publicKeyJwk, chainHead: receipts.length }),
    );
  return dir;
}

test('the vector chain with its documents is intact: receipts link, fingerprint and verify; the run file and the disclosure match', async () => {
  const chain = VECTORS.chain.receipts;
  // Receipt 1 is the leaf-tree body; its disclosure document keeps the same fields root.
  assert.equal(chain[0].bodySha256, VECTORS.leafTree.bodySha256);
  const dir = bundle(chain, { 1: VECTORS.leafTree.body });
  const result = await verifyBundle(dir);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.receipts, chain.length);
  assert.equal(result.documents, 1);

  // The vector file keeps the disclosure document as JSON text already.
  const redacted = bundle(chain, { 1: VECTORS.leafTree.disclosure });
  const r2 = await verifyBundle(redacted);
  assert.equal(r2.ok, true, r2.reason);
  assert.equal(r2.documents, 1);
});

test('the tampered receipt from the vectors is self-consistent, so the chain breaks at the receipt after it', async () => {
  // The vector's tampered receipt is re-hashed and re-signed over changed contents: on its own
  // it verifies, and the break shows where receipt 2 no longer links to it.
  const chain = VECTORS.chain.receipts;
  const dir = bundle([VECTORS.chain.tampered, ...chain.slice(1)]);
  const result = await verifyBundle(dir);
  assert.equal(result.ok, false);
  assert.equal(result.code, 1);
  assert.equal(result.chainIndex, 2);
  assert.match(result.reason, /does not link/);
});

test('a document that is not the one receipted is named', async () => {
  const dir = bundle(VECTORS.chain.receipts, { 1: JSON.stringify({ changed: true }) });
  const result = await verifyBundle(dir);
  assert.equal(result.ok, false);
  assert.match(result.reason, /runs\/00000001\.json/);
});

test('a public key in install.json that is not the signer refuses every receipt', async () => {
  const chain = VECTORS.chain.receipts;
  const dir = bundle(chain, {}, false);
  writeFileSync(join(dir, 'install.json'), JSON.stringify({ publicKey: { ...VECTORS.chain.publicKeyJwk, x: VECTORS.chain.publicKeyJwk.y, y: VECTORS.chain.publicKeyJwk.x } }));
  const result = await verifyBundle(dir);
  assert.equal(result.ok, false);
  assert.match(result.reason, /signature|fingerprint/);
});

test('a chain cut short, a receipt dropped from the middle, an empty bundle and a wrong chain hash are all refused (Codex review, 2026-11-12)', async () => {
  const chain = VECTORS.chain.receipts;
  const manifest = (extra) => JSON.stringify({ schema: 'locker.export/1', installId: chain[0].installId, keyId: VECTORS.chain.keyId, publicKey: VECTORS.chain.publicKeyJwk, ...extra });

  // The last receipt and its document deleted, install.json untouched: the manifest still names the full head.
  const cut = bundle(chain.slice(0, -1));
  writeFileSync(join(cut, 'install.json'), manifest({ chainHead: chain.length, receipts: chain.length }));
  const r1 = await verifyBundle(cut);
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /lists \d+ receipts|chain head/);

  // The first receipt dropped, the chain starting at 2: its prevHash names a receipt that is not there.
  const late = bundle(chain.slice(1));
  const r2 = await verifyBundle(late);
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /does not link/);

  // Every receipt deleted, receipts.jsonl left empty.
  const empty = bundle([], {}, false);
  const r3 = await verifyBundle(empty);
  assert.equal(r3.ok, false);
  assert.match(r3.reason, /no receipts/);

  // The manifest's chain hash is not the last receipt's.
  const wrongHash = bundle(chain);
  writeFileSync(join(wrongHash, 'install.json'), manifest({ chainHead: chain.length, chainHash: 'f'.repeat(64) }));
  const r4 = await verifyBundle(wrongHash);
  assert.equal(r4.ok, false);
  assert.match(r4.reason, /chain hash/);

  // And the honest manifest, with every field the export writes, still passes.
  const full = bundle(chain);
  writeFileSync(join(full, 'install.json'), manifest({ chainHead: chain.length, chainHash: chain[chain.length - 1].hash, receipts: chain.length }));
  const r5 = await verifyBundle(full);
  assert.equal(r5.ok, true, r5.reason);
});

test('run as a command: exit 0 on an intact bundle, 1 on a broken one, 2 without receipts', () => {
  const ok = spawnSync(process.execPath, [VERIFIER, bundle(VECTORS.chain.receipts, { 1: VECTORS.leafTree.body })], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /intact/);
  const broken = spawnSync(process.execPath, [VERIFIER, bundle([VECTORS.chain.tampered, ...VECTORS.chain.receipts.slice(1)])], { encoding: 'utf8' });
  assert.equal(broken.status, 1);
  const empty = spawnSync(process.execPath, [VERIFIER, mkdtempSync(join(tmpdir(), 'locker-empty-'))], { encoding: 'utf8' });
  assert.equal(empty.status, 2);
});

// ── A cleared chain (board 582) ──────────────────────────────────────────────────────────────
// The vector file has no clear entry and no private key, so these chains are signed here with a
// key made for the test, in the published format: the verifier under test is still the embedded one.
const { subtle } = (await import('node:crypto')).webcrypto;
const enc = (s) => new TextEncoder().encode(s);
const toHex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha = async (s) => toHex(await subtle.digest('SHA-256', typeof s === 'string' ? enc(s) : s));

async function signer() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await subtle.exportKey('jwk', pair.publicKey);
  const publicKey = { kty, crv, x, y };
  const keyId = b64u(await subtle.digest('SHA-256', enc(JSON.stringify({ crv, kty, x, y }))));
  let prev = '';
  let index = 0;
  /** Appends one entry to the chain and returns its signed receipt. */
  const append = async (body) => {
    index++;
    const core = {
      schema: 'locker.receipt/1',
      receiptId: `r${index}`,
      installId: 'clearedInstall',
      chainIndex: index,
      prevHash: prev,
      bodySha256: await sha(body),
      leafRoot: await sha('leaves of ' + body),
      capturedAt: '2026-12-02T00:00:00.000Z',
      keyId,
    };
    // Canonical core: the keys sorted, no whitespace.
    const canonical = '{' + Object.keys(core).sort().map((k) => JSON.stringify(k) + ':' + JSON.stringify(core[k])).join(',') + '}';
    const hash = await sha(canonical);
    const signature = b64u(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, enc(canonical)));
    prev = hash;
    return { ...core, hash, signature, publicKey };
  };
  return { append, publicKey, keyId, head: () => ({ index, hash: prev }) };
}

const clearDoc = (count, from, to, headHash) =>
  JSON.stringify({ by: 'owner', cleared: { count, from, headHash, to }, clearedAt: '2026-12-02T00:00:00.000Z', schema: 'locker.clear/1' });

function clearedBundle(s, receipts, documents) {
  const dir = bundle(receipts, documents, false);
  // The head the manifest names is the last receipt in the bundle, as an export writes it.
  const lastReceipt = receipts[receipts.length - 1];
  const head = { index: lastReceipt.chainIndex, hash: lastReceipt.hash };
  writeFileSync(
    join(dir, 'install.json'),
    JSON.stringify({ schema: 'locker.export/1', installId: 'clearedInstall', keyId: s.keyId, publicKey: s.publicKey, chainHead: head.index, chainHash: head.hash, receipts: receipts.length })
  );
  return dir;
}

test('a cleared chain is intact: the positions cleared are accounted for by the signed clear entry that follows', async () => {
  const s = await signer();
  await s.append('{"n":1}');
  await s.append('{"n":2}');
  await s.append('{"n":3}');
  const doc = clearDoc(3, 1, 3, s.head().hash);
  const clear = await s.append(doc);
  const after = await s.append('{"n":5}');

  const lines = [];
  const result = await verifyBundle(clearedBundle(s, [clear, after], { 4: doc, 5: '{"n":5}' }), (l) => lines.push(l));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.receipts, 2);
  assert.equal(result.cleared, 3);
  assert.equal(result.documents, 2);
  assert.match(lines.join('\n'), /Receipts 1 to 3 were cleared .* receipt 4 is the signed record/);
});

test('entries that a clear leaves standing split the gap, and each part is accounted for by the same clear', async () => {
  const s = await signer();
  await s.append('{"n":1}');
  await s.append('{"n":2}');
  const seal = await s.append('{"schema":"locker.seal/1"}');
  await s.append('{"n":4}');
  const doc = clearDoc(3, 1, 4, s.head().hash);
  const clear = await s.append(doc);

  const result = await verifyBundle(clearedBundle(s, [seal, clear], { 3: '{"schema":"locker.seal/1"}', 5: doc }));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.cleared, 3);
});

test('a gap with no clear entry to account for it is still a break', async () => {
  const s = await signer();
  await s.append('{"n":1}');
  await s.append('{"n":2}');
  await s.append('{"n":3}');
  const doc = clearDoc(3, 1, 3, s.head().hash);
  const clear = await s.append(doc);
  const five = await s.append('{"n":5}');
  await s.append('{"n":6}');
  const seven = await s.append('{"n":7}');

  // The clear document left out of the bundle: nothing says positions 1 to 3 were cleared.
  const noDoc = await verifyBundle(clearedBundle(s, [clear, five], {}));
  assert.equal(noDoc.ok, false);
  assert.match(noDoc.reason, /does not link/);
  assert.match(noDoc.reason, /no clear entry accounts for it/);

  // The clear document changed after it was receipted, to claim more than was cleared.
  const forged = await verifyBundle(clearedBundle(s, [clear, five], { 4: clearDoc(3, 1, 3, 'f'.repeat(64)) }));
  assert.equal(forged.ok, false);

  // A receipt dropped after the clear: the clear covers 1 to 3, not 6.
  const dropped = await verifyBundle(clearedBundle(s, [clear, five, seven], { 4: doc }));
  assert.equal(dropped.ok, false);
  assert.equal(dropped.chainIndex, 7);
  assert.match(dropped.reason, /out of sequence; 6 was expected/);
});

test('a clear that says it removed less than is gone does not cover the rest', async () => {
  const s = await signer();
  await s.append('{"n":1}');
  await s.append('{"n":2}');
  await s.append('{"n":3}');
  const doc = clearDoc(2, 1, 2, s.head().hash);
  const clear = await s.append(doc);

  const result = await verifyBundle(clearedBundle(s, [clear], { 4: doc }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /receipts 1 to 3 are not in the bundle/);
});
