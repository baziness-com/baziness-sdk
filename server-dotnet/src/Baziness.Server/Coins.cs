using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Baziness.Server;

/// <param name="Credited">Coins credited by this call (the platform answers with the amount, not the balance); null when already credited.</param>
/// <param name="AlreadyCredited">
/// This very payout was paid before, by an earlier call or an attempt of this one: the player has the coins.
/// </param>
/// <param name="TransactionId">The payout's transaction id.</param>
public sealed record AddCoinsResult(long? Credited, bool AlreadyCredited, string TransactionId);

/// <summary>One payout of <see cref="Coins.AddManyAsync"/>.</summary>
/// <param name="UserId">One of your game's players.</param>
/// <param name="Amount">Positive number of BaziCoins.</param>
/// <param name="GrantKey">What this payout is, as in <see cref="Coins.AddAsync"/>. Or set <see cref="TransactionId"/>.</param>
public sealed record CoinPayout(long UserId, long Amount, string? GrantKey = null)
{
    /// <summary>Your own unique id for this payout, when you already have one.</summary>
    public string? TransactionId { get; init; }

    /// <summary>Any JSON-serializable value stored with the transaction, for reports.</summary>
    public object? Metadata { get; init; }
}

public enum CoinPayoutStatus
{
    /// <summary>Paid by this call.</summary>
    Paid,

    /// <summary>Paid by an earlier call: the player has the coins.</summary>
    AlreadyPaid,

    /// <summary>Not paid, see <see cref="CoinPayoutResult.Reason"/>.</summary>
    Refused
}

/// <summary>What became of one payout of <see cref="Coins.AddManyAsync"/>.</summary>
/// <param name="UserId">The payout's player.</param>
/// <param name="Amount">The payout's amount.</param>
/// <param name="TransactionId">The payout's transaction id.</param>
/// <param name="Status">Whether it was paid.</param>
/// <param name="Reason">
/// Why it was refused: <see cref="BazinessErrorCodes.UnknownPlayer"/> or
/// <see cref="BazinessErrorCodes.TransactionIdUsed"/>; null otherwise.
/// </param>
public sealed record CoinPayoutResult(long UserId, long Amount, string TransactionId, CoinPayoutStatus Status, string? Reason);

/// <param name="PaidCount">How many payouts this call paid.</param>
/// <param name="PaidAmount">How many coins this call paid.</param>
/// <param name="Results">One result per payout, in your order.</param>
public sealed record AddManyCoinsResult(int PaidCount, long PaidAmount, IReadOnlyList<CoinPayoutResult> Results);

public enum CoinDirection
{
    /// <summary>Coins the player got.</summary>
    Earned,

    /// <summary>Coins the player spent.</summary>
    Spent
}

/// <param name="Id">The transaction's number.</param>
/// <param name="Change">Positive for coins the player got, negative for coins they spent.</param>
/// <param name="Date">When it happened.</param>
/// <param name="Purpose">
/// What it was for: <c>ClientAddResource</c> (paid by your game), <c>UserPurchaseItem</c>, <c>DailyReward</c>, ...
/// New values may appear.
/// </param>
/// <param name="Label">More about it when there is something to show, e.g. the name of what was bought.</param>
/// <param name="Status"><c>success</c>, <c>pending</c>, <c>failed</c>, <c>expired</c> or <c>reversed</c>.</param>
/// <param name="TransactionId">Your transaction id, for coins your game paid.</param>
public sealed record CoinTransaction(long Id, long Change, DateTimeOffset Date, string Purpose, string? Label, string Status,
    string? TransactionId);

public sealed record CoinHistory(IReadOnlyList<CoinTransaction> Items, int Page, int PageSize, int TotalCount, int TotalPages);

/// <summary>BaziCoins (step 4): give coins to your players and read their balance. BaziCoin was formerly called Gita coin / GitaCoin: the same currency.</summary>
public sealed class Coins
{
    private const int MaxPayouts = 500;

    // Hundreds of payouts take the platform longer than one does.
    private const int AddManyTimeoutMs = 30000;

    private readonly Transport _transport;

    internal Coins(Transport transport)
    {
        _transport = transport;
    }

