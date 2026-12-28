# Changelog

## [3.0.0] - 2026-12-29

- No change in the Unity SDK: the server SDKs say why coins were refused (a breaking change there), pay many
  players at once and show a player's coin history, and all SDKs share one version.

## [2.10.0] - 2026-12-29

- No change in the Unity SDK: the server SDKs added heartbeats and no longer hand out national ids, and all
  SDKs share one version.

## [2.9.0] - 2026-12-16

- No change in the Unity SDK: the server SDKs answer what the player paid for a discounted Baziness Pay
  checkout (`consumePayment`), and all SDKs share one version.

## [2.8.0] - 2026-12-16

- No change in the Unity SDK: the server SDKs added game home banners, and all SDKs share one version.

## [2.7.0] - 2026-12-14

- **The retry button opens the page with a new link code**: it loaded the old address again, whose code the
  slow first load had often used already. The page then no longer knew the player, and a sign-in on it gave
  the game the token of the person's Baziness app user instead of its own player's. A page view of your own
  that can load again gets a new address from `IRetryPageView.FreshUrl`.

## [2.6.0] - 2026-11-15

- **A campaign link code reported after the first session reaches Baziness**: `SetInstallReferrer`,
  `SetCampaignAttribution` and `ReportTrackerAttribution` sent it as `campaignCode`, which the platform does
  not read, so a `bz_lc` from AppMetrica's deferred deep link was lost when it came after the session. It is
  sent as `linkCode` now.
- `ReportTrackerDevice` docs: pass AppMetrica's `DeviceIdHash` (`StartupParamsKey.AppMetricaDeviceIDHash`); its
  `DeviceId` is another value and never matches.

## [2.5.0] - 2026-11-11

- **`BazinessSdk.ReportTrackerDevice(tracker, deviceId)`**: tell Baziness the id an attribution tracker
  gave the device (AppMetrica device id). AppMetrica never tells the app which campaign an install came
  from, so Baziness reads it from AppMetrica's own records and matches it by this id; this is what
  attributes Google Ads installs, APK installs and tracking links without a deep link. Callable before or
  after `Initialize`, on any thread; sent once per player as the event `baziness:tracker:device`
  (props `tracker`, `device_id`). Keep calling `ReportTrackerAttribution` too.
- No change in the other SDKs: they share one version.

## [2.4.0] - 2026-11-08

- Server SDKs (Java, Node, .NET): `ads` fetches the game's sponsor ad and reports explicit `seen`
  and `click` events with the Baziness user id. Uses the SDK's shared client authentication,
  timeouts and retry policy; tracking is not retried after an uncertain outcome. No old platform
  library or separate HTTP/auth implementation is needed.
- Unity and Web share the release version; no device API change. Ad administration and trusted
  impression/click tracking are server operations.


## 2.3.0 — 2026-11-04

- The page reaches the sheet's top, under the handle, like the web SDK's: the handle strip
  (`handleStripHeight`, `handleSize`, `handleColor`) lies over the top of the page, which shows under it,
  where it used to be an empty strip above the page; the page's corners round like the sheet's
  (`cornerRadius`). Tapping the handle closes the page; dragged, the sheet follows the finger on Android
  (elsewhere the page's content follows) and closes past `dragToClose` or springs back.

## 2.2.0 — 2026-11-04

- No change in this package: the SDKs share one version, and 2.2.0 changes the web SDK's page sheet.

## 2.1.1 — 2026-11-03

- No change in this package: the SDKs share one version, and 2.1.1 changes the web SDK's page sheet.

## 2.1.0 — 2026-11-03

- No change in this package: the SDKs share one version, and 2.1.0 adds the .NET server SDK.

## 2.0.0 — 2026-11-03

- No API change. Players' tokens from your server are long-lived again (the platform withdrew
  refresh tokens and 15-minute access tokens), so the session renews only when a call answers 401.
  Update your server SDK to 2.0.0 as well: earlier versions can no longer sign players in.

## 1.5.0 — 2026-11-01

- Baziness Pay, the web checkout: `BazinessSdk.OpenCheckoutAsync(sku, playerId)` opens the checkout page
  with the player's Baziness token; `BazinessSdk.FindPaymentAsync(sku, playerId)` returns the paid,
  unconsumed payment (or null) when the player taps your "Complete purchase" button. Send its `Token`
  to your server (server SDK: `pay.verify`, then `pay.consume`). `BazinessSdk.Pay`, `BazinessUrls.Pay`,
  options `PayBaseUrlOverride` / `PayPackageName` (settings: `payBaseUrlOverride`).

## 1.4.0 — 2026-11-01

- `BazinessSdk.GetCampaignAsync()`: the install's campaign (`Campaign`), asked from the device. One that
  came with no campaign is pending for 24 h after first open and is matched by this device's
  fingerprint to a recent campaign link click (`matchType` `probabilistic`).
- A late `SetInstallReferrer` / `SetCampaignAttribution` report carries the device model and OS version,
  so one without a campaign can still be matched.

## 1.3.0 — 2026-10-31

- The page view appears at once and starts the web view while your server makes the link code
  (`IInstantPageView.ShowLoading`; the built-in `BazinessWebView` implements it).
- Smoother slides: ease-out open in 0.3 s, ease-in close in 0.25 s (`PageViewStyle` defaults).

## 1.2.1 — 2026-10-31

- `BazinessSdk.IsPageOpen`: skip your own back-button handling while a page is up.

## 1.2.0 — 2026-10-31

- Safe-area insets go to pages in percent of the screen height (1.1.0 sent pixels).
- `SetCampaignAttribution` for the campaign an attribution SDK reports; `GetReferralRewardCountAsync`.
- The web view is built in: gree unity-webview is bundled and `BazinessWebView` (backdrop, spinner, close
  button, slide animations; `PageViewStyle`) is the default page view. Remove your own copy of gree.
  The gree sample is removed.
- `BackendSession.FromDictionary` reads `long` / `int` values (an `IGameBackend` over SmartFox).

## 1.1.0 — 2026-10-26

One analytics method per event (`BazinessSdk.Analytics.LevelComplete(…)`, …); sessions come from
your game server, which keeps no player token.

## 1.0.1 — 2026-10-25

Release automation validation; SDK behavior is unchanged from 1.0.0.

## 1.0.0 — 2026-10-25

First release: `BazinessSdk` (pages with one-time link codes, coin balance, session through your
game server, deep-link sign-in hand-over, first-touch attribution and install referrer, device info,
persisted player analytics), `HttpGameBackend`, `UnityHttp`, `IPageView` with the gree sample.
