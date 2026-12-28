/**
 * A Baziness call that failed for good (after retries). `status` is the HTTP status when the platform
 * answered, `code` the platform's error code (`invalid_link_code`, `account_suspended`, …) when it
 * sent one. Network failures and timeouts have no status.
 */
export class BazinessError extends Error {
  readonly operation: string;
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(message: string, operation: string, status?: number, code?: string) {
    super(message);
    this.name = 'BazinessError';
    this.operation = operation;
    this.status = status;
    this.code = code;
  }

  /** True when the platform could not be reached or answered 5xx: the game should carry on without it. */
  get isUnavailable(): boolean {
    return this.status === undefined || this.status >= 500;
  }
}

/** Platform error codes the SDK reacts to. */
export const ErrorCodes = Object.freeze({
  invalidLinkCode: 'invalid_link_code',
  accountSuspended: 'account_suspended',
  /** Coins: your game's own coin wallet does not hold enough. Nothing was paid; the same call works once it is topped up. */
  insufficientGameBalance: 'insufficient_game_balance',
  /** Coins: the transaction id belongs to another payout (another player or amount). Only with ids of your own. */
  transactionIdUsed: 'transaction_id_used',
  /** Coins: the user id is not one of your game's players. */
  unknownPlayer: 'unknown_player',
  /** `coins.add`: the platform refused the payout without saying why. Nothing was paid by this call. */
  addCoinRefused: 'add_coin_refused',
});
