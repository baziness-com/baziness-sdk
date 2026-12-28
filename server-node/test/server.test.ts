import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { BazinessError, BazinessServer, ErrorCodes, SDK_VERSION, stableEventId, transactionIdFor } from '../src/index.js';
import { control, fake, sdk, type FakeHub, type HubState } from './fakeHub.js';

let hub: FakeHub;

before(async () => {
  hub = await fake.startFakeHub();
});
after(async () => {
  await hub.close();
});
beforeEach(async () => {
  await control(hub, 'reset', {});
});

const state = () => control<HubState>(hub, 'state');
const device = { deviceId: 'device-1', platform: 'Web', store: 'Direct' } as const;

describe('configuration', () => {
  it('refuses a missing secret and an unknown environment', () => {
    assert.throws(() => new BazinessServer({ environment: 'staging', clientId: 12, clientSecret: ' ' }), /clientSecret/);
    assert.throws(
      () => new BazinessServer({ environment: 'dev' as never, clientId: 12, clientSecret: 'x' }),
      /staging" or "production/,
    );
  });

  it('reads the environment variables', () => {
    const baziness = BazinessServer.fromEnv({
      BAZINESS_ENVIRONMENT: 'production',
      BAZINESS_CLIENT_ID: '12',
      BAZINESS_CLIENT_SECRET: 'secret',
    });
    assert.equal(baziness.environment, 'production');
    assert.equal(baziness.publicConfig().apiUrl, 'https://platform.karizmastudio.com/api');
    assert.equal(baziness.publicConfig().pagesUrl, 'https://baziness.com');
  });
});

describe('client auth', () => {
  it('authenticates once and again after the client token expires', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await baziness.coins.balance(userId);
    await control(hub, 'expire-client-tokens', {});
    assert.equal(await baziness.coins.balance(userId), 0);
    const auths = (await state()).requests.filter((r) => r.path === '/api/client/auth');
    assert.equal(auths.length, 2);
  });

  it('reports a wrong secret as a 401 BazinessError', async () => {
    const { baziness } = sdk(hub, { clientSecret: 'wrong' });
    await assert.rejects(baziness.coins.balance(1), (error: unknown) => {
      assert.ok(error instanceof BazinessError);
      assert.equal(error.status, 401);
      return true;
    });
  });
});

