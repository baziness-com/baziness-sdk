# @baziness/server

Baziness for your game **server** (Node 18+). It keeps the client secret, gives your players'
devices their tokens and link codes, gives BaziCoins (formerly Gita coins), reports purchases and sends trusted
analytics (sessions, device data, sign-ins, game events). It stores no player token: the client
secret gets any of your players' tokens whenever one is needed (cached in memory).

## Install

```bash
npm install @baziness/server
```

## Quick start

```ts
import { BazinessServer } from '@baziness/server';

const baziness = BazinessServer.fromEnv(process.env, { logger: console });
// BAZINESS_ENVIRONMENT=staging|production, BAZINESS_CLIENT_ID, BAZINESS_CLIENT_SECRET

const session = await baziness.players.signIn({ deviceId, platform: 'Web', store: 'Direct', userId, linkCode });
const { code } = await baziness.players.linkCode(session.userId);       // open a Baziness page
await baziness.coins.add({ userId: session.userId, amount: 50, grantKey: `match:${matchId}` });
await baziness.purchases.record({ userId, amount: 49000, gateway: 'cafebazaar', orderId, sku });
baziness.analytics.sessions.start(userId, { device });                   // on connect
baziness.analytics.levelComplete(userId, { level: 7, score: 1200 });     // one method per event
baziness.analytics.sessions.end(userId);                                 // on disconnect
const bazinessUserId = await baziness.players.findByPhone('09121234567'); // or null
const bundleId = await baziness.offers.get(playerId);                    // your player id; or null
await baziness.close();                                                   // on shutdown
```

## Coins

```ts
try {
  await baziness.coins.add({ userId, amount: 50, grantKey: `match:${matchId}` });
} catch (error) {
  if (error instanceof BazinessError && error.code === ErrorCodes.insufficientGameBalance) alertTheTeam();
  throw error; // nothing was paid: do not show the coins
}
```

Sent again, the same payout never pays twice: it answers `alreadyCredited: true`. A refused payout throws, nothing was paid
by the call, and the code says why:

| Code | What it means |
| --- | --- |
| `insufficient_game_balance` | Your game's own coin wallet is short. The same call works once it is topped up. |
| `unknown_player` | The user id is not one of your game's players. |
| `transaction_id_used` | The transaction id belongs to another payout. Only possible with ids of your own. |
| `add_coin_refused` | The platform did not say why. |

**Many players at once**, e.g. the winners of a tournament, up to 500 in one call:

```ts
const { paidCount, results } = await baziness.coins.addMany(
  winners.map((w) => ({ userId: w.userId, amount: w.prize, grantKey: `cup:${cupId}`, metadata: { rank: w.rank } })),
);
const refused = results.filter((r) => r.status === 'refused');   // r.reason says why
```

When your wallet cannot cover all of them, none is paid (`insufficient_game_balance`). A payout that can never be
paid is refused in the results and the others are paid. When the call fails without an answer, call it again with
the same payouts: those paid before answer `already_paid` and are not paid again.

**Where a player's coins came from**, newest first:

```ts
const { items, totalPages } = await baziness.coins.history(userId, { page: 1, pageSize: 20 }); // direction: 'earned' | 'spent'
// items: { change: 50, date, purpose: 'ClientAddResource', label, status: 'success', transactionId }
```

The history shows what happened in your game only, so it does not add up to the balance, which counts the
player's other games too.

## The player's install campaign

```ts
// When the player opens the game: the device as your server saw it.
const campaign = await baziness.players.campaign(userId, {
  ip: req.ip,                         // the player's IP (with a proxy in front: the forwarded one)
  userAgent: req.get('user-agent'),
  deviceModel: device.model,          // from the device SDK's DeviceInfo
  osVersion: device.osVersion,
});
// { status: 'attributed', matchType: 'probabilistic', utmSource: 'instagram', campaignCode: 'autumn', … }
```

An install that came with no campaign (no campaign link, UTMs, store referrer or APK campaign) is
`pending` for 24 hours after its first open. Asking with the device's fingerprint during that time
matches it to the campaign link click it most likely followed: `matchType: 'probabilistic'`. A
link, referrer or APK campaign is `deterministic` and always wins. Once `status` is no longer
`pending` the answer is final. The web and Unity SDKs can also ask from the device itself
(`campaign.get()`, `BazinessSdk.GetCampaignAsync()`).

## Baziness Pay

Baziness Pay is the web checkout (`pay.baziness.com`) for packages registered in Pay under your app's
package name. The device opens the checkout and, when the player taps "Complete purchase", finds the
paid payment and sends its token to your server:

