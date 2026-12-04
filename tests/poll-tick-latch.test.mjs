import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

// One poll tick at a time. Both hand-off pollers start a tick on an interval, and a
// tick is two requests (register, then poll). When a tick outlasts the interval the
// next one used to start beside it and send its own register and its own poll. The
// second poll then asked the server again for a release it hands out exactly once.
// Nothing was lost, since the release is held in memory, but the server was asked
// twice, and the two "retried from memory" tests in write-plane-libs.test.mjs, which
// assert that it is never asked twice, failed whenever the machine was busy enough
// for a loopback round trip to pass the 20 ms interval.
//
// These tests make the slow tick certain instead of occasional: every answer waits
// far longer than the interval.

const { TickLatch } = await import('../dist/lib/tick-latch.js');
const { WriteUpgradeController } = await import('../dist/lib/write-upgrade.js');
const { DeviceFlowController } = await import('../dist/lib/device-flow.js');
const { createAuthApiClient } = await import('../dist/lib/auth-api.js');
const { createAnonApiClient } = await import('../dist/lib/anon-api.js');

const SLOW_MS = 90;      // each answer
const INTERVAL_MS = 15;  // the poll interval: six ticks come due during one answer

/** A hand-off server that answers slowly and releases its token exactly once. */
function slowOneShotServer(registerPath, token) {
  const seen = { registers: 0, polls: 0, pollsAfterRelease: 0 };
  let released = false;
  const server = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const answer = (status, payload) => setTimeout(() => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      }, SLOW_MS);
      if (req.url === registerPath) {
        seen.registers += 1;
        return answer(200, { ExpiresAt: new Date().toISOString() });
      }
      if (req.url === '/api/v1/anon/device/poll') {
        seen.polls += 1;
        if (released) { seen.pollsAfterRelease += 1; return answer(404, {}); }
        released = true;
        return answer(200, { Status: 'complete', Token: token });
      }
      return answer(404, {});
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      seen,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

function once() {
  let resolveIt;
  const promise = new Promise((r) => { resolveIt = r; });
  return { promise, resolve: resolveIt };
}

const settle = () => new Promise((r) => setTimeout(r, SLOW_MS * 3));

test('tick latch: one holder at a time, and leaving frees it', () => {
  const latch = new TickLatch();
  const first = latch.enter();
  assert.notEqual(first, null, 'a free latch is taken');
  assert.equal(latch.enter(), null, 'a held latch refuses');
  latch.leave(first);
  assert.notEqual(latch.enter(), null, 'a latch that was left is free again');
});

test('tick latch: a holder that never leaves does not hold it forever', async () => {
  const latch = new TickLatch(30);
  const hung = latch.enter();
  assert.equal(latch.enter(), null, 'held while the holder is young');
  await new Promise((r) => setTimeout(r, 60));
  const next = latch.enter();
  assert.notEqual(next, null, 'a holder past the bound is passed over');
  latch.leave(hung); // the hung tick finally returns
  assert.equal(latch.enter(), null, 'a late leave does not free the latch its successor holds');
  latch.leave(next);
  assert.notEqual(latch.enter(), null);
});

test('device-flow: a tick slower than the interval is not joined by a second one', async () => {
  const { server, seen, baseUrl } = await slowOneShotServer('/api/v1/anon/device/start', 'fp_claimed_slow');
  const client = createAnonApiClient(baseUrl);
  const claimed = once();
  const controller = new DeviceFlowController(client, (token) => claimed.resolve(token), INTERVAL_MS);
  try {
    controller.ensureStarted({
      token: 'anontok', sessionSlug: 's', endpointSlug: 'e',
      expiresAt: new Date(Date.now() + 3600e3).toISOString(),
      captureCount: 0, capturesCap: 250, anonBaseUrl: client.baseUrl, createdAt: new Date().toISOString(),
    });
    assert.equal(await claimed.promise, 'fp_claimed_slow');
    await settle(); // any second tick's requests would have reached the server by now
    assert.equal(seen.registers, 1, 'the hand-off was registered once');
    assert.equal(seen.polls, 1, 'the release was asked for once');
    assert.equal(seen.pollsAfterRelease, 0, 'the one-shot release was never asked for again');
  } finally {
    controller.stop();
    server.close();
  }
});

test('write-upgrade: a tick slower than the interval is not joined by a second one', async () => {
  const { server, seen, baseUrl } = await slowOneShotServer('/api/v1/device/write-upgrade', 'fp_granted_slow');
  const granted = once();
  const controller = new WriteUpgradeController(
    () => createAuthApiClient(baseUrl, 'fp_readonly'),
    (token) => granted.resolve(token),
    () => granted.resolve('SKIPPED?!'),
    INTERVAL_MS,
  );
  try {
    controller.ensureStarted();
    assert.equal(await granted.promise, 'fp_granted_slow');
    await settle();
    assert.equal(seen.registers, 1, 'the hand-off was registered once');
    assert.equal(seen.polls, 1, 'the grant was asked for once');
    assert.equal(seen.pollsAfterRelease, 0, 'the one-shot grant was never asked for again');
  } finally {
    controller.stop();
    server.close();
  }
});
