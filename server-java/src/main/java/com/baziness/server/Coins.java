package com.baziness.server;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** BaziCoins (step 4): give coins to your players and read their balance. BaziCoin was formerly called Gita coin / GitaCoin: the same currency. */
public final class Coins {
    /** The outcome of {@link #add}. */
    public static final class AddResult {
        /** Coins credited by this call (the platform answers with the amount, not the balance); null when already credited. */
        public final Long credited;
        /** This very payout was paid before, by an earlier call or an attempt of this one: the player has the coins. */
        public final boolean alreadyCredited;
        public final String transactionId;

        AddResult(Long credited, boolean alreadyCredited, String transactionId) {
            this.credited = credited;
            this.alreadyCredited = alreadyCredited;
            this.transactionId = transactionId;
        }
    }

    /** One payout of {@link #addMany}: like an {@link #add}, with its own grant key. */
    public static final class Payout {
        final long userId;
        final long amount;
        final String transactionId;
        final Map<String, ?> metadata;

        private Payout(long userId, long amount, String transactionId, Map<String, ?> metadata) {
            if (amount <= 0) {
                throw new IllegalArgumentException("coins.addMany: amount must be positive");
            }
            if (transactionId == null || transactionId.isEmpty()) {
                throw new IllegalArgumentException("coins.addMany: transactionId is required so the payout cannot be paid twice");
            }
            this.userId = userId;
            this.amount = amount;
            this.transactionId = transactionId;
            this.metadata = metadata;
        }

        public Payout(long userId, long amount, String grantKey) {
            this(userId, amount, idFor("coins.addMany", userId, amount, grantKey), null);
        }

        /** With your own unique transaction id instead of a grant key. */
        public static Payout withTransactionId(long userId, long amount, String transactionId) {
            return new Payout(userId, amount, transactionId, null);
        }

        /** The same payout with this stored on its transaction, for reports. */
        public Payout metadata(Map<String, ?> metadata) {
            return new Payout(userId, amount, transactionId, metadata);
        }
    }

    public enum PayoutStatus {
        /** Paid by this call. */
        PAID,
        /** Paid by an earlier call: the player has the coins. */
        ALREADY_PAID,
        /** Not paid, see {@link PayoutResult#reason}. */
        REFUSED
    }

    /** What became of one payout of {@link #addMany}. */
    public static final class PayoutResult {
        public final long userId;
        public final long amount;
        public final String transactionId;
        public final PayoutStatus status;
        /**
         * Why it was refused: {@link BazinessException#UNKNOWN_PLAYER} or
         * {@link BazinessException#TRANSACTION_ID_USED}; null otherwise.
         */
        public final String reason;

        PayoutResult(Map<String, Object> wire) {
            String wireStatus = Json.string(wire, "status");
            this.userId = Json.number(wire, "userId");
            this.amount = Json.number(wire, "amount");
            this.transactionId = Json.string(wire, "transactionId");
            this.status = "paid".equals(wireStatus) ? PayoutStatus.PAID
                    : "already_paid".equals(wireStatus) ? PayoutStatus.ALREADY_PAID : PayoutStatus.REFUSED;
            this.reason = Json.string(wire, "reason");
        }
    }

    /** The outcome of {@link #addMany}. */
    public static final class AddManyResult {
        /** How many payouts this call paid. */
        public final int paidCount;
        /** How many coins this call paid. */
        public final long paidAmount;
        /** One result per payout, in your order. */
        public final List<PayoutResult> results;

        AddManyResult(int paidCount, long paidAmount, List<PayoutResult> results) {
            this.paidCount = paidCount;
            this.paidAmount = paidAmount;
            this.results = Collections.unmodifiableList(results);
        }
    }

    public enum Direction {
        /** Coins the player got. */
        EARNED,
        /** Coins the player spent. */
        SPENT
    }

    /** One entry of {@link #history}. */
    public static final class Transaction {
        public final long id;
        /** Positive for coins the player got, negative for coins they spent. */
        public final long change;
        /** When it happened, as ISO 8601 in UTC, e.g. {@code 2026-12-29T10:15:30Z}. */
        public final String date;
        /**
         * What it was for: {@code ClientAddResource} (paid by your game), {@code UserPurchaseItem},
         * {@code DailyReward}, … New values may appear.
         */
        public final String purpose;
        /** More about it when there is something to show, e.g. the name of what was bought; else null. */
        public final String label;
        /** {@code success}, {@code pending}, {@code failed}, {@code expired} or {@code reversed}. */
        public final String status;
        /** Your transaction id, for coins your game paid; else null. */
        public final String transactionId;