describe('players', () => {
  const tokenCalls = async () =>
    (await state()).requests.filter((r) => r.path.startsWith('/api/client/get-user-token/')).length;

  it('creates a player on first sign-in, then gets their long-lived token; the server stores none', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn({
      ...device,
      attribution: { utmSource: 'instagram', campaignCode: 'spring' },
    });
    assert.equal(first.method, 'created');
    assert.equal(first.isLinkedToAccount, false);
    const yearFromNow = Date.now() + 365 * 86_400_000;
    assert.ok(first.accessToken && Date.parse(first.accessTokenExpiresAt) > yearFromNow, 'a long-lived token');

    const hubUser = (await state()).users[0]!;
    assert.deepEqual(hubUser.attribution, { utmSource: 'instagram', linkCode: 'spring' });

    // A fresh SDK instance (another server, or after a restart) has no cached token: it asks again.
    const second = await sdk(hub).baziness.players.signIn({ ...device, userId: first.userId });
    assert.equal(second.method, 'refresh');
    assert.equal(second.userId, first.userId);
    assert.equal(await tokenCalls(), 1);
    const v2 = (await state()).requests.filter((r) => r.path.startsWith('/api/auth/') || r.path.startsWith('/api/v2/client/'));
    assert.equal(v2.length, 0, 'only the v1 token calls');
  });

  it('serves a cached token while it has time left', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn(device);
    const again = await baziness.players.session(first.userId);
    assert.equal(again.accessToken, first.accessToken);
    assert.equal(await tokenCalls(), 0);
  });

  it('sign-in sees an account linked since the token was cached', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn(device);
    assert.equal(first.isLinkedToAccount, false);
    await control(hub, 'phone-login', { userId: first.userId, phone: '09121234567' });
    const again = await baziness.players.signIn({ ...device, userId: first.userId });
    assert.equal(again.isLinkedToAccount, true);
  });

  it('sign-in sees an account blocked since the token was cached', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn(device);
    await control(hub, 'suspend', { userId: first.userId });
    await assert.rejects(baziness.players.signIn({ ...device, userId: first.userId }), { code: 'account_suspended' });
  });

  it('asks once when several requests need the same player\'s token at once', async () => {
    const first = await sdk(hub).baziness.players.signIn(device);
    const { baziness } = sdk(hub);
    const results = await Promise.all([1, 2, 3].map(() => baziness.players.session(first.userId)));
    assert.equal(new Set(results.map((r) => r.accessToken)).size, 1);
    assert.equal(await tokenCalls(), 1);
  });

  it('joins a player who arrives with a link code to the same person', async () => {
    const yatzy = sdk(hub, { clientId: 13, clientSecret: 'fake-client-secret-13' }).baziness;
    const yatzyPlayer = await yatzy.players.signIn({ deviceId: 'phone', platform: 'Android', store: 'CafeBazaar' });
    const { code } = await control<{ code: string }>(hub, 'link-code', { userId: yatzyPlayer.userId });

    const fal = sdk(hub).baziness;
    const falPlayer = await fal.players.signIn({ ...device, linkCode: code });
    assert.equal(falPlayer.method, 'link_code');
    const users = (await state()).users;
    const accountOf = (id: number) => users.find((u) => u.userId === id)!.accountId;
    assert.ok(accountOf(falPlayer.userId) !== null);
    assert.equal(accountOf(falPlayer.userId), accountOf(yatzyPlayer.userId));
  });

  it('continues without a used link code', async () => {
    const { baziness } = sdk(hub);
    const result = await baziness.players.signIn({ ...device, linkCode: 'lc.expired' });
    assert.equal(result.method, 'created');
    assert.equal(result.linkCodeRejected, true);
  });

  it('keeps a known player when their link code is stale', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn(device);
    const fresh = sdk(hub).baziness;
    const result = await fresh.players.signIn({ ...device, userId: first.userId, linkCode: 'lc.used' });
    assert.equal(result.userId, first.userId);
    assert.equal(result.method, 'refresh');
    assert.equal(result.linkCodeRejected, true);
  });

  it('serves two server instances without coordinating', async () => {
    const first = await sdk(hub).baziness.players.signIn(device);
    const instanceA = sdk(hub).baziness;
    const instanceB = sdk(hub).baziness;
    const [a, b] = await Promise.all([instanceA.players.session(first.userId), instanceB.players.session(first.userId)]);
    assert.equal(a.userId, first.userId);
    assert.equal(b.userId, first.userId);
    assert.equal(a.method, 'refresh');
    assert.equal(b.method, 'refresh');
  });

  it('reports a suspended account', async () => {
    const { baziness } = sdk(hub);
    const first = await baziness.players.signIn(device);
    await control(hub, 'suspend', { userId: first.userId });
    const fresh = sdk(hub).baziness;
    await assert.rejects(fresh.players.session(first.userId), (error: unknown) => {
      assert.ok(error instanceof BazinessError);
      assert.equal(error.code, 'account_suspended');
      return true;
    });
  });

  it('verifies a page token and tells which player it belongs to', async () => {
    const { baziness } = sdk(hub);
    const player = await baziness.players.signIn(device);
    assert.deepEqual(await baziness.players.verifyToken(player.accessToken), { valid: true, userId: player.userId });
    assert.deepEqual(await baziness.players.verifyToken('forged'), { valid: false, userId: 0 });
  });

  it('gives a link code per page and logs out', async () => {
    const { baziness } = sdk(hub);
    const player = await baziness.players.signIn(device);
    const first = await baziness.players.linkCode(player.userId);
    const second = await baziness.players.linkCode(player.userId);
    assert.notEqual(first.code, second.code);

    // Logout forgets the cached token: the next session request asks the platform again.
    await baziness.players.logout(player.userId);
    const next = await baziness.players.session(player.userId);
    assert.notEqual(next.accessToken, player.accessToken);
    assert.equal(await tokenCalls(), 1);
  });

  it('reads a player\'s campaign, matching a pending install by the device the server saw', async () => {
    const { baziness } = sdk(hub);
    const android = { deviceId: 'device-fp', platform: 'Android', store: 'Direct' } as const;
    const { userId } = await baziness.players.signIn(android);
    assert.equal((await baziness.players.campaign(userId)).status, 'pending');

    await control(hub, 'click', { linkCode: 'autumn', clickId: 'c1', utmSource: 'instagram', ip: '31.2.246.186' });
    const campaign = await baziness.players.campaign(userId, {
      ip: ' 31.2.246.186 ', userAgent: 'Mozilla/5.0 (Linux; Android 15; A142)', deviceModel: 'A142', osVersion: '15',
    });
    assert.equal(campaign.found, true);
    assert.equal(campaign.status, 'attributed');
    assert.equal(campaign.matchType, 'probabilistic');
    assert.equal(campaign.campaignCode, 'autumn');
    assert.equal(campaign.clickId, 'c1');
    assert.equal(campaign.utmSource, 'instagram');
    assert.ok(campaign.firstSeen instanceof Date);
    const seen = (await state()).fingerprints.at(-1);
    assert.deepEqual([seen?.via, seen?.ip, seen?.deviceModel, seen?.osVersion], ['server', '31.2.246.186', 'A142', '15']);
  });

  it('answers a deterministic campaign as it is, and refuses another game\'s player', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn({ ...device, attribution: { utmSource: 'telegram', campaignCode: 'tg' } });
    const campaign = await baziness.players.campaign(userId, { ip: '127.0.0.1' });
    assert.deepEqual([campaign.status, campaign.matchType, campaign.campaignCode], ['attributed', 'deterministic', 'tg']);
    const other = sdk(hub, { clientId: 13, clientSecret: 'fake-client-secret-13' }).baziness;
    await assert.rejects(other.players.campaign(userId), (e: BazinessError) => e.status === 403);
  });

  it('finds a player by phone number, only among its own players', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    assert.equal(await baziness.players.findByPhone('09121234567'), null);
    await control(hub, 'phone-login', { userId, phone: '09121234567' });
    assert.equal(await baziness.players.findByPhone('09121234567'), userId);
    const other = sdk(hub, { clientId: 13, clientSecret: 'fake-client-secret-13' }).baziness;
    assert.equal(await other.players.findByPhone('09121234567'), null);
  });

  it('refuses another game\'s player', async () => {
    const other = sdk(hub, { clientId: 13, clientSecret: 'fake-client-secret-13' }).baziness;
    const stranger = await other.players.signIn(device);
    const { baziness } = sdk(hub);
    await assert.rejects(baziness.players.linkCode(stranger.userId), { status: 403 });
  });
});

