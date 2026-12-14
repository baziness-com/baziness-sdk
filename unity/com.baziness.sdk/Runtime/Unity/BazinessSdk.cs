using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using UnityEngine;

namespace Baziness
{
    /// <summary>Everything <see cref="BazinessSdk.Initialize(BazinessOptions)"/> needs.</summary>
    public sealed class BazinessOptions
    {
        public BazinessEnvironment Environment = BazinessEnvironment.Staging;
        /// <summary>Your platform package name (<c>packageName</c> on every page).</summary>
        public string PackageName;
        /// <summary>Your game name (<c>game_name</c> on the reward and game-offer pages).</summary>
        public string GameName;
        /// <summary><c>Direct</c>, <c>GooglePlay</c>, <c>AppStore</c>, <c>CafeBazaar</c> or <c>Myket</c>.</summary>
        public string Store = "Direct";
        /// <summary>Your server's side: sessions, link codes, login, logout. See <see cref="HttpGameBackend"/>.</summary>
        public IGameBackend Backend;
        /// <summary>How the built-in page view looks (backdrop, spinner, close button). Default: Yatzy's look.</summary>
        public PageViewStyle PageViewStyle;
        /// <summary>
        /// Your own page view, instead of the built-in one (the bundled web view on Android, iOS and macOS,
        /// the system browser elsewhere).
        /// </summary>
        public IPageView PageView;
        public string ApiBaseUrlOverride;
        public string PagesBaseUrlOverride;
        /// <summary>The Baziness Pay address your game already uses, instead of the environment's.</summary>
        public string PayBaseUrlOverride;
        /// <summary>Your app in Baziness Pay (Pay's <c>pname</c>). Default: <see cref="PackageName"/>.</summary>
        public string PayPackageName;
        public IHttp Http;
        public IQueueStorage EventStorage;

        public static BazinessOptions From(BazinessSettings settings)
        {
            return new BazinessOptions
            {
                Environment = settings.environment,
                PackageName = settings.packageName,
                GameName = settings.gameName,
                Store = settings.store,
                PageViewStyle = settings.pageView,
                ApiBaseUrlOverride = settings.apiBaseUrlOverride,
                PagesBaseUrlOverride = settings.pagesBaseUrlOverride,
                PayBaseUrlOverride = settings.payBaseUrlOverride
            };
        }
    }

    /// <summary>
    /// The Baziness SDK for Unity games. Your game server holds the secret and uses the Baziness
    /// server SDK; this side shows Baziness pages, reads the coin balance, collects attribution and
    /// device info, and sends player analytics.
    /// <code>
    /// BazinessSdk.Initialize(new BazinessOptions {
    ///     Environment = BazinessEnvironment.Staging, PackageName = "com.example.game", GameName = "example",
    ///     Store = "CafeBazaar", Backend = new HttpGameBackend(new UnityHttp(), "https://api.example.com/baziness") });
    /// await BazinessSdk.StartAsync();
    /// await BazinessSdk.OpenPage(BazinessPage.Shop);
    /// </code>
    /// </summary>
    public static class BazinessSdk
    {
        private const string AttributionKey = "baziness_attribution";

        private static BazinessOptions options;
        private static SessionManager sessions;
        private static string apiBase;
        private static string pagesBase;
        private static IHttp http;
        private static BazinessPage? openPage;
        private static float openedAt;
        private static int pageAttempt;
        private static bool started;
        private static BazinessRunner runner;
        // Trackers answer on their own threads, often before Initialize: kept here until the runner applies them.
        private static readonly object trackerLock = new object();
        private static readonly List<KeyValuePair<string, Attribution>> trackerAnswers = new List<KeyValuePair<string, Attribution>>();
        // Tracker name -> that tracker's id of this device, waiting for the signed-in user they are sent for.
        private static readonly Dictionary<string, string> trackerDevices = new Dictionary<string, string>();
        private const string TrackerDeviceKey = "baziness.tracker.device.";

