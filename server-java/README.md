# baziness-server (Java)

Baziness for your game **server**, Java 8+, no dependencies — made for SmartFox extensions like
Yatzy's, and any other JVM server. Same API and behaviour as `@baziness/server`.

## Install

Download `baziness-sdk-java-2.10.0.jar` from the
[v2.10.0 GitHub release](https://github.com/baziness-com/baziness-sdk/releases/tag/v2.10.0) and add
it to your server's classpath. The JAR has no runtime dependencies and targets Java 8.

```bash
javac -cp baziness-sdk-java-2.10.0.jar YourGameServer.java
```

## Quick start

```java
// No player token to store: the client secret gets any player's token whenever one is needed.
BazinessServer baziness = BazinessServer.fromEnv(System.getenv()).build();

SignInResult session = baziness.players().signIn(
        new SignInRequest(deviceId, "Android", "CafeBazaar").userId(savedUserId).linkCode(linkCode));
Players.LinkCode code = baziness.players().linkCode(session.userId);
baziness.coins().add(session.userId, 50, "match:" + matchId, null);
baziness.analytics().sessions().start(session.userId, device);   // SmartFox USER_LOGIN
baziness.analytics().sessions().end(session.userId);             // USER_DISCONNECT / USER_LOGOUT
baziness.analytics().levelComplete(session.userId, "7", 1200.0, null);   // one method per event
long byPhone = baziness.players().findByPhone("09121234567");            // 0 when none of your players
Integer bundleId = baziness.offers().get(playerId);                       // your player id; null for none
baziness.close();                                                // extension destroy()
```

## Coins

```java
try {
    baziness.coins().add(userId, 50, "match:" + matchId, null);
} catch (BazinessException e) {
    if (e.hasCode(BazinessException.INSUFFICIENT_GAME_BALANCE)) alertTheTeam();
    throw e;   // nothing was paid: do not show the coins
}
```

Sent again, the same payout never pays twice: it answers `alreadyCredited`. A refused payout throws, nothing was paid
by the call, and the code says why:

| Code | What it means |
| --- | --- |
| `insufficient_game_balance` | Your game's own coin wallet is short. The same call works once it is topped up. |
| `unknown_player` | The user id is not one of your game's players. |
| `transaction_id_used` | The transaction id belongs to another payout. Only possible with ids of your own. |
| `add_coin_refused` | The platform did not say why. |

**Many players at once**, e.g. the winners of a tournament, up to 500 in one call:

```java
List<Coins.Payout> payouts = new ArrayList<Coins.Payout>();
for (Winner w : winners) {
    payouts.add(new Coins.Payout(w.userId, w.prize, "cup:" + cupId).metadata(Collections.singletonMap("rank", w.rank)));
}
for (Coins.PayoutResult r : baziness.coins().addMany(payouts).results) {
    if (r.status == Coins.PayoutStatus.REFUSED) logger.warn(r.userId + " was not paid: " + r.reason);
}
```

When your wallet cannot cover all of them, none is paid (`insufficient_game_balance`). A payout that can never be
paid is refused in the results and the others are paid. When the call fails without an answer, call it again with
the same payouts: those paid before answer `ALREADY_PAID` and are not paid again.

**Where a player's coins came from**, newest first:

```java
Coins.History history = baziness.coins().history(userId, 1, 20, null);   // or Coins.Direction.EARNED / SPENT
for (Coins.Transaction t : history.items) {
    // t.change 50, t.date "2026-12-29T10:15:30Z", t.purpose "ClientAddResource", t.label, t.status, t.transactionId
}
```

The history shows what happened in your game only, so it does not add up to the balance, which counts the
player's other games too.

## The player's install campaign

```java
// When the player logs in: the device as your server saw it (SmartFox: the session's address).
Campaign campaign = baziness.players().campaign(userId,
        new DeviceFingerprint(user.getSession().getAddress(), userAgent).withDevice(device.model, device.osVersion));
// campaign.status "attributed", campaign.matchType "probabilistic", campaign.utmSource, campaign.campaignCode …
```

An install that came with no campaign (no campaign link, UTMs, store referrer or APK campaign) is
`pending` for 24 hours after its first open. Asking with the device's fingerprint during that time
matches it to the campaign link click it most likely followed (`matchType` `probabilistic`). A link,
referrer or APK campaign is `deterministic` and always wins; once the campaign is no longer pending
(`isPending()`) the answer is final.

Calls block: make them from a worker thread, never from SmartFox's I/O threads.

## Baziness Pay

Baziness Pay is the web checkout (`pay.baziness.com`) for packages registered in Pay under your app's
package name. The device opens the checkout and, when the player taps "Complete purchase", finds the
paid payment and sends its token to your server:

```java
Pay pay = baziness.pay("com.example.game");          // your app in Baziness Pay (Pay's pname)
if (pay.verify(playerId, sku, token)) {              // your player id; the token must be this payment's
    grantOnce(playerId, sku, token);                 // your own grant, once per token
    Pay.ConsumedPayment consumed = pay.consumePayment(playerId, sku); // the player can buy it again
    // consumed.amount: what the player paid, after any discount code
}
Pay.Payment payment = pay.find(playerId, sku);       // or null: complete it without a device token
```

Report each payment you granted like any other purchase: `purchases().record` with gateway
`baziness_pay` and the payment's token as the order id (provider: `payment.gateway`, when you have it).
Report `consumed.amount` as its amount: what the player paid after a discount code (a 100,000 Toman
package with a 20% code is 80,000), with `originalAmount` and `discountAmount` beside it. A code that
covered the whole price leaves 0: no revenue to report. `amount` is null only when the consume's answer
was lost (or Pay is older): fall back to the package's price. `consume` still answers just true or false.
`BAZINESS_PAY_BASE_URL` (or `Builder.payBaseUrl`) overrides the environment's Pay address.

```bash
./build.sh           # javac --release 8 → out/baziness-server-2.10.0.jar, then 28 tests (needs Node for the fake platform)
```

## Heartbeats and alerts (optional)

```java
baziness.health().start();   // once your server is up (SmartFox: the extension's init())
```

A heartbeat every minute tells Baziness that your server is up. When none arrives for 5 minutes, the game's
developers see an alert in the admin panel and get it on Telegram if they connected it there. The same page
warns about a low coin balance and an outdated SDK, and shows the SDK version your server runs (every call
names it in the `User-Agent`), so those two work without heartbeats.

Heartbeats go out in the background and never affect the SDK's other calls: a failed one is logged once per
outage. They stop with `baziness.close()` or `health().stop()`. With several servers, start them on each: the game counts as up while any of
them is heard from. For a schedule of your own, call `health().send()` (it blocks) yourself at least every 4 minutes.

## Sponsor ads

The server fetches the ad assigned to its game with the same client authentication as players
and coins. No extra platform library, token manager or HTTP client is needed.

```java
Ads.Ad ad = baziness.ads().get(); // null for no ad (204 or JSON null)
if (ad != null) {
    // Send ad.id, ad.title, ad.imageUrl and ad.link to your game client.
    baziness.ads().seen(ad.id, bazinessUserId); // once when shown
    // Later, when the player clicks the same ad:
    baziness.ads().click(ad.id, bazinessUserId);
}
```

Use the **Baziness user id**, not your game's player id. Fetching does not count a view; caching
is up to the game. Retain the full `long` ad id for tracking. Events are not idempotent and must
not be retried in your own loop: the SDK does not replay a timeout, HTTP 500 or 504. Ads and
tracking use `/content/get-ad` and `/content/ad-event`, not the advertising analytics API.
Calls block; fetch on a worker and report events in the background so ads cannot stall gameplay.

## Game home banner

```java
Map<String, Object> context = new HashMap<String, Object>();
context.put("level", 7);
context.put("purchases", 2);
GameBanners.GameBanner banner = baziness.gameBanners().get(bazinessUserId, context); // null for no banner
if (banner != null) {
    // Send banner.action, iconUrl, text, url, color and banner.target to your game client.
    baziness.gameBanners().seen(banner.id, bazinessUserId); // once when shown
    baziness.gameBanners().click(banner.id, bazinessUserId); // when tapped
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
Calls block; fetch on a worker so the banner cannot stall the home screen.