        Transaction(Map<String, Object> wire) {
            this.id = Json.number(wire, "id");
            this.change = Json.number(wire, "change");
            this.date = utc(Json.string(wire, "date"));
            this.purpose = Json.string(wire, "purpose");
            this.label = Json.string(wire, "label");
            this.status = Json.string(wire, "status");
            this.transactionId = Json.string(wire, "transactionId");
        }

        private static String utc(String date) {
            try {
                return date == null ? null : OffsetDateTime.parse(date).toInstant().toString();
            } catch (DateTimeParseException e) {
                return date;
            }
        }
    }

    /** One page of a player's coin history. */
    public static final class History {
        public final List<Transaction> items;
        public final int page;
        public final int pageSize;
        public final int totalCount;
        public final int totalPages;

        History(Map<String, Object> wire) {
            List<Transaction> read = new ArrayList<Transaction>();
            for (Object item : list(wire, "items")) {
                read.add(new Transaction(Json.object(item)));
            }
            this.items = Collections.unmodifiableList(read);
            this.page = (int) Json.number(wire, "page");
            this.pageSize = (int) Json.number(wire, "pageSize");
            this.totalCount = (int) Json.number(wire, "totalCount");
            this.totalPages = (int) Json.number(wire, "totalPages");
        }
    }

    private static final int MAX_PAYOUTS = 500;
    /** Hundreds of payouts take the platform longer than one does. */
    private static final int ADD_MANY_TIMEOUT_MS = 30000;

    private final Transport transport;

    Coins(Transport transport) {
        this.transport = transport;
    }

    /**
     * Credit coins. {@code grantKey} says what this payout <b>is</b> ({@code match:17},
     * {@code reward_claim:42}, …): the same payout always gives the same transaction id, so a retry,
     * a double tap or a crash never pays twice. {@code metadata} (any map) is stored with it.
     * <p>
     * The same payout sent again answers {@code alreadyCredited}. A refused one throws with the reason as
     * {@link BazinessException#code()}, and nothing was paid by this call — do not show the coins:
     * {@link BazinessException#INSUFFICIENT_GAME_BALANCE} (your game's coin wallet is short),
     * {@link BazinessException#UNKNOWN_PLAYER}, {@link BazinessException#TRANSACTION_ID_USED}, or
     * {@link BazinessException#ADD_COIN_REFUSED} when the platform does not say why.
     */
    public AddResult add(long userId, long amount, String grantKey, Map<String, ?> metadata) {
        return addWithTransactionId(userId, amount, idFor("coins.add", userId, amount, grantKey), metadata);
    }

    /** Like {@link #add} with your own unique transaction id. */
    public AddResult addWithTransactionId(long userId, long amount, String transactionId, Map<String, ?> metadata) {
        if (amount <= 0) {
            throw new IllegalArgumentException("coins.add: amount must be positive");
        }
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("userId", userId);
        body.put("amount", amount);
        body.put("transactionId", transactionId);
        body.put("metaData", metadata);
        Transport.Call call = new Transport.Call("addCoin", "POST", "/client/add-coin", body, true, true);
        try {
            Map<String, Object> answer = Json.object(transport.request(call));
            return new AddResult(Json.number(answer, "amount"), false, transactionId);
        } catch (BazinessException e) {
            if (e.status() != 400) {
                throw e;
            }
            if (e.hasCode("already_paid")) {
                return new AddResult(null, true, transactionId);
            }
            if (e.code() != null && e.code().toLowerCase().contains("add resource failed")) {
                // No reason given. After an attempt without an answer, a refusal means that attempt was applied.
                if (call.resentAfterUnknownOutcome) {
                    return new AddResult(null, true, transactionId);
                }
                throw new BazinessException("coins.add: the platform refused transaction " + transactionId
                        + " without saying why", "addCoin", 400, BazinessException.ADD_COIN_REFUSED);
            }
            throw refusal("coins.add", e, "transaction " + transactionId + ", user " + userId);
        }
    }