```ts
const pay = baziness.pay('com.example.game');       // your app in Baziness Pay (Pay's pname)
if (await pay.verify(playerId, sku, token)) {        // your player id; the token must be this payment's
  await grantOnce(playerId, sku, token);             // your own grant, once per token
  const consumed = await pay.consumePayment(playerId, sku); // the player can buy it again
  // consumed.amount: what the player paid, after any discount code
}
const payment = await pay.find(playerId, sku);       // or null: complete it without a device token
```

Report each payment you granted like any other purchase: `purchases.record` with gateway `baziness_pay`
and the payment's token as the order id (provider: `payment.gateway`, when you have it). Report
`consumed.amount` as its amount: what the player paid after a discount code (a 100,000 Toman package
with a 20% code is 80,000), with `originalAmount` and `discountAmount` beside it. A code that covered the
whole price leaves 0: no revenue to report. `amount` is absent only when the consume's answer was lost
(or Pay is older): fall back to the package's price. `pay.consume` still answers just true or false. `BAZINESS_PAY_BASE_URL`
(or `payBaseUrl`) overrides the environment's Pay address.

`npm test` runs 50 tests against the shared fake platform in `../tools/fake-hub`.

## Heartbeats and alerts (optional)

```ts
baziness.health.start();   // once your server is up
```

A heartbeat every minute tells Baziness that your server is up. When none arrives for 5 minutes, the game's
developers see an alert in the admin panel and get it on Telegram if they connected it there. The same page
warns about a low coin balance and an outdated SDK, and shows the SDK version your server runs (every call
names it in the `User-Agent`), so those two work without heartbeats.

Heartbeats go out in the background and never affect the SDK's other calls: a failed one is logged once per
outage. They stop with `baziness.close()` or `health.stop()`. With several servers, start them on each: the game counts as up while any of
them is heard from. For a schedule of your own, call `health.send()` yourself at least every 4 minutes.

## Sponsor ads

```ts
const ad = await baziness.ads.get(); // null for no ad (204 or JSON null)
if (ad) {
  // Send ad.id, ad.title, ad.imageUrl and ad.link to your client.
  await baziness.ads.seen(ad.id, bazinessUserId); // once when shown
  // On a later click of the same ad:
  await baziness.ads.click(ad.id, bazinessUserId);
}
```

These are server-only calls using the SDK's shared client authentication, at `/content/get-ad`
and `/content/ad-event`. Use the **Baziness user id**, not your game player id. Fetching does not
count a view; caching is up to the game. Do not retry tracking in your own loop: events are not
idempotent, and the SDK does not replay a timeout, HTTP 500 or 504. Handle failures as optional
features, independently of gameplay.

## Game home banner

```ts
const banner = await baziness.gameBanners.get(bazinessUserId, { level: 7, purchases: 2 }); // null for no banner
if (banner) {
  // Send banner.action, iconUrl, text, url, color and banner.target to your client.
  await baziness.gameBanners.seen(banner.id, bazinessUserId); // once when shown
  await baziness.gameBanners.click(banner.id, bazinessUserId); // when tapped
}
```

The banner beside the Baziness store on your game's home. Ask for it each time the home opens:
Baziness picks it for this player from the games of their Baziness account, the daily and total
caps per player and the conditions set in the admin panel for your game. A player without a
Baziness account (no phone number linked yet) only gets banners the panel shows to players without
an account, and segment targeting never applies to them. `context` carries the
values those conditions read, such as `level` or `purchases` (strings, numbers or booleans, at most
50 keys). Every banner has an icon, a text, an optional background color (`#RRGGBB` or
`#RRGGBBAA`) and an `action`: `open_game` sends the player to another Baziness game (`target`:
its client id, slug, web address and store links; `url` is that game's web address when it has one)
and `open_url` opens `url`. A player who installed your game from CafeBazaar or Myket only gets
the offered game's link in that store (as `url` and the only entry of `target.links`), and no offer
for a game that is not there. No banner (204) means the store banner takes the whole row.

Use the **Baziness user id**, not your game's player id. Fetching does not count a view: report
`seen` once when the banner is shown (the caps count it) and `click` when the player taps it. Retain
the full `long` id. Do not retry tracking in your own loop: events are not idempotent, and the SDK
does not replay a timeout, HTTP 500 or 504. The calls go to `/content/get-game-banner` and
`/content/game-banner-event` with the SDK's shared client authentication.
