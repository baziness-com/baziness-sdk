# Baziness.Server

Baziness for your game **server** (.NET 8 or newer, no dependencies). Same API and behaviour as
`@baziness/server` and `baziness-server`. It keeps the client secret, gives your players' devices
their tokens and link codes, gives BaziCoins (formerly Gita coins), reports purchases and sends trusted analytics
(sessions, device data, sign-ins, game events). It stores no player token: the client secret gets any
of your players' tokens whenever one is needed.

## Install

```bash
dotnet add package Baziness.Server
```

## Quick start

```csharp
using Baziness.Server;

// BAZINESS_ENVIRONMENT=staging|production, BAZINESS_CLIENT_ID, BAZINESS_CLIENT_SECRET
await using var baziness = BazinessServer.FromEnv(logger: BazinessLogger.Console);

var session = await baziness.Players.SignInAsync(
    new SignInRequest(deviceId, BazinessPlatform.Web, BazinessStore.Direct) { UserId = userId, LinkCode = linkCode });
var link = await baziness.Players.LinkCodeAsync(session.UserId);          // open a Baziness page: link.Code
await baziness.Coins.AddAsync(session.UserId, 50, $"match:{matchId}");
await baziness.Purchases.RecordAsync(new RecordPurchaseRequest
{
    UserId = session.UserId, Amount = 49000, Gateway = PaymentGateway.CafeBazaar, OrderId = orderId, Sku = sku
});
baziness.Analytics.Sessions.Start(session.UserId, new SessionStartOptions { Device = device });   // on connect
baziness.Analytics.LevelComplete(session.UserId, "7", score: 1200);       // one method per event
baziness.Analytics.Sessions.End(session.UserId);                          // on disconnect
var bazinessUserId = await baziness.Players.FindByPhoneAsync("09121234567");   // or null
var bundleId = await baziness.Offers.GetAsync(playerId);                  // your player id; or null
await baziness.CloseAsync();                                              // on shutdown
```

One instance per process; it is safe to share. With a DI container, register it as a singleton:

```csharp
services.AddSingleton(provider =>
{
    var log = provider.GetRequiredService<ILogger<BazinessServer>>();
    return new BazinessServer(new BazinessServerOptions
    {
        Environment = BazinessEnvironment.Staging,   // Production after the platform team's review
        ClientId = clientId,
        ClientSecret = clientSecret,
        Logger = BazinessLogger.From(
            m => log.LogInformation("{Message}", m),
            m => log.LogWarning("{Message}", m),
            m => log.LogError("{Message}", m))
    });
});
```

`BazinessServer` is `IAsyncDisposable`, so the container sends the remaining analytics when it shuts down.
Every call that goes to the network takes an optional `CancellationToken`.

## Coins

```csharp
try
{
    await baziness.Coins.AddAsync(userId, 50, $"match:{matchId}");
}
catch (BazinessException e) when (e.Code == BazinessErrorCodes.InsufficientGameBalance)
{
    AlertTheTeam();
    throw;   // nothing was paid: do not show the coins
}
```

Sent again, the same payout never pays twice: it answers `AlreadyCredited`. A refused payout throws, nothing was paid
by the call, and the code says why:

| Code | What it means |
| --- | --- |
| `insufficient_game_balance` | Your game's own coin wallet is short. The same call works once it is topped up. |
| `unknown_player` | The user id is not one of your game's players. |
| `transaction_id_used` | The transaction id belongs to another payout. Only possible with ids of your own. |
| `add_coin_refused` | The platform did not say why. |

**Many players at once**, e.g. the winners of a tournament, up to 500 in one call:

```csharp
var paid = await baziness.Coins.AddManyAsync(winners.Select(w =>
    new CoinPayout(w.UserId, w.Prize, $"cup:{cupId}") { Metadata = new { rank = w.Rank } }).ToList());
var refused = paid.Results.Where(r => r.Status == CoinPayoutStatus.Refused);   // r.Reason says why
```

When your wallet cannot cover all of them, none is paid (`insufficient_game_balance`). A payout that can never be
paid is refused in the results and the others are paid. When the call fails without an answer, call it again with
the same payouts: those paid before answer `CoinPayoutStatus.AlreadyPaid` and are not paid again.

**Where a player's coins came from**, newest first:

```csharp
var history = await baziness.Coins.HistoryAsync(userId, page: 1, pageSize: 20);   // direction: CoinDirection.Earned / Spent
foreach (var t in history.Items) { /* t.Change 50, t.Date, t.Purpose "ClientAddResource", t.Label, t.Status, t.TransactionId */ }
```

The history shows what happened in your game only, so it does not add up to the balance, which counts the
player's other games too.

## The player's install campaign