describe('coins', () => {
  it('pays a grant once however often it is sent', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    const paid = await baziness.coins.add({ userId, amount: 50, grantKey: 'match:17' });
    assert.deepEqual(paid, { credited: 50, alreadyCredited: false, transactionId: transactionIdFor(userId, 50, 'match:17') });
    await baziness.coins.add({ userId, amount: 20, grantKey: 'match:18' });
    // A later call for the same payout never pays twice: the player already has the coins.
    assert.deepEqual(await baziness.coins.add({ userId, amount: 50, grantKey: 'match:17' }), { ...paid, credited: null, alreadyCredited: true });
    assert.equal(await baziness.coins.balance(userId), 70);
  });

  it('reports a payout as already credited when its answer was lost and the retry was refused', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await control(hub, 'drop-after-credit', { times: 1 });
    const paid = await baziness.coins.add({ userId, amount: 50, grantKey: 'match:17' });
    assert.deepEqual([paid.credited, paid.alreadyCredited], [null, true]);
    assert.equal(await baziness.coins.balance(userId), 50);
  });

  it('refuses a payout the game\'s coin wallet cannot cover, so the game never shows unpaid coins', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await control(hub, 'client-wallet', { clientId: 12, balance: 130 });
    await assert.rejects(baziness.coins.add({ userId, amount: 500, grantKey: 'tutorial' }), (error: unknown) => {
      assert.ok(error instanceof BazinessError);
      assert.equal(error.code, ErrorCodes.insufficientGameBalance);
      assert.match(error.message, /wallet does not hold enough/);
      return true;
    });
    assert.equal(await baziness.coins.balance(userId), 0);
    assert.equal((await baziness.coins.add({ userId, amount: 100, grantKey: 'small' })).credited, 100);
  });

  it('says why a payout was refused', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await baziness.coins.add({ userId, amount: 50, transactionId: 'mine-1' });
    await assert.rejects(baziness.coins.add({ userId, amount: 60, transactionId: 'mine-1' }), { code: ErrorCodes.transactionIdUsed });
    await assert.rejects(baziness.coins.add({ userId: 1, amount: 60, grantKey: 'x' }), { code: ErrorCodes.unknownPlayer });
    // A platform that gives no reason (before 3.0).
    await control(hub, 'fail', { path: '/api/client/add-coin', status: 400, times: 1, error: 'add resource failed' });
    await assert.rejects(baziness.coins.add({ userId, amount: 5, grantKey: 'y' }), { code: ErrorCodes.addCoinRefused });
    assert.equal(await baziness.coins.balance(userId), 50);
  });

  it('pays many players at once, and only once', async () => {
    const { baziness } = sdk(hub);
    const winners = await Promise.all([1, 2, 3].map((i) => baziness.players.signIn({ ...device, deviceId: `winner-${i}` })));
    const payouts = winners.map(({ userId }, i) => ({ userId, amount: 100 - i * 10, grantKey: 'cup:7', metadata: { rank: i + 1 } }));
    const first = await baziness.coins.addMany([...payouts, { userId: 1, amount: 5, grantKey: 'cup:7' }]);
    assert.deepEqual([first.paidCount, first.paidAmount], [3, 270]);
    assert.deepEqual(first.results[0], { userId: winners[0]!.userId, amount: 100, transactionId: transactionIdFor(winners[0]!.userId, 100, 'cup:7'), status: 'paid', reason: null });
    assert.deepEqual([first.results[3]!.status, first.results[3]!.reason], ['refused', ErrorCodes.unknownPlayer]);

    const again = await baziness.coins.addMany(payouts);
    assert.deepEqual([again.paidCount, again.results.map((r) => r.status)], [0, ['already_paid', 'already_paid', 'already_paid']]);
    assert.equal(await baziness.coins.balance(winners[2]!.userId), 80);
  });

  it('pays all of a payout or nothing, and survives a lost answer', async () => {
    const { baziness } = sdk(hub);
    const [a, b] = await Promise.all(['a', 'b'].map((deviceId) => baziness.players.signIn({ ...device, deviceId })));
    const payouts = [a!, b!].map(({ userId }) => ({ userId, amount: 60, grantKey: 'cup:8' }));
    await control(hub, 'client-wallet', { clientId: 12, balance: 100 });
    await assert.rejects(baziness.coins.addMany(payouts), { code: ErrorCodes.insufficientGameBalance });
    assert.equal(await baziness.coins.balance(a!.userId), 0);

    await control(hub, 'client-wallet', { clientId: 12, balance: 120 });
    await control(hub, 'drop-after-credit', { times: 1 });
    const paid = await baziness.coins.addMany(payouts);
    assert.deepEqual(paid.results.map((r) => r.status), ['already_paid', 'already_paid']);
    assert.equal(await baziness.coins.balance(b!.userId), 60);
  });

  it('checks a list of payouts before sending it', async () => {
    const { baziness } = sdk(hub);
    assert.deepEqual(await baziness.coins.addMany([]), { paidCount: 0, paidAmount: 0, results: [] });
    await assert.rejects(baziness.coins.addMany(Array.from({ length: 501 }, (_, i) => ({ userId: i, amount: 1, grantKey: 'x' }))), /at most 500/);
    await assert.rejects(baziness.coins.addMany([{ userId: 1, amount: 0, grantKey: 'x' }]), /positive/);
    await assert.rejects(baziness.coins.addMany([{ userId: 1, amount: 1 }]), /grantKey/);
    await assert.rejects(baziness.coins.addMany([{ userId: 1, amount: 1, grantKey: 'x' }, { userId: 1, amount: 1, grantKey: 'x' }]), /appears twice/);
    // What only the platform checks keeps its explanation.
    await assert.rejects(baziness.coins.addMany([{ userId: 1, amount: 1, transactionId: 'x'.repeat(61) }]), /invalid_payouts: payout 1 needs/);
  });

  it('shows where a player\'s coins came from', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await baziness.coins.add({ userId, amount: 50, grantKey: 'match:17' });
    await baziness.coins.add({ userId, amount: 20, grantKey: 'match:18' });
    await control(hub, 'spend-coins', { userId, amount: 30, label: 'Gift card' });
    const history = await baziness.coins.history(userId, { pageSize: 2 });
    assert.deepEqual([history.page, history.pageSize, history.totalCount, history.totalPages], [1, 2, 3, 2]);
    assert.deepEqual(history.items.map((t) => [t.change, t.purpose, t.label, t.transactionId]), [
      [-30, 'UserPurchaseItem', 'Gift card', null],
      [20, 'ClientAddResource', null, transactionIdFor(userId, 20, 'match:18')],
    ]);
    assert.ok(history.items[0]!.date instanceof Date && Date.now() - history.items[0]!.date.getTime() < 60_000);
    assert.deepEqual((await baziness.coins.history(userId, { direction: 'earned', page: 2, pageSize: 1 })).items.map((t) => t.change), [50]);
    assert.deepEqual((await baziness.coins.history(userId, { direction: 'spent' })).items.map((t) => t.change), [-30]);
    await assert.rejects(baziness.coins.history(1), { status: 403 });
  });

  it('insists on an idempotency key', async () => {
    const { baziness } = sdk(hub);
    await assert.rejects(baziness.coins.add({ userId: 1, amount: 5 }), /grantKey/);
  });

  it('matches the documented transaction id format', () => {
    assert.equal(transactionIdFor(239236, 50, 'match:17'), '239236_50_dc3ee6230b3a94ce5764afe9');
  });
});

