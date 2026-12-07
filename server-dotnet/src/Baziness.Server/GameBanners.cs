using System.Text.Json;

namespace Baziness.Server;

public static class GameBannerKinds
{
    public const string GameOffer = "game_offer";
    public const string Campaign = "campaign";
}

public sealed record GameBannerLink(long Id, string Type, string Url, string? TrackerUrl, JsonElement? SourceBasedUrls, int? CoinReward);

public sealed record GameBannerTarget(long ClientId, string? Slug, string? WebUrl, IReadOnlyList<GameBannerLink> Links);

public sealed record GameBanner(
    long Id,
    string Kind,
    string ImageUrl,
    string Title,
    string ButtonText,
    string? CampaignUrl,
    GameBannerTarget? Target);

public sealed class GameBanners
{
    private readonly Transport _transport;

    internal GameBanners(Transport transport) => _transport = transport;

    public async Task<GameBanner?> GetAsync(
        long userId,
        IReadOnlyDictionary<string, object?>? context = null,
        CancellationToken cancellationToken = default)
    {
        if (userId <= 0) throw new ArgumentOutOfRangeException(nameof(userId));

        var banner = await _transport.RequestAsync<GameBanner>(new RequestSpec("getGameBanner", HttpMethod.Post, "/content/get-game-banner")
        {
            Body = new { userId, context },
            Idempotent = true
        }, cancellationToken: cancellationToken).ConfigureAwait(false);

        if (banner == null)
            return null;
        if (!IsValid(banner))
            throw new BazinessException("getGameBanner: the platform sent an invalid game banner", "getGameBanner", 200);

        return banner.Target is { Links: null }
            ? banner with { Target = banner.Target with { Links = [] } }
            : banner;
    }

    public Task SeenAsync(long gameBannerId, long userId, CancellationToken cancellationToken = default) =>
        TrackAsync(gameBannerId, userId, "seen", cancellationToken);

    public Task ClickAsync(long gameBannerId, long userId, CancellationToken cancellationToken = default) =>
        TrackAsync(gameBannerId, userId, "click", cancellationToken);

    private async Task TrackAsync(long gameBannerId, long userId, string eventType, CancellationToken cancellationToken)
    {
        if (gameBannerId <= 0) throw new ArgumentOutOfRangeException(nameof(gameBannerId));
        if (userId <= 0) throw new ArgumentOutOfRangeException(nameof(userId));

        await _transport.SendAsync(new RequestSpec("trackGameBannerEvent", HttpMethod.Post, "/content/game-banner-event")
        {
            Body = new { gameBannerId, userId, eventType },
            Idempotent = false
        }, cancellationToken: cancellationToken).ConfigureAwait(false);
    }

    private static bool IsValid(GameBanner banner) =>
        banner.Id > 0 && banner.ImageUrl != null && banner.Title != null && banner.ButtonText != null &&
        banner.Kind switch
        {
            GameBannerKinds.Campaign => !string.IsNullOrWhiteSpace(banner.CampaignUrl),
            GameBannerKinds.GameOffer => banner.Target is { ClientId: > 0 },
            _ => false
        };
}
