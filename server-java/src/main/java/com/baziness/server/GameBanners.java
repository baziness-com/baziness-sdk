package com.baziness.server;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class GameBanners {
    public static final String GAME_OFFER = "game_offer";
    public static final String CAMPAIGN = "campaign";

    private final Transport transport;

    GameBanners(Transport transport) {
        this.transport = transport;
    }

    public GameBanner get(long userId) {
        return get(userId, null);
    }

    public GameBanner get(long userId, Map<String, ?> context) {
        if (userId <= 0) throw new IllegalArgumentException("Baziness userId must be positive");
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("userId", userId);
        if (context != null) body.put("context", new LinkedHashMap<String, Object>(context));
        Object answer = transport.request(new Transport.Call("getGameBanner", "POST", "/content/get-game-banner", body, true, true));
        if (answer == null) return null;
        GameBanner banner = GameBanner.from(Json.object(answer));
        if (banner == null) {
            throw new BazinessException("getGameBanner: the platform sent an invalid game banner", "getGameBanner", 200, null);
        }
        return banner;
    }

    public void seen(long gameBannerId, long userId) {
        track(gameBannerId, userId, "seen");
    }

    public void click(long gameBannerId, long userId) {
        track(gameBannerId, userId, "click");
    }

    private void track(long gameBannerId, long userId, String eventType) {
        if (gameBannerId <= 0 || userId <= 0) {
            throw new IllegalArgumentException("gameBannerId and Baziness userId must be positive");
        }
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("gameBannerId", gameBannerId);
        body.put("userId", userId);
        body.put("eventType", eventType);
        transport.request(new Transport.Call("trackGameBannerEvent", "POST", "/content/game-banner-event", body, true, false).noJson());
    }

    private static String text(Map<String, Object> object, String key) {
        Object value = object.get(key);
        return value instanceof String ? (String) value : null;
    }

    public static final class GameBanner {
        public final long id;
        public final String kind;
        public final String imageUrl;
        public final String title;
        public final String buttonText;
        public final String campaignUrl;
        public final Target target;

        private GameBanner(long id, String kind, String imageUrl, String title, String buttonText, String campaignUrl, Target target) {
            this.id = id;
            this.kind = kind;
            this.imageUrl = imageUrl;
            this.title = title;
            this.buttonText = buttonText;
            this.campaignUrl = campaignUrl;
            this.target = target;
        }

        static GameBanner from(Map<String, Object> value) {
            long id = Json.number(value, "id");
            String kind = text(value, "kind");
            String imageUrl = text(value, "imageUrl");
            String title = text(value, "title");
            String buttonText = text(value, "buttonText");
            String campaignUrl = text(value, "campaignUrl");
            Target target = value.get("target") instanceof Map ? Target.from(Json.object(value.get("target"))) : null;
            if (id <= 0 || imageUrl == null || title == null || buttonText == null) return null;
            if (CAMPAIGN.equals(kind) && (campaignUrl == null || campaignUrl.trim().isEmpty())) return null;
            if (GAME_OFFER.equals(kind) && target == null) return null;
            if (!CAMPAIGN.equals(kind) && !GAME_OFFER.equals(kind)) return null;
            return new GameBanner(id, kind, imageUrl, title, buttonText, campaignUrl, target);
        }
    }

    public static final class Target {
        public final long clientId;
        public final String slug;
        public final String webUrl;
        public final List<Link> links;

        private Target(long clientId, String slug, String webUrl, List<Link> links) {
            this.clientId = clientId;
            this.slug = slug;
            this.webUrl = webUrl;
            this.links = links;
        }

        static Target from(Map<String, Object> value) {
            long clientId = Json.number(value, "clientId");
            if (clientId <= 0) return null;
            List<Link> links = new ArrayList<Link>();
            Object raw = value.get("links");
            if (raw instanceof List) {
                for (Object item : (List<?>) raw) {
                    Link link = item instanceof Map ? Link.from(Json.object(item)) : null;
                    if (link != null) links.add(link);
                }
            }
            return new Target(clientId, text(value, "slug"), text(value, "webUrl"), Collections.unmodifiableList(links));
        }
    }

    public static final class Link {
        public final long id;
        public final String type;
        public final String url;
        public final String trackerUrl;
        public final Object sourceBasedUrls;
        public final Integer coinReward;

        private Link(long id, String type, String url, String trackerUrl, Object sourceBasedUrls, Integer coinReward) {
            this.id = id;
            this.type = type;
            this.url = url;
            this.trackerUrl = trackerUrl;
            this.sourceBasedUrls = sourceBasedUrls;
            this.coinReward = coinReward;
        }

        static Link from(Map<String, Object> value) {
            String type = text(value, "type");
            String url = text(value, "url");
            if (!(value.get("id") instanceof Number) || type == null || url == null) return null;
            Object coinReward = value.get("coinReward");
            return new Link(Json.number(value, "id"), type, url, text(value, "trackerUrl"), value.get("sourceBasedUrls"),
                    coinReward instanceof Number ? Integer.valueOf(((Number) coinReward).intValue()) : null);
        }
    }
}