describe('resilience', () => {
  it('retries a 503 and a dropped connection on idempotent calls', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await control(hub, 'fail', { path: `/api/client/get-coin/${userId}`, status: 503, times: 1 });
    await control(hub, 'fail', { path: `/api/client/get-coin/${userId}`, status: 0, times: 1 });
    assert.equal(await baziness.coins.balance(userId), 0);
  });

  it('does not retry a create after a 500 (it may have happened)', async () => {
    const { baziness } = sdk(hub);
    await control(hub, 'fail', { path: '/api/client/create-user', status: 500, times: 1 });
    await assert.rejects(baziness.players.signIn(device), { status: 500 });
  });

  it('opens the breaker after repeated outages and fails fast', async () => {
    const { baziness } = sdk(hub, { http: { retryBaseMs: 1, maxAttempts: 1, breakerThreshold: 2, breakerResetMs: 60_000 } });
    const { userId } = await baziness.players.signIn(device);
    await control(hub, 'fail', { path: `/api/client/get-coin/${userId}`, status: 503, times: 5 });
    await assert.rejects(baziness.coins.balance(userId), { status: 503 });
    await assert.rejects(baziness.coins.balance(userId), { status: 503 });
    await assert.rejects(baziness.coins.balance(userId), /circuit open/);
  });
});

