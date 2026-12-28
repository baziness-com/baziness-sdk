import { createHash } from 'node:crypto';
import { BazinessError, ErrorCodes } from './errors.js';
import type { Transport } from './http.js';
import type { WireCoinHistory, WireResource } from './wire.js';

export interface AddCoinsInput {
  userId: number;
  /** Positive number of BaziCoins. */
  amount: number;
  /**
   * What this payout **is**, e.g. `match:17`, `reward_claim:42`, `tutorial_gift`. The same payout
   * always gives the same transaction id, so a retry, a double tap or a crash never pays twice.
   * Pass either this or `transactionId`.
   */
  grantKey?: string;
  /** Your own unique id for this payout, when you already have one. */
  transactionId?: string;
  /** Any JSON stored with the transaction (source, match id, …), for reports. */
  metadata?: unknown;
}

export interface AddCoinsResult {
  /** Coins credited by this call (the platform answers with the amount, not the balance); null when already credited. */
  credited: number | null;
  /** This very payout was paid before, by an earlier call or an attempt of this one: the player has the coins. */
  alreadyCredited: boolean;
  transactionId: string;
}

/** What became of one payout of {@link Coins.addMany}. */
export interface CoinPayoutResult {
  userId: number;
  amount: number;
  transactionId: string;
  /** `paid` by this call, `already_paid` by an earlier one (the player has the coins), or `refused`. */
  status: 'paid' | 'already_paid' | 'refused';
  /** Why it was refused: `ErrorCodes.unknownPlayer` or `ErrorCodes.transactionIdUsed`; null otherwise. */
  reason: string | null;
}

export interface AddManyCoinsResult {
  /** How many payouts this call paid. */
  paidCount: number;
  /** How many coins this call paid. */
  paidAmount: number;
  /** One result per payout, in your order. */
  results: CoinPayoutResult[];
}

export interface CoinHistoryOptions {
  /** From 1. Default 1. */
  page?: number;
  /** 1 to 100. Default 20. */
  pageSize?: number;
  /** Only the coins the player got (`earned`) or spent (`spent`). Default both. */
  direction?: 'earned' | 'spent';
}

export interface CoinTransaction {
  id: number;
  /** Positive for coins the player got, negative for coins they spent. */
  change: number;
  date: Date;
  /** What it was for: `ClientAddResource` (paid by your game), `UserPurchaseItem`, `DailyReward`, … New values may appear. */
  purpose: string;
  /** More about it when there is something to show, e.g. the name of what was bought. */
  label: string | null;
  /** `success`, `pending`, `failed`, `expired` or `reversed`. */
  status: string;
  /** Your transaction id, for coins your game paid. */
  transactionId: string | null;
}