        public static bool IsInitialized { get; private set; }
        public static BazinessEnvironment Environment => options?.Environment ?? BazinessEnvironment.Staging;
        public static DeviceInfo Device { get; private set; }
        /// <summary>First-touch attribution of this install, or null when it came with none.</summary>
        public static Attribution Attribution { get; private set; }
        public static BackendSession Session => sessions?.Current;
        public static bool IsLinkedToAccount => sessions?.Current?.IsLinkedToAccount ?? false;
        public static DeviceAnalytics Analytics { get; private set; }
        /// <summary>
        /// A Baziness page is on screen (or still sliding away). Skip your own back-button handling while it
        /// is: the page view closes on the same key press.
        /// </summary>
        public static bool IsPageOpen => options?.PageView?.IsOpen == true;
        public static CoinBalance Coins { get; private set; }
        public static ReferralRewards Referrals { get; private set; }
        /// <summary>The player's install campaign, matched by this device's fingerprint while pending (<see cref="GetCampaignAsync"/>).</summary>
        public static InstallCampaign InstallCampaign { get; private set; }
        /// <summary>Baziness Pay, the web checkout: see <see cref="OpenCheckoutAsync"/> and <see cref="FindPaymentAsync"/>.</summary>
        public static BazinessPay Pay { get; private set; }

        /// <summary>A new session (or null after logout). Your server's extra fields are on <c>Raw</c>.</summary>
        public static event Action<BackendSession> SessionChanged;
        /// <summary>The player signed in on a page; your server verified and linked the token. Its answer is passed on.</summary>
        public static event Action<Dictionary<string, object>> LoggedIn;
        /// <summary>The player signed out on a page: delete local player data and start over as a new visitor.</summary>
        public static event Action LoggedOut;
        public static event Action<BazinessPage> PageOpened;
        /// <summary>A page closed: refresh the coin balance.</summary>
        public static event Action<BazinessPage> PageClosed;
        /// <summary>A page asked to share text. Default when nobody listens: copy it to the clipboard.</summary>
        public static event Action<string> ShareRequested;

        public static void Initialize(BazinessSettings settings, IGameBackend backend, IPageView pageView = null)
        {
            var initOptions = BazinessOptions.From(settings);
            initOptions.Backend = backend;
            initOptions.PageView = pageView;
            Initialize(initOptions);
        }

        public static void Initialize(BazinessOptions initOptions)
        {
            if (initOptions == null) throw new ArgumentNullException(nameof(initOptions));
            if (string.IsNullOrEmpty(initOptions.PackageName)) throw new ArgumentException("PackageName is required");
            if (initOptions.Backend == null) throw new ArgumentException("Backend is required (see HttpGameBackend)");
            options = initOptions;
            options.PageView ??= BazinessWebView.IsSupported
                ? BazinessWebView.Create(options.PageViewStyle)
                : new ExternalBrowserPageView();
            http = options.Http ?? new UnityHttp();
            apiBase = (string.IsNullOrEmpty(options.ApiBaseUrlOverride) ? BazinessUrls.Api(options.Environment) : options.ApiBaseUrlOverride).TrimEnd('/');
            pagesBase = (string.IsNullOrEmpty(options.PagesBaseUrlOverride) ? BazinessUrls.Pages(options.Environment) : options.PagesBaseUrlOverride).TrimEnd('/');

            Device = UnityDevice.Collect(options.Store);
            Attribution = LoadAttribution();
            sessions = new SessionManager(options.Backend, Device);
            sessions.Changed += session =>
            {
                if (!string.IsNullOrEmpty(session?.SessionId)) Analytics.SessionId = session.SessionId;
                SessionChanged?.Invoke(session);
            };
            Analytics = new DeviceAnalytics(http, apiBase, sessions.Token, options.EventStorage ?? new FileQueueStorage())
            {
                SessionId = Guid.NewGuid().ToString(),
                AppVersion = Application.version,
                Warn = Debug.LogWarning
            };
            Coins = new CoinBalance(http, apiBase, sessions.Token);
            Referrals = new ReferralRewards(http, apiBase, sessions.Token);
            InstallCampaign = new InstallCampaign(http, apiBase, sessions.Token, Device);
            var payBase = string.IsNullOrEmpty(options.PayBaseUrlOverride) ? BazinessUrls.Pay(options.Environment) : options.PayBaseUrlOverride;
            Pay = new BazinessPay(http, payBase,
                string.IsNullOrEmpty(options.PayPackageName) ? options.PackageName : options.PayPackageName);

            // A launch from the Baziness app or another game: ?linkCode= on the deep link.
            HandleDeepLink(Application.absoluteURL, false);
            Application.deepLinkActivated -= OnDeepLink;
            Application.deepLinkActivated += OnDeepLink;
            if (Attribution == null && !string.IsNullOrEmpty(Device.installer))
            {
                // No campaign signal, but the store it came from still sets the channel.
                SaveAttribution(new Attribution { installer = Device.installer, landedAt = DateTime.UtcNow.ToString("o") });
            }

            if (runner == null)
            {
                var host = new GameObject("BazinessRunner") { hideFlags = HideFlags.HideInHierarchy };
                UnityEngine.Object.DontDestroyOnLoad(host);
                runner = host.AddComponent<BazinessRunner>();
            }
            IsInitialized = true;
        }