describe('purchases and analytics', () => {
  it('records a store purchase and its funnel event once', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    const purchase = { userId, amount: 49_000, gateway: 'cafebazaar', orderId: 'order-1', sku: 'gems_100' } as const;
    await baziness.purchases.record(purchase);
    await baziness.purchases.record(purchase);
    await baziness.analytics.flush();

    const hubState = await state();
    assert.equal(hubState.purchases.length, 1);
    const completed = hubState.serverEvents.filter((e) => e.eventKey === 'iap_purchase_completed');
    assert.equal(completed.length, 2, 'sent twice …');
    assert.equal(new Set(completed.map((e) => e.eventId)).size, 1, '… with one event id, so it counts once');
    assert.equal(completed[0]!.eventId, stableEventId('purchase:cafebazaar:order-1'));
    assert.equal(completed[0]!.value, 49_000);
  });

  it('records a Baziness Pay purchase, keyed by the payment token', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await baziness.purchases.record({ userId, amount: 99_000, gateway: 'baziness_pay', orderId: 'pay-token-1', provider: 'zarinpal' });

    const recorded = (await state()).purchases.find((p) => p.orderId === 'pay-token-1');
    assert.equal(recorded?.gateway, 'baziness_pay');
    assert.equal(recorded?.provider, 'zarinpal');
  });

  it('rejects purchases it cannot count', async () => {
    const { baziness } = sdk(hub);
    await assert.rejects(baziness.purchases.record({ userId: 1, amount: 10, gateway: 'direct', orderId: 'x' }), /provider/);
    await assert.rejects(baziness.purchases.record({ userId: 1, amount: 10, gateway: 'paypal' as never, orderId: 'x' }), /gateway/);
  });

  it('reports sign-ins, sessions with device data and game events through the trusted channel', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    const sessionId = baziness.analytics.sessions.start(userId, {
      device: { model: 'Pixel 8', os: 'Android', osVersion: '15', screenWidth: 1080, screenHeight: 2400, sdk: 'unity' },
    });
    baziness.analytics.levelComplete(userId, { level: 7, score: 1200 });
    baziness.analytics.sessions.end(userId);
    assert.equal(baziness.analytics.track(userId, 'Bad Name'), false);
    await baziness.analytics.flush();

    const events = (await state()).serverEvents;
    assert.deepEqual(
      events.map((e) => e.eventKey),
      ['auth_login', 'session_start', 'device_info', 'level_complete', 'session_end'],
    );
    assert.equal(events[0]!.props?.method, 'created');
    const deviceInfo = events.find((e) => e.eventKey === 'device_info')!;
    assert.equal(deviceInfo.props?.screen, '1080x2400');
    assert.equal(deviceInfo.sessionId, sessionId);
    const level = events.find((e) => e.eventKey === 'level_complete')!;
    assert.equal(level.props?.level, '7');
    assert.equal(level.value, 1200);
    assert.equal(level.sessionId, sessionId, 'a named event goes with the open session');
  });

  it('ensure keeps one session across repeated session requests', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    const first = baziness.analytics.sessions.ensure(userId, { device: { model: 'x' } });
    assert.equal(baziness.analytics.sessions.ensure(userId), first);
    baziness.analytics.sessions.end(userId);
    assert.notEqual(baziness.analytics.sessions.ensure(userId), first);
  });

  it('ends an activity session after the idle timeout', async () => {
    const { baziness } = sdk(hub, { analytics: { flushIntervalMs: 60_000, heartbeatMs: 20, idleTimeoutMs: 30 } });
    const { userId } = await baziness.players.signIn(device);
    const id = baziness.analytics.sessions.touch(userId);
    assert.equal(baziness.analytics.sessions.touch(userId), id, 'activity within the timeout keeps the session');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(baziness.analytics.sessions.current(userId), undefined);
    await baziness.analytics.flush();
    const keys = (await state()).serverEvents.map((e) => e.eventKey);
    assert.ok(keys.includes('session_end'));
  });

  it('keeps events while the platform is unavailable and sends them later', async () => {
    const { baziness } = sdk(hub, { http: { retryBaseMs: 1, maxAttempts: 1, breakerThreshold: 0 } });
    const { userId } = await baziness.players.signIn(device);
    await control(hub, 'fail', { path: '/api/analytics/server-events/batch', status: 503, times: 1 });
    baziness.analytics.tutorialComplete(userId);
    await baziness.analytics.flush();
    assert.equal(baziness.analytics.pending, 2, 'kept after the 503');
    await baziness.close(1000); // close sends the rest without waiting for the backoff
    assert.equal(baziness.analytics.pending, 0);
    assert.ok((await state()).serverEvents.some((e) => e.eventKey === 'tutorial_complete'));
  });

  it('reads the offer for a player', async () => {
    const { baziness } = sdk(hub);
    assert.equal(await baziness.offers.get(42), null);
    await control(hub, 'offer', { playerId: 42, bundleId: 7 });
    assert.equal(await baziness.offers.get(42), 7);
  });

  it('advances a quest', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    await baziness.quests.progress(userId, 'example/win', 2);
    assert.deepEqual((await state()).quests, [{ userId, questEventName: 'example/win', progressCount: 2 }]);
  });
});