    /// <summary>
    /// Credit coins. <paramref name="grantKey"/> says what this payout <b>is</b> (<c>match:17</c>,
    /// <c>reward_claim:42</c>, <c>tutorial_gift</c>): the same payout always gives the same transaction id, so a
    /// retry, a double tap or a crash never pays twice. <paramref name="metadata"/> (any JSON-serializable value:
    /// the source, match id, ...) is stored with the transaction, for reports.
    /// <para>
    /// The same payout sent again answers <see cref="AddCoinsResult.AlreadyCredited"/>. A refused one throws with
    /// the reason as <see cref="BazinessException.Code"/>, and nothing was paid by this call, so do not show the
    /// coins: <see cref="BazinessErrorCodes.InsufficientGameBalance"/> (your game's coin wallet is short),
    /// <see cref="BazinessErrorCodes.UnknownPlayer"/>, <see cref="BazinessErrorCodes.TransactionIdUsed"/>, or
    /// <see cref="BazinessErrorCodes.AddCoinRefused"/> when the platform does not say why.
    /// </para>
    /// </summary>
    public Task<AddCoinsResult> AddAsync(long userId, long amount, string grantKey, object? metadata = null,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(grantKey))
            throw new ArgumentException("coins.add: pass grantKey so the payout cannot be paid twice", nameof(grantKey));