        /// <summary>Get the first session from your server (sends the launch link code and attribution).</summary>
        public static Task<BackendSession> StartAsync()
        {
            RequireInitialized();
            started = true;
            return sessions.Get();
        }

        /// <summary>Ask your server again, e.g. after your own login changed the player.</summary>
        public static Task<BackendSession> RefreshSessionAsync()
        {
            RequireInitialized();
            return sessions.Get(true);
        }

        /// <summary>A valid player token, renewed through your server when needed.</summary>
        public static Task<string> GetTokenAsync()
        {
            RequireInitialized();
            return sessions.Token();
        }

        public static Task<long> GetCoinBalanceAsync()
        {
            RequireInitialized();
            return Coins.Get();
        }

        /// <summary>Referral rewards waiting on the referral page: show it as a badge on your referral button.</summary>
        public static Task<int> GetReferralRewardCountAsync()
        {
            RequireInitialized();
            return Referrals.Collectable();
        }

        /// <summary>
        /// The player's install campaign, asked from this device. An install that came with no campaign
        /// (no campaign link, UTMs, store referrer or APK campaign) is pending for 24 hours after its first
        /// open; asking during that time matches it by this device's fingerprint (IP and User-Agent, plus
        /// the device model and OS version) to the campaign link click it most likely followed
        /// (<c>matchType</c> <c>probabilistic</c>). Ask after <see cref="StartAsync"/>; the answer is final
        /// once it is no longer pending.
        /// </summary>
        public static Task<Campaign> GetCampaignAsync()
        {
            RequireInitialized();
            return InstallCampaign.Get();
        }

        /// <summary>
        /// Baziness Pay: opens the checkout page of this package in the browser. Show your own "complete the
        /// purchase" dialog first: the player pays there, comes back and taps it, and you call
        /// <see cref="FindPaymentAsync"/>. No need to wait for the app to come back to the foreground.
        /// </summary>
        /// <param name="playerId">Your player id, the same one your server verifies the payment with.</param>
        public static async Task OpenCheckoutAsync(string sku, long playerId)
        {
            RequireInitialized();
            Application.OpenURL(await Pay.CheckoutUrl(sku, playerId));
        }

        /// <summary>
        /// Baziness Pay: the player's paid, unconsumed payment for this package, or null when not paid yet.
        /// Send its <c>Token</c> to your server, which verifies it, grants the package and consumes it.
        /// </summary>
        public static Task<BazinessPayment> FindPaymentAsync(string sku, long playerId)
        {
            RequireInitialized();
            return Pay.FindPayment(sku, playerId);
        }