describe('baziness pay', () => {
  const paid = (uid: number, sku: string, extra: Record<string, unknown> = {}) =>
    control<{ token: string }>(hub, 'pay-payment', { uid, sku, ...extra });

  it('finds the paid payment, verifies its token and consumes it once', async () => {
    const pay = sdk(hub).baziness.pay('com.example.game');
    assert.equal(await pay.find(7, 'gems_100'), null);
    const { token } = await paid(7, 'gems_100');
    const payment = await pay.find(7, 'gems_100');
    assert.equal(payment?.token, token);
    assert.equal(payment?.playerId, 7);
    assert.equal(payment?.amount, 49000);
    assert.equal(await pay.verify(7, 'gems_100', token), true);
    assert.equal(await pay.verify(8, 'gems_100', token), false, 'another player');
    assert.equal(await pay.consume(7, 'gems_100'), true);
    assert.equal(await pay.consume(7, 'gems_100'), false, 'nothing left to consume');
    assert.equal(await pay.verify(7, 'gems_100', token), false, 'consumed');
  });

  it('consumes a discounted payment and answers with what the player paid', async () => {
    const pay = sdk(hub).baziness.pay('com.example.game');
    const { token } = await paid(7, 'gems_100', { originalAmount: 100000, amount: 80000 });
    const consumed = await pay.consumePayment(7, 'gems_100');
    assert.deepEqual(consumed, {
      playerId: 7,
      sku: 'gems_100',
      amount: 80000,
      originalAmount: 100000,
      discountAmount: 20000,
      token,
      transactionId: consumed?.transactionId,
      packageTitle: 'Package gems_100',
      gateway: 'zarinpal',
    });
    assert.ok(consumed?.transactionId);
    assert.equal((await state()).payments[0]?.status, 'consumed');
    assert.equal(await pay.consumePayment(7, 'gems_100'), null, 'nothing left to consume');
  });

  it('refuses another token while a payment is paid, though Pay alone would accept it', async () => {
    const pay = sdk(hub).baziness.pay('com.example.game');
    await paid(7, 'gems_100');
    assert.equal(await pay.verify(7, 'gems_100', 'made-up-token'), false);
    assert.equal(await pay.verify(7, 'gems_100', ''), false);
  });

  it('lets Pay check the token of a payment the gateway did not report back', async () => {
    const pay = sdk(hub).baziness.pay('com.example.game');
    const { token } = await paid(7, 'gems_100', { status: 'ready' });
    assert.equal(await pay.find(7, 'gems_100'), null);
    assert.equal(await pay.verify(7, 'gems_100', 'other'), false);
    assert.equal(await pay.verify(7, 'gems_100', token), true);
    assert.equal((await pay.find(7, 'gems_100'))?.token, token);
  });

  it('a consume whose answer was lost still counts as consumed', async () => {
    const pay = sdk(hub).baziness.pay('com.example.game');
    await paid(7, 'gems_100');
    await control(hub, 'drop-after-consume', { times: 1 });
    assert.equal(await pay.consume(7, 'gems_100'), true);
    assert.equal((await state()).payments[0]?.status, 'consumed');

    await paid(7, 'gems_200');
    await control(hub, 'drop-after-consume', { times: 1 });
    assert.deepEqual(await pay.consumePayment(7, 'gems_200'), { playerId: 7, sku: 'gems_200' }, 'consumed, amount unknown');
  });

  it('throws for an app Pay does not know, and needs a package name', async () => {
    const { baziness } = sdk(hub);
    assert.throws(() => baziness.pay(' '), /packageName/);
    await assert.rejects(baziness.pay('com.unknown.game').find(7, 'gems_100'), (error: unknown) => {
      assert.ok(error instanceof BazinessError);
      assert.equal(error.code, 'no_required_params');
      return true;
    });
  });

  it('uses the environment Pay unless overridden', () => {
    const production = new BazinessServer({ environment: 'production', clientId: 12, clientSecret: 'x' });
    assert.equal(production.publicConfig().payUrl, 'https://pay.baziness.com');
    const own = BazinessServer.fromEnv({
      BAZINESS_CLIENT_ID: '12',
      BAZINESS_CLIENT_SECRET: 'x',
      BAZINESS_PAY_BASE_URL: 'https://pay.example.com/',
    });
    assert.equal(own.publicConfig().payUrl, 'https://pay.example.com');
  });
});