    /**
     * Credit up to 500 payouts in one call, e.g. the winners of a tournament. Each one is like an
     * {@link #add} with its own grant key, so it is safe to call again with the same payouts: those paid
     * before answer {@link PayoutStatus#ALREADY_PAID}.
     * <p>
     * When your game's coin wallet cannot cover all of them, none is paid and it throws
     * {@link BazinessException#INSUFFICIENT_GAME_BALANCE}. A payout that can never be paid (an unknown player,
     * a transaction id used for another payout) is {@link PayoutStatus#REFUSED} in the results while the
     * others are paid.
     */
    public AddManyResult addMany(Collection<Payout> payouts) {
        if (payouts.isEmpty()) {
            return new AddManyResult(0, 0, new ArrayList<PayoutResult>());
        }
        if (payouts.size() > MAX_PAYOUTS) {
            throw new IllegalArgumentException("coins.addMany: at most " + MAX_PAYOUTS + " payouts in one call, got " + payouts.size());
        }
        Set<String> seen = new HashSet<String>();
        List<Object> items = new ArrayList<Object>();
        for (Payout payout : payouts) {
            if (!seen.add(payout.transactionId)) {
                throw new IllegalArgumentException("coins.addMany: transaction " + payout.transactionId
                        + " appears twice; give every payout its own grantKey");
            }
            Map<String, Object> item = new LinkedHashMap<String, Object>();
            item.put("userId", payout.userId);
            item.put("amount", payout.amount);
            item.put("transactionId", payout.transactionId);
            item.put("metaData", payout.metadata);
            items.add(item);
        }
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("payouts", items);
        try {
            Map<String, Object> answer = Json.object(transport.request(
                    new Transport.Call("addCoins", "POST", "/client/add-coins", body, true, true).atLeast(ADD_MANY_TIMEOUT_MS)));
            List<PayoutResult> results = new ArrayList<PayoutResult>();
            for (Object result : list(answer, "results")) {
                results.add(new PayoutResult(Json.object(result)));
            }
            return new AddManyResult((int) Json.number(answer, "paidCount"), Json.number(answer, "paidAmount"), results);
        } catch (BazinessException e) {
            throw e.status() == 400 ? refusal("coins.addMany", e, payouts.size() + " payouts") : e;
        }
    }

    /** The newest 20 entries of {@link #history(long, int, int, Direction)}. */
    public History history(long userId) {
        return history(userId, 1, 20, null);
    }

    /**
     * Where a player's coins came from and what they were spent on, newest first. It shows what happened in
     * your game only, so it does not add up to {@link #balance}, which counts the player's other games too.
     *
     * @param page      from 1
     * @param pageSize  1 to 100
     * @param direction only the coins the player got or spent; null for both
     */
    public History history(long userId, int page, int pageSize, Direction direction) {
        String path = "/client/coin-history/" + userId + "?page=" + page + "&pageSize=" + pageSize
                + (direction == null ? "" : "&credit=" + (direction == Direction.EARNED));
        return new History(Json.object(transport.request(new Transport.Call("getCoinHistory", "GET", path, null, true, true))));
    }

    /** A player's BaziCoin balance. */
    public long balance(long userId) {
        Map<String, Object> answer = Json.object(transport.request(
                new Transport.Call("getCoin", "GET", "/client/get-coin/" + userId, null, true, true)));
        return Json.number(answer, "amount");
    }

    private static String idFor(String method, long userId, long amount, String grantKey) {
        if (grantKey == null || grantKey.isEmpty()) {
            throw new IllegalArgumentException(method + ": grantKey is required so the payout cannot be paid twice");
        }
        return transactionIdFor(userId, amount, grantKey);
    }

    /** The platform's refusal in words; an error that is not one passes unchanged. */
    private static BazinessException refusal(String method, BazinessException error, String subject) {
        String reason = error.hasCode(BazinessException.INSUFFICIENT_GAME_BALANCE)
                ? "your game's coin wallet does not hold enough coins, nothing was paid"
                : error.hasCode(BazinessException.TRANSACTION_ID_USED) ? "the transaction id belongs to another payout"
                : error.hasCode(BazinessException.UNKNOWN_PLAYER) ? "the user is not one of your game's players" : null;
        return reason == null ? error
                : new BazinessException(method + ": " + reason + " (" + subject + ")", error.operation(), 400, error.code());
    }

    private static List<?> list(Map<String, Object> object, String key) {
        Object value = object.get(key);
        return value instanceof List ? (List<?>) value : Collections.emptyList();
    }

    /** {@code <userId>_<amount>_<first 24 hex chars of sha1(grantKey)>}, the platform's convention. */
    public static String transactionIdFor(long userId, long amount, String grantKey) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(grantKey.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int i = 0; i < 12; i++) {
                hex.append(String.format("%02x", digest[i] & 0xff));
            }
            return userId + "_" + amount + "_" + hex;
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