```csharp
// When the player opens the game: the device as your server saw it.
var campaign = await baziness.Players.CampaignAsync(userId, new DeviceFingerprint
{
    Ip = request.HttpContext.Connection.RemoteIpAddress?.ToString(),   // with a proxy in front: the forwarded one
    UserAgent = request.Headers.UserAgent,
    DeviceModel = device.Model,                                        // from the device SDK's DeviceInfo
    OsVersion = device.OsVersion
});
// campaign.Status "attributed", campaign.MatchType "probabilistic", campaign.UtmSource, campaign.CampaignCode …
```

An install that came with no campaign (no campaign link, UTMs, store referrer or APK campaign) is
`pending` for 24 hours after its first open. Asking with the device's fingerprint during that time
matches it to the campaign link click it most likely followed (`MatchType` `probabilistic`). A link,
referrer or APK campaign is `deterministic` and always wins; once the campaign is no longer pending
(`IsPending`) the answer is final. The web and Unity SDKs can also ask from the device itself
(`campaign.get()`, `BazinessSdk.GetCampaignAsync()`).

## Baziness Pay

Baziness Pay is the web checkout (`pay.baziness.com`) for packages registered in Pay under your app's
package name. The device opens the checkout and, when the player taps "Complete purchase", finds the
paid payment and sends its token to your server:

```csharp
var pay = baziness.Pay("com.example.game");             // your app in Baziness Pay (Pay's pname)
if (await pay.VerifyAsync(playerId, sku, token))        // your player id; the token must be this payment's
{
    await GrantOnce(playerId, sku, token);              // your own grant, once per token
    var consumed = await pay.ConsumePaymentAsync(playerId, sku); // the player can buy it again
    // consumed.Amount: what the player paid, after any discount code
}
var payment = await pay.FindAsync(playerId, sku);       // or null: complete it without a device token
```

Report each payment you granted like any other purchase: `Purchases.RecordAsync` with gateway
`PaymentGateway.BazinessPay` and the payment's token as the order id (provider: `payment.Gateway`, when you
have it). Report `consumed.Amount` as its amount: what the player paid after a discount code (a 100,000 Toman
package with a 20% code is 80,000), with `OriginalAmount` and `DiscountAmount` beside it. A code that covered
the whole price leaves 0: no revenue to report. `Amount` is null only when the consume's answer was lost (or
Pay is older): fall back to the package's price. `ConsumeAsync` still answers just true or false. `BAZINESS_PAY_BASE_URL` (or `BazinessServerOptions.PayBaseUrl`) overrides the environment's Pay
address.

## Heartbeats and alerts (optional)

```csharp
baziness.Health.Start();   // once your server is up
```

A heartbeat every minute tells Baziness that your server is up. When none arrives for 5 minutes, the game's
developers see an alert in the admin panel and get it on Telegram if they connected it there. The same page
warns about a low coin balance and an outdated SDK, and shows the SDK version your server runs (every call
names it in the `User-Agent`), so those two work without heartbeats.

Heartbeats go out in the background and never affect the SDK's other calls: a failed one is logged once per
outage. They stop with `CloseAsync()` or `Health.Stop()`. With several servers, start them on each: the game counts as up while any of
them is heard from. For a schedule of your own, call `Health.SendAsync()` yourself at least every 4 minutes.

## Errors

A failed call throws `BazinessException`, with the platform's `Code` and the HTTP `Status` when it answered.
`IsUnavailable` means the platform could not be reached or answered 5xx: carry on without it. An expired or used
link code is not an error (`LinkCodeRejected`), analytics never throws, and the SDK retries what is safe to retry,
within a 15-second budget per call.

```bash
./build.sh           # 61 tests against the shared fake platform (needs Node), then out/Baziness.Server.<version>.nupkg
```

## Sponsor ads

```csharp
var ad = await baziness.Ads.GetAsync(cancellationToken); // null for no ad (204 or JSON null)
if (ad != null)
{
    // Send ad.Id, ad.Title, ad.ImageUrl and ad.Link to your client.
    await baziness.Ads.SeenAsync(ad.Id, bazinessUserId, cancellationToken); // once when shown
    // On a later click of the same ad:
    await baziness.Ads.ClickAsync(ad.Id, bazinessUserId, cancellationToken);
}
```

Server-only calls use the SDK's shared client authentication at `/content/get-ad` and
`/content/ad-event`. Use the **Baziness user id**, not your game player id. Fetching does not
count a view; caching is up to the game. Retain the full `long` ad id for tracking. Do not retry
tracking in your own loop: events are not idempotent, and the SDK does not replay a timeout,
HTTP 500 or 504. Handle failures independently of gameplay.

## Game home banner

```csharp
var banner = await baziness.GameBanners.GetAsync(bazinessUserId,
    new Dictionary<string, object?> { ["level"] = 7, ["purchases"] = 2 });   // null for no banner
if (banner != null)
{
    // Send banner.Action, IconUrl, Text, Url, Color and banner.Target to your client.
    await baziness.GameBanners.SeenAsync(banner.Id, bazinessUserId);           // once when shown
    await baziness.GameBanners.ClickAsync(banner.Id, bazinessUserId);          // when tapped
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