        return AddWithTransactionIdAsync(userId, amount, TransactionIdFor(userId, amount, grantKey), metadata, cancellationToken);
    }

    /// <summary>Like <see cref="AddAsync"/> with your own unique id for this payout.</summary>
    public async Task<AddCoinsResult> AddWithTransactionIdAsync(long userId, long amount, string transactionId,
        object? metadata = null, CancellationToken cancellationToken = default)
    {
        if (amount <= 0)
            throw new ArgumentOutOfRangeException(nameof(amount), "coins.add: amount must be a positive integer");
        if (string.IsNullOrEmpty(transactionId))
            throw new ArgumentException("coins.add: transactionId is required", nameof(transactionId));

        var outcome = new RequestOutcome();
        try
        {
            var answer = await _transport.RequestAsync<WireResource>(new RequestSpec("addCoin", HttpMethod.Post, "/client/add-coin")
            {
                Body = new { userId, amount, transactionId, metaData = metadata },
                Idempotent = true,
                Outcome = outcome
            }, cancellationToken: cancellationToken).ConfigureAwait(false);

            return new AddCoinsResult(answer?.Amount, false, transactionId);
        }
        catch (BazinessException e) when (e.Status == 400)
        {
            if (e.Code == "already_paid")
                return new AddCoinsResult(null, true, transactionId);

            if ((e.Code ?? "").Contains("add resource failed", StringComparison.OrdinalIgnoreCase))
            {
                // No reason given. After an attempt without an answer, a refusal means that attempt was applied.
                if (outcome.ResentAfterUnknownOutcome)
                    return new AddCoinsResult(null, true, transactionId);

                throw new BazinessException($"coins.add: the platform refused transaction {transactionId} without saying why",
                    "addCoin", 400, BazinessErrorCodes.AddCoinRefused, e);
            }

            if (Refusal("coins.add", e, $"transaction {transactionId}, user {userId}") is { } refusal)
                throw refusal;

            throw;
        }
    }

    /// <summary>
    /// Credit up to 500 payouts in one call, e.g. the winners of a tournament. Each one is like an
    /// <see cref="AddAsync"/> with its own grant key, so it is safe to call again with the same payouts: those paid
    /// before answer <see cref="CoinPayoutStatus.AlreadyPaid"/>.
    /// <para>
    /// When your game's coin wallet cannot cover all of them, none is paid and it throws
    /// <see cref="BazinessErrorCodes.InsufficientGameBalance"/>. A payout that can never be paid (an unknown player, a
    /// transaction id used for another payout) is <see cref="CoinPayoutStatus.Refused"/> in the results while the
    /// others are paid.
    /// </para>
    /// </summary>
    public async Task<AddManyCoinsResult> AddManyAsync(IReadOnlyCollection<CoinPayout> payouts, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(payouts);
        if (payouts.Count == 0)
            return new AddManyCoinsResult(0, 0, []);
        if (payouts.Count > MaxPayouts)
            throw new ArgumentException($"coins.addMany: at most {MaxPayouts} payouts in one call, got {payouts.Count}", nameof(payouts));

        var seen = new HashSet<string>();
        var body = payouts.Select(payout =>
        {
            if (payout.Amount <= 0)
                throw new ArgumentException("coins.addMany: amount must be a positive integer", nameof(payouts));

            var transactionId = !string.IsNullOrEmpty(payout.TransactionId) ? payout.TransactionId
                : !string.IsNullOrEmpty(payout.GrantKey) ? TransactionIdFor(payout.UserId, payout.Amount, payout.GrantKey)
                : throw new ArgumentException("coins.addMany: set GrantKey (or TransactionId) so the payout cannot be paid twice", nameof(payouts));

            if (!seen.Add(transactionId))
                throw new ArgumentException($"coins.addMany: transaction {transactionId} appears twice; give every payout its own grant key", nameof(payouts));

            return new { userId = payout.UserId, amount = payout.Amount, transactionId, metaData = payout.Metadata };
        }).ToList();

        try
        {
            var answer = await _transport.RequestAsync<WirePayouts>(new RequestSpec("addCoins", HttpMethod.Post, "/client/add-coins")
            {
                Body = new { payouts = body },
                Idempotent = true,
                MinTimeoutMs = AddManyTimeoutMs
            }, cancellationToken: cancellationToken).ConfigureAwait(false);

            return new AddManyCoinsResult(answer?.PaidCount ?? 0, answer?.PaidAmount ?? 0, (answer?.Results ?? []).Select(r =>
                new CoinPayoutResult(r.UserId, r.Amount, r.TransactionId, r.Status switch
                {
                    "paid" => CoinPayoutStatus.Paid,
                    "already_paid" => CoinPayoutStatus.AlreadyPaid,
                    _ => CoinPayoutStatus.Refused
                }, r.Reason)).ToList());
        }
        catch (BazinessException e) when (e.Status == 400)
        {
            if (Refusal("coins.addMany", e, $"{payouts.Count} payouts") is { } refusal)
                throw refusal;

            throw;
        }
    }

    /// <summary>
    /// Where a player's coins came from and what they were spent on, newest first. It shows what happened in your
    /// game only, so it does not add up to <see cref="BalanceAsync"/>, which counts the player's other games too.
    /// </summary>
    /// <param name="userId">One of your game's players.</param>
    /// <param name="page">From 1.</param>
    /// <param name="pageSize">1 to 100.</param>
    /// <param name="direction">Only the coins the player got or spent; null for both.</param>
    /// <param name="cancellationToken">Cancels the call.</param>
    public async Task<CoinHistory> HistoryAsync(long userId, int page = 1, int pageSize = 20, CoinDirection? direction = null,
        CancellationToken cancellationToken = default)
    {
        var path = string.Create(CultureInfo.InvariantCulture, $"/client/coin-history/{userId}?page={page}&pageSize={pageSize}");
        if (direction != null)
            path += direction == CoinDirection.Earned ? "&credit=true" : "&credit=false";

        var answer = await _transport.RequestAsync<WireHistory>(
            new RequestSpec("getCoinHistory", HttpMethod.Get, path) { Idempotent = true },
            cancellationToken: cancellationToken).ConfigureAwait(false);

        return new CoinHistory(answer?.Items ?? [], answer?.Page ?? page, answer?.PageSize ?? pageSize, answer?.TotalCount ?? 0,
            answer?.TotalPages ?? 0);
    }

    /// <summary>A player's BaziCoin balance.</summary>
    public async Task<long> BalanceAsync(long userId, CancellationToken cancellationToken = default)
    {
        var answer = await _transport.RequestAsync<WireResource>(
            new RequestSpec("getCoin", HttpMethod.Get, $"/client/get-coin/{userId}") { Idempotent = true },
            cancellationToken: cancellationToken).ConfigureAwait(false);

        return answer?.Amount ?? 0;
    }

    /// <summary><c>userId_amount_first 24 hex chars of sha1(grantKey)</c>, the platform's convention.</summary>
    public static string TransactionIdFor(long userId, long amount, string grantKey)
    {
        var digest = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(grantKey))).ToLowerInvariant();
        return string.Create(CultureInfo.InvariantCulture, $"{userId}_{amount}_{digest[..24]}");
    }

    // The platform's refusal in words, or null for an error that is not one.
    private static BazinessException? Refusal(string method, BazinessException error, string subject)
    {
        var reason = error.Code switch
        {
            BazinessErrorCodes.InsufficientGameBalance => "your game's coin wallet does not hold enough coins, nothing was paid",
            BazinessErrorCodes.TransactionIdUsed => "the transaction id belongs to another payout",
            BazinessErrorCodes.UnknownPlayer => "the user is not one of your game's players",
            _ => null
        };

        return reason == null ? null : new BazinessException($"{method}: {reason} ({subject})", error.Operation, 400, error.Code, error);
    }

    private sealed record WireResource(long Amount);

    private sealed record WirePayouts(int PaidCount, long PaidAmount, List<WirePayout> Results);

    private sealed record WirePayout(long UserId, long Amount, string TransactionId, string Status, string? Reason);

    private sealed record WireHistory(List<CoinTransaction> Items, int Page, int PageSize, int TotalCount, int TotalPages);
}