        /// <summary>
        /// Open a Baziness page over the game with a fresh link code from your server. A page view that can
        /// (<see cref="IInstantPageView"/>, the built-in one) appears at once and loads the page when the code arrives.
        /// </summary>
        public static async Task OpenPage(BazinessPage page, Dictionary<string, string> query = null)
        {
            RequireInitialized();
            if (options.PageView.IsOpen || openPage.HasValue) return;
            var attempt = ++pageAttempt;
            openPage = page;
            openedAt = Time.realtimeSinceStartup;
            var instant = options.PageView as IInstantPageView;
            if (instant != null)
            {
                instant.ShowLoading(OnPageClosed);
                PageShown(page);
            }

            string url;
            try
            {
                url = await FreshPageUrl(page, query);
            }
            catch (Exception)
            {
                if (attempt == pageAttempt)
                {
                    if (instant != null) ClosePage();
                    else openPage = null;
                }
                throw;
            }
            // The player closed it (or another page opened) while the code was on its way.
            if (attempt != pageAttempt || openPage != page || (instant != null && !instant.IsOpen)) return;

            if (options.PageView is IRetryPageView retry) retry.FreshUrl = () => FreshPageUrl(page, query);
            options.PageView.Open(url, raw => _ = OnPageMessage(raw), OnPageClosed);
            if (instant == null) PageShown(page);
        }

        /// <summary>The page's address with a new link code from your server: a code works once.</summary>
        private static async Task<string> FreshPageUrl(BazinessPage page, Dictionary<string, string> query)
        {
            await sessions.Get();
            var linkCode = await options.Backend.LinkCode();

            var safeArea = Screen.safeArea;
            return PageUrl.Build(new PageUrlInput
            {
                PagesBase = pagesBase,
                Page = page,
                PackageName = options.PackageName,
                GameName = options.GameName,
                LinkCode = linkCode,
                SdkType = options.PageView.SdkType,
                BuildStore = options.Store == "CafeBazaar" || options.Store == "Myket" ? options.Store : null,
                Platform = Device.platform,
                AppVersion = Application.version,
                TopInset = PageUrl.InsetPercent(Screen.height - safeArea.yMax, Screen.height),
                BottomInset = PageUrl.InsetPercent(safeArea.yMin, Screen.height),
                Query = query
            });
        }

        private static void PageShown(BazinessPage page)
        {
            Analytics.Record("baziness:page:open", null, new Dictionary<string, object> { ["page"] = PageName(page) });
            PageOpened?.Invoke(page);
        }

        public static void ClosePage()
        {
            if (options?.PageView?.IsOpen == true) options.PageView.Close();
        }

        /// <summary>
        /// A deep link or launch URL (called for you on start and on <c>Application.deepLinkActivated</c>).
        /// A <c>linkCode</c> in it signs the player in as that Baziness person on the next session request.
        /// </summary>
        public static void HandleDeepLink(string url)
        {
            HandleDeepLink(url, true);
        }

        /// <summary>
        /// The raw store install referrer (Google Play Install Referrer API, Cafe Bazaar / Myket SDKs).
        /// Before the first session it goes to your server with the attribution; after it, straight to
        /// Baziness (accepted within 24 h of the first open).
        /// </summary>
        public static Task SetInstallReferrer(string referrer)
        {
            RequireInitialized();
            if (string.IsNullOrEmpty(referrer)) return Task.CompletedTask;
            var attribution = Attribution ?? new Attribution { landedAt = DateTime.UtcNow.ToString("o") };
            if (!string.IsNullOrEmpty(attribution.referrer)) return Task.CompletedTask;
            attribution.referrer = referrer;
            return RecordLateAttribution(attribution);
        }