export interface CoinHistory {
  items: CoinTransaction[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

const MAX_PAYOUTS = 500;
// Hundreds of payouts take the platform longer than one does.
const ADD_MANY_TIMEOUT_MS = 30_000;

/** BaziCoins (step 4): give coins to your players and read their balance. BaziCoin was formerly called Gita coin / GitaCoin: the same currency. */
export class Coins {
  constructor(private readonly transport: Transport) {}

  /**
   * Credit coins. The transaction id is derived from `grantKey`, so the same payout never pays twice:
   * sent again, it answers `alreadyCredited`.
   *
   * A refused payout throws with the reason as `code`, and nothing was paid by this call — do not show
   * the coins: `ErrorCodes.insufficientGameBalance` (your game's coin wallet is short),
   * `ErrorCodes.unknownPlayer`, `ErrorCodes.transactionIdUsed`, or `ErrorCodes.addCoinRefused` when the
   * platform does not say why.
   */
  async add(input: AddCoinsInput): Promise<AddCoinsResult> {
    const { userId, amount, metadata } = input;
    const transactionId = payoutId('coins.add', input);
    const outcome = { resentAfterUnknownOutcome: false };
    try {
      const answer = await this.transport.request<WireResource>({
        operation: 'addCoin',
        method: 'POST',
        path: '/client/add-coin',
        // No metaData field at all when there is none: older hubs answer 500 to `"metaData": null`.
        body: { userId, amount, transactionId, metaData: metadata ?? undefined },
        auth: 'client',
        idempotent: true,
        outcome,
      });
      return { credited: answer.amount, alreadyCredited: false, transactionId };
    } catch (error) {
      if (!(error instanceof BazinessError && error.status === 400)) throw error;
      if (error.code === 'already_paid') return { credited: null, alreadyCredited: true, transactionId };
      if (/add resource failed/i.test(error.code ?? '')) {
        // No reason given. After an attempt without an answer, a refusal means that attempt was applied.
        if (outcome.resentAfterUnknownOutcome) return { credited: null, alreadyCredited: true, transactionId };
        throw new BazinessError(
          `coins.add: the platform refused transaction ${transactionId} without saying why`,
          'addCoin',
          400,
          ErrorCodes.addCoinRefused,
        );
      }
      throw refusal('coins.add', 'addCoin', error, `transaction ${transactionId}, user ${userId}`);
    }
  }

  /**
   * Credit up to 500 payouts in one call, e.g. the winners of a tournament. Each one is like an `add` with
   * its own `grantKey`, so it is safe to call again with the same payouts: those paid before answer
   * `already_paid`.
   *
   * When your game's coin wallet cannot cover all of them, none is paid and it throws
   * `ErrorCodes.insufficientGameBalance`. A payout that can never be paid (an unknown player, a transaction
   * id used for another payout) is `refused` in the results while the others are paid.
   */
  async addMany(payouts: AddCoinsInput[]): Promise<AddManyCoinsResult> {
    if (payouts.length === 0) return { paidCount: 0, paidAmount: 0, results: [] };
    if (payouts.length > MAX_PAYOUTS) {
      throw new RangeError(`coins.addMany: at most ${MAX_PAYOUTS} payouts in one call, got ${payouts.length}`);
    }
    const seen = new Set<string>();
    const body = payouts.map((payout) => {
      const transactionId = payoutId('coins.addMany', payout);
      if (seen.has(transactionId)) {
        throw new TypeError(`coins.addMany: transaction ${transactionId} appears twice; give every payout its own grantKey`);
      }
      seen.add(transactionId);
      return { userId: payout.userId, amount: payout.amount, transactionId, metaData: payout.metadata ?? undefined };
    });
    try {
      return await this.transport.request<AddManyCoinsResult>({
        operation: 'addCoins',
        method: 'POST',
        path: '/client/add-coins',
        body: { payouts: body },
        auth: 'client',
        idempotent: true,
        minTimeoutMs: ADD_MANY_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof BazinessError && error.status === 400)) throw error;
      throw refusal('coins.addMany', 'addCoins', error, `${payouts.length} payouts`);
    }
  }

  /**
   * Where a player's coins came from and what they were spent on, newest first. It shows what happened in
   * your game only, so it does not add up to `balance`, which counts the player's other games too.
   */
  async history(userId: number, options: CoinHistoryOptions = {}): Promise<CoinHistory> {
    const query = new URLSearchParams({ page: String(options.page ?? 1), pageSize: String(options.pageSize ?? 20) });
    if (options.direction) query.set('credit', String(options.direction === 'earned'));
    const answer = await this.transport.request<WireCoinHistory>({
      operation: 'getCoinHistory',
      method: 'GET',
      path: `/client/coin-history/${userId}?${query}`,
      auth: 'client',
      idempotent: true,
    });
    const { page, pageSize, totalCount, totalPages } = answer;
    return { items: answer.items.map((item) => ({ ...item, date: new Date(item.date) })), page, pageSize, totalCount, totalPages };
  }

  /** A player's BaziCoin balance. */
  async balance(userId: number): Promise<number> {
    const answer = await this.transport.request<WireResource>({
      operation: 'getCoin',
      method: 'GET',
      path: `/client/get-coin/${userId}`,
      auth: 'client',
      idempotent: true,
    });
    return answer.amount;
  }
}

/** `<userId>_<amount>_<first 24 hex chars of sha1(grantKey)>`, the platform's convention. */
export function transactionIdFor(userId: number, amount: number, grantKey: string): string {
  const digest = createHash('sha1').update(grantKey).digest('hex').slice(0, 24);
  return `${userId}_${amount}_${digest}`;
}

/** Checks a payout and gives its transaction id. */
function payoutId(method: string, { userId, amount, grantKey, transactionId }: AddCoinsInput): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError(`${method}: amount must be a positive integer`);
  }
  const id = transactionId ?? (grantKey ? transactionIdFor(userId, amount, grantKey) : undefined);
  if (!id) {
    throw new TypeError(`${method}: pass grantKey (or transactionId) so the payout cannot be paid twice`);
  }
  return id;
}

const REFUSALS: Record<string, string> = {
  [ErrorCodes.insufficientGameBalance]: "your game's coin wallet does not hold enough coins, nothing was paid",
  [ErrorCodes.transactionIdUsed]: 'the transaction id belongs to another payout',
  [ErrorCodes.unknownPlayer]: "the user is not one of your game's players",
};

/** The platform's refusal in words; an error that is not one passes unchanged. */
function refusal(method: string, operation: string, error: BazinessError, subject: string): BazinessError {
  const reason = REFUSALS[error.code ?? ''];
  return reason ? new BazinessError(`${method}: ${reason} (${subject})`, operation, 400, error.code) : error;
}
