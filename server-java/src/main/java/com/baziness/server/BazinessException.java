package com.baziness.server;

/**
 * A Baziness call that failed for good (after retries). {@link #status()} is the HTTP status when the
 * platform answered (0 for network failures and timeouts), {@link #code()} the platform's error code
 * ({@code invalid_link_code}, {@code account_suspended}, …) when it sent one.
 */
public class BazinessException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    public static final String INVALID_LINK_CODE = "invalid_link_code";
    public static final String ACCOUNT_SUSPENDED = "account_suspended";
    /** Coins: your game's own coin wallet does not hold enough. Nothing was paid; the same call works once it is topped up. */
    public static final String INSUFFICIENT_GAME_BALANCE = "insufficient_game_balance";
    /** Coins: the transaction id belongs to another payout (another player or amount). Only with ids of your own. */
    public static final String TRANSACTION_ID_USED = "transaction_id_used";
    /** Coins: the user id is not one of your game's players. */
    public static final String UNKNOWN_PLAYER = "unknown_player";
    /** {@code coins.add}: the platform refused the payout without saying why. Nothing was paid by this call. */
    public static final String ADD_COIN_REFUSED = "add_coin_refused";

    private final String operation;
    private final int status;
    private final String code;

    public BazinessException(String message, String operation, int status, String code) {
        super(message);
        this.operation = operation;
        this.status = status;
        this.code = code;
    }

    public String operation() {
        return operation;
    }

    public int status() {
        return status;
    }

    public String code() {
        return code;
    }

    /** The platform could not be reached or answered 5xx: carry on without it. */
    public boolean isUnavailable() {
        return status == 0 || status >= 500;
    }

    /** True when the platform answered with this error code. */
    public boolean hasCode(String expected) {
        return expected.equals(code);
    }
}