        /// <summary>
        /// The install's campaign as your attribution SDK reports it (Metrix, Adjust, AppsFlyer, …), for
        /// installs the SDK could not read a campaign link for. First touch wins: ignored once the install
        /// has a campaign. Sent like <see cref="SetInstallReferrer"/>.
        /// </summary>
        public static Task SetCampaignAttribution(string utmSource, string utmMedium = null, string utmCampaign = null,
            string utmContent = null, string utmTerm = null)
        {
            RequireInitialized();
            if (string.IsNullOrEmpty(utmSource)) return Task.CompletedTask;
            var attribution = Attribution ?? new Attribution { landedAt = DateTime.UtcNow.ToString("o") };
            if (attribution.HasCampaign) return Task.CompletedTask;
            attribution.utmSource = utmSource;
            attribution.utmMedium = utmMedium;
            attribution.utmCampaign = utmCampaign;
            attribution.utmContent = utmContent;
            attribution.utmTerm = utmTerm;
            return RecordLateAttribution(attribution);
        }

        /// <summary>
        /// Pass every attribution SDK's answer here as it comes (Metrix, AppMetrica, Adjust, …), from its own
        /// callback, before or after <see cref="Initialize"/>, on any thread. Give what the tracker gave: UTMs,
        /// AppMetrica's deferred deep link parameters (they carry a Baziness link's <c>bz_lc</c> and
        /// <c>bz_click</c>), or its own field names (<c>source</c>, <c>campaign</c>, <c>adset</c>, <c>ad</c>).
        /// The install keeps its first campaign: a Baziness link, deep link or store referrer comes first,
        /// then the first tracker that answers; empty and organic answers are skipped. Sent with the first
        /// session, or straight to Baziness after it (accepted within 24 h of the first open).
        /// <code>
        /// AppMetrica.RequestDeferredDeeplinkParameters(p => BazinessSdk.ReportTrackerAttribution("appmetrica", p));
        /// </code>
        /// </summary>
        /// <param name="tracker">Which SDK answered, e.g. <c>metrix</c> or <c>appmetrica</c>.</param>
        public static void ReportTrackerAttribution(string tracker, IDictionary<string, string> values)
        {
            var answer = TrackerAttribution.From(values, DateTime.UtcNow);
            if (answer == null) return;
            lock (trackerLock) trackerAnswers.Add(new KeyValuePair<string, Attribution>(tracker ?? "", answer));
        }

        /// <summary>
        /// <see cref="ReportTrackerAttribution(string, IDictionary{string, string})"/> with the usual fields,
        /// e.g. Metrix's <c>acquisitionSource</c>, <c>acquisitionCampaign</c>, <c>acquisitionAdSet</c>,
        /// <c>acquisitionAd</c>.
        /// </summary>
        public static void ReportTrackerAttribution(string tracker, string source, string campaign = null,
            string adSet = null, string ad = null)
        {
            ReportTrackerAttribution(tracker, new Dictionary<string, string>
            {
                ["utm_source"] = source, ["utm_campaign"] = campaign, ["utm_content"] = adSet, ["utm_term"] = ad
            });
        }

        /// <summary>
        /// Tell Baziness the id an attribution tracker gave this device, so Baziness can read the install's
        /// campaign from that tracker's own records. Needed for trackers that never tell the app their
        /// attribution (AppMetrica: Google Ads installs, APK installs, links without a deep link). Call it
        /// whenever the tracker gives the id, before or after <see cref="Initialize"/>, on any thread; it is
        /// sent once per player (event <c>baziness:tracker:device</c>).
        /// <code>
        /// AppMetrica.RequestStartupParams((result, error) =>
        /// {
        ///     if (!string.IsNullOrEmpty(result?.DeviceIdHash)) BazinessSdk.ReportTrackerDevice("appmetrica", result.DeviceIdHash);
        /// }, new[] { StartupParamsKey.AppMetricaDeviceIDHash });
        /// </code>
        /// </summary>
        /// <param name="tracker">Which tracker the id belongs to, e.g. <c>appmetrica</c>.</param>
        /// <param name="deviceId">The tracker's own device id (AppMetrica device id), not an advertising id.</param>
        public static void ReportTrackerDevice(string tracker, string deviceId)
        {
            if (string.IsNullOrWhiteSpace(tracker) || string.IsNullOrWhiteSpace(deviceId)) return;
            lock (trackerLock) trackerDevices[tracker.Trim().ToLowerInvariant()] = deviceId.Trim();
        }