describe('sponsor ads', () => {
  it('uses client auth, handles no ad, and counts explicit views/clicks without unsafe retries', async () => {
    const { baziness } = sdk(hub);
    assert.equal(await baziness.ads.get(), null);
    await control(hub, 'ad', { ad: null });
    assert.equal(await baziness.ads.get(), null);
    const ad = { id: 4294967297, title: 'Sponsor', imageUrl: 'https://example.test/ad.png', link: 'https://example.test/' };
    await control(hub, 'ad', { ad });
    assert.deepEqual(await baziness.ads.get(), ad);
    const other = sdk(hub, fake.FAKE_OTHER_CLIENT).baziness;
    assert.equal(await other.ads.get(), null);
    await control(hub, 'expire-client-tokens', {});
    assert.deepEqual(await baziness.ads.get(), ad);
    const { userId } = await baziness.players.signIn(device);
    await baziness.ads.seen(ad.id, userId);
    await baziness.ads.click(ad.id, userId);
    assert.deepEqual((await state()).adEvents, [
      { adId: ad.id, userId, eventType: 'seen', clientId: 12 },
      { adId: ad.id, userId, eventType: 'click', clientId: 12 },
    ]);
    await control(hub, 'fail', { path: '/api/content/ad-event', status: 500, times: 1 });
    await assert.rejects(baziness.ads.seen(ad.id, userId), (e: unknown) => e instanceof BazinessError && e.status === 500);
    await assert.rejects(baziness.ads.click(ad.id, 0), TypeError);
    assert.equal((await state()).requests.filter(r => r.path === '/api/content/ad-event').length, 3);
    await control(hub, 'ad', { ad: {} });
    await assert.rejects(baziness.ads.get(), (e: unknown) => e instanceof BazinessError && e.operation === 'getAd');
  });
});