        // On the main thread (the runner). Waits for the session: the event must carry the player it is for,
        // and that player is what "sent once" is remembered against.
        private static void ApplyTrackerDevices()
        {
            var userId = sessions?.Current?.UserId ?? 0;
            if (userId <= 0) return;
            KeyValuePair<string, string>[] devices;
            lock (trackerLock)
            {
                if (trackerDevices.Count == 0) return;
                devices = new List<KeyValuePair<string, string>>(trackerDevices).ToArray();
                trackerDevices.Clear();
            }
            foreach (var pair in devices)
            {
                var sent = userId + ":" + pair.Value;
                if (PlayerPrefs.GetString(TrackerDeviceKey + pair.Key, "") == sent) continue;
                var recorded = Analytics.Record("baziness:tracker:device", null, new Dictionary<string, object>
                {
                    ["tracker"] = pair.Key, ["device_id"] = pair.Value
                });
                if (!recorded) continue;
                PlayerPrefs.SetString(TrackerDeviceKey + pair.Key, sent);
                PlayerPrefs.Save();
            }
        }

        // On the main thread (the runner), once initialized.
        internal static void ApplyTrackerAnswers()
        {
            if (!IsInitialized) return;
            ApplyTrackerDevices();
            KeyValuePair<string, Attribution>[] answers;
            lock (trackerLock)
            {
                if (trackerAnswers.Count == 0) return;
                answers = trackerAnswers.ToArray();
                trackerAnswers.Clear();
            }
            foreach (var pair in answers)
            {
                var answer = pair.Value;
                Analytics.Record("baziness:attribution:tracker", null, new Dictionary<string, object>
                {
                    ["tracker"] = pair.Key, ["source"] = answer.utmSource ?? "", ["campaign"] = answer.utmCampaign ?? ""
                });
                var attribution = Attribution ?? new Attribution { landedAt = answer.landedAt };
                if (attribution.HasCampaign) continue;
                attribution.utmSource = answer.utmSource;
                attribution.utmMedium = answer.utmMedium;
                attribution.utmCampaign = answer.utmCampaign;
                attribution.utmContent = answer.utmContent;
                attribution.utmTerm = answer.utmTerm;
                attribution.campaignCode = answer.campaignCode;
                attribution.clickId = answer.clickId;
                _ = RecordTrackerAttribution(attribution);
            }
        }

        private static async Task RecordTrackerAttribution(Attribution attribution)
        {
            try
            {
                await RecordLateAttribution(attribution);
            }
            catch (Exception error)
            {
                Debug.LogWarning("[baziness] attribution not recorded: " + error.Message);
            }
        }

        private static async Task RecordLateAttribution(Attribution attribution)
        {
            attribution.installer ??= Device.installer;
            SaveAttribution(attribution);
            // Not started: it goes with the first session request. Started: that request may already be on
            // its way without it, so wait for the session and send it after.
            if (sessions.Current == null && !started) return;
            await sessions.Get();
            // With no campaign in it, Baziness can still match the install by this device's fingerprint.
            var body = attribution.ToDictionary();
            // The platform calls the campaign link code linkCode; campaignCode is the server SDKs' name.
            body.Remove("campaignCode");
            if (!string.IsNullOrEmpty(attribution.campaignCode)) body["linkCode"] = attribution.campaignCode;
            if (!string.IsNullOrEmpty(Device.model)) body["deviceModel"] = Device.model;
            if (!string.IsNullOrEmpty(Device.osVersion)) body["osVersion"] = Device.osVersion;
            var result = await http.Send("POST", apiBase + "/analytics/attribution", MiniJson.Serialize(body),
                new Dictionary<string, string>
                {
                    ["Content-Type"] = "application/json", ["Authorization"] = "Bearer " + await sessions.Token()
                });
            if (!result.Ok) Debug.LogWarning("[baziness] attribution not recorded: HTTP " + result.Status);
        }

        private static void OnDeepLink(string url)
        {
            HandleDeepLink(url, true);
        }

        private static void HandleDeepLink(string url, bool refresh)
        {
            if (string.IsNullOrEmpty(url) || sessions == null) return;
            var launch = LaunchParams.Parse(url, DateTime.UtcNow);
            if (Attribution == null && launch.Attribution != null)
            {
                launch.Attribution.installer = Device.installer;
                SaveAttribution(launch.Attribution);
            }
            sessions.UseLaunch(launch, Attribution);
            // Arriving from another game while running: switch to that person now.
            if (refresh && started && !string.IsNullOrEmpty(launch.LinkCode)) _ = sessions.Get(true);
        }

        private static async Task OnPageMessage(string raw)
        {
            var message = PageMessage.Parse(raw);
            if (message == null) return;
            var page = openPage.HasValue ? PageName(openPage.Value) : "page";
            try
            {
                switch (message.Type)
                {
                    case PageMessageType.Close:
                        ClosePage();
                        break;
                    case PageMessageType.Token:
                        break; // a handshake when a page loads, never a sign-in
                    case PageMessageType.Login:
                        var answer = message.Data != null ? await options.Backend.Login(message.Data) : null;
                        await sessions.Get(true);
                        Analytics.Record("baziness:page:login", null, new Dictionary<string, object> { ["page"] = page });
                        LoggedIn?.Invoke(answer);
                        if (message.Data != null) ClosePage();
                        break;
                    case PageMessageType.Logout:
                        await options.Backend.Logout();
                        Analytics.Record("baziness:page:logout", null, new Dictionary<string, object> { ["page"] = page });
                        sessions.Clear();
                        ClosePage();
                        LoggedOut?.Invoke();
                        break;
                    case PageMessageType.OpenUrl:
                        // Opening another game from a page: its URL already carries a link code (SSO).
                        Application.OpenURL(message.Data);
                        break;
                    case PageMessageType.ShareText:
                        if (ShareRequested != null) ShareRequested(message.Data);
                        else GUIUtility.systemCopyBuffer = message.Data;
                        break;
                }
            }
            catch (Exception error)
            {
                Debug.LogWarning("[baziness] page message " + message.Type + " failed: " + error.Message);
            }
        }

        private static void OnPageClosed()
        {
            if (!openPage.HasValue) return;
            var page = openPage.Value;
            openPage = null;
            Analytics.Record("baziness:page:close", Math.Round(Time.realtimeSinceStartup - openedAt),
                new Dictionary<string, object> { ["page"] = PageName(page) });
            PageClosed?.Invoke(page);
        }

        private static string PageName(BazinessPage page)
        {
            return page == BazinessPage.GameOffer ? "game-offer" : page.ToString().ToLowerInvariant();
        }

        private static Attribution LoadAttribution()
        {
            var json = PlayerPrefs.GetString(AttributionKey, "");
            if (string.IsNullOrEmpty(json)) return null;
            try
            {
                return Attribution.FromDictionary(MiniJson.Object(MiniJson.Deserialize(json)));
            }
            catch (FormatException)
            {
                return null;
            }
        }

        private static void SaveAttribution(Attribution attribution)
        {
            Attribution = attribution;
            PlayerPrefs.SetString(AttributionKey, MiniJson.Serialize(attribution.ToDictionary()));
            PlayerPrefs.Save();
            sessions?.UseLaunch(null, attribution);
        }

        private static void RequireInitialized()
        {
            if (!IsInitialized) throw new InvalidOperationException("BazinessSdk.Initialize must be called first");
        }
    }
}