describe('game banners', () => {
  it('sends the player and context, checks the answer, and counts views/clicks without unsafe retries', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    assert.equal(await baziness.gameBanners.get(userId), null);
    const banner = {
      id: 4294967297, action: 'open_game' as const, iconUrl: 'https://example.test/ludo.png', text: 'Play Ludo', url: 'https://ludo.example.test', color: '#FF8800',
      target: { clientId: 6, slug: 'ludo', webUrl: null, links: [{ id: 3, type: 'CafeBazaar', url: 'https://cafebazaar.ir/app/ludo', trackerUrl: null, sourceBasedUrls: null, coinReward: 20 }] },
    };
    await control(hub, 'game-banner', { banner });
    assert.deepEqual(await baziness.gameBanners.get(userId, { level: 7, purchases: 2, vip: true, league: 'gold' }), banner);
    assert.deepEqual((await state()).gameBannerRequests.at(-1), { userId, context: { level: 7, purchases: 2, vip: true, league: 'gold' }, clientId: 12 });
    const other = sdk(hub, fake.FAKE_OTHER_CLIENT).baziness;
    await assert.rejects(other.gameBanners.get(userId), (e: unknown) => e instanceof BazinessError && e.status === 403);
    await baziness.gameBanners.seen(banner.id, userId);
    await baziness.gameBanners.click(banner.id, userId);
    assert.deepEqual((await state()).gameBannerEvents, [
      { gameBannerId: banner.id, userId, eventType: 'seen', clientId: 12 },
      { gameBannerId: banner.id, userId, eventType: 'click', clientId: 12 },
    ]);
    await control(hub, 'fail', { path: '/api/content/game-banner-event', status: 500, times: 1 });
    await assert.rejects(baziness.gameBanners.seen(banner.id, userId), (e: unknown) => e instanceof BazinessError && e.status === 500);
    await assert.rejects(baziness.gameBanners.click(banner.id, 0), TypeError);
    await assert.rejects(baziness.gameBanners.get(0), TypeError);
    assert.equal((await state()).requests.filter(r => r.path === '/api/content/game-banner-event').length, 3);
    const campaign = { id: 5, action: 'open_url' as const, iconUrl: 'https://example.test/c.png', text: 'Autumn', url: 'https://baziness.com/autumn', color: null, target: null };
    await control(hub, 'game-banner', { banner: campaign });
    assert.deepEqual(await baziness.gameBanners.get(userId), campaign);
    await control(hub, 'game-banner', { banner: { id: 6, action: 'open_game', iconUrl: 'x', text: 'x' } });
    await assert.rejects(baziness.gameBanners.get(userId), (e: unknown) => e instanceof BazinessError && e.operation === 'getGameBanner');
  });
});

describe('health', () => {
  const heartbeats = async () => (await state()).heartbeats;
  const until = async (done: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 200 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it('sends nothing until started, then one heartbeat at once, however often it is started', async () => {
    const { baziness } = sdk(hub);
    await baziness.players.signIn(device);
    assert.deepEqual(await heartbeats(), []);
    assert.equal(baziness.health.isRunning, false);

    baziness.health.start();
    baziness.health.start();
    await until(async () => (await heartbeats()).length > 0);
    assert.deepEqual(await heartbeats(), [{ clientId: 12, sdk: 'server-node', sdkVersion: SDK_VERSION }]);
    assert.equal(baziness.health.isRunning, true);

    await baziness.close();
    assert.equal(baziness.health.isRunning, false);
  });

  it('keeps going through an outage and warns about it once', async () => {
    const warnings: string[] = [];
    const quiet = () => {};
    const { baziness } = sdk(hub, {
      http: { retryBaseMs: 1, maxAttempts: 1, breakerThreshold: 0 },
      logger: { info: (m: string) => warnings.push(m), warn: (m: string) => warnings.push(m), error: quiet },
    });
    await control(hub, 'fail', { path: '/api/client/heartbeat', status: 503, times: 2 });
    baziness.health.start();
    await until(() => warnings.length > 0);
    assert.equal(baziness.health.isRunning, true);
    assert.equal(warnings.filter((w) => w.includes('heartbeat')).length, 1);
    await assert.rejects(baziness.health.send(), (e: unknown) => e instanceof BazinessError && e.status === 503);
    await baziness.health.send();
    assert.equal((await heartbeats()).length, 1);
    await baziness.close();
  });

  it('names the SDK and its version on every call', async () => {
    const { baziness } = sdk(hub);
    await baziness.players.signIn(device);
    const agents = new Set((await state()).requests.map((r) => r.userAgent));
    assert.deepEqual([...agents], [`baziness-server-node/${SDK_VERSION}`]);
  });
});

describe('account data', () => {
  it('answers without the national id, which the platform no longer shares', async () => {
    const { baziness } = sdk(hub);
    const { userId } = await baziness.players.signIn(device);
    assert.equal(await baziness.players.accountData(userId), null);
    await control(hub, 'phone-login', { userId, phone: '09121234567' });
    const account = await baziness.players.accountData(userId);
    assert.equal(account?.phoneNumber, '09121234567');
    assert.equal(account?.nationalCode, '');
  });
});
