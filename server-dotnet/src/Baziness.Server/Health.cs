namespace Baziness.Server;

/// <summary>
/// Optional: tells Baziness that your server is alive, so its developers get an alert (in the admin panel, and
/// on Telegram if they connected it) when it goes silent for 5 minutes. Off until <see cref="Start"/>.
/// </summary>
public sealed class Health
{
    private static readonly TimeSpan DefaultInterval = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan MinInterval = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan MaxInterval = TimeSpan.FromMinutes(4);

    private readonly Transport _transport;
    private readonly IBazinessLogger _logger;
    private readonly object _gate = new();
    private CancellationTokenSource? _running;

    internal Health(Transport transport, IBazinessLogger logger)
    {
        _transport = transport;
        _logger = logger;
    }

    /// <summary>Whether heartbeats are being sent.</summary>
    public bool IsRunning
    {
        get
        {
            lock (_gate)
                return _running != null;
        }
    }

    /// <summary>
    /// Sends a heartbeat now and then every minute until <see cref="Stop"/> or
    /// <see cref="BazinessServer.CloseAsync"/>. Calling it again does nothing. It never throws and never affects
    /// the SDK's other calls.
    /// </summary>
    /// <param name="interval">Time between heartbeats: 10 seconds to 4 minutes (Baziness reports silence after 5).</param>
    public void Start(TimeSpan? interval = null)
    {
        var every = interval ?? DefaultInterval;
        if (every < MinInterval) every = MinInterval;
        if (every > MaxInterval) every = MaxInterval;

        lock (_gate)
        {
            if (_running != null)
                return;

            _running = new CancellationTokenSource();
            var token = _running.Token;
            _ = Task.Run(() => RunAsync(every, token), CancellationToken.None);
        }
    }

    /// <summary>Stops sending. A server that stays silent for 5 minutes is reported, so stop only when shutting down for good.</summary>
    public void Stop()
    {
        lock (_gate)
        {
            _running?.Cancel();
            _running = null;
        }
    }

    /// <summary>
    /// Sends one heartbeat, for a schedule of your own instead of <see cref="Start"/>. Throws a
    /// <see cref="BazinessException"/> when the platform can't be reached.
    /// </summary>
    public Task SendAsync(CancellationToken cancellationToken = default) =>
        _transport.SendAsync(new RequestSpec("heartbeat", HttpMethod.Post, "/client/heartbeat")
        {
            Body = new { sdk = "server-dotnet", sdkVersion = BazinessServer.SdkVersion },
            Idempotent = true
        }, cancellationToken: cancellationToken);

    private async Task RunAsync(TimeSpan interval, CancellationToken cancellationToken)
    {
        var failing = false;
        using var timer = new PeriodicTimer(interval);
        try
        {
            do
            {
                try
                {
                    await SendAsync(cancellationToken).ConfigureAwait(false);
                    if (failing)
                        _logger.Info("[baziness] heartbeat: reaching the platform again");
                    failing = false;
                }
                catch (Exception e) when (!cancellationToken.IsCancellationRequested)
                {
                    // Once per outage, not once a minute.
                    if (!failing)
                        _logger.Warn($"[baziness] heartbeat: {e.Message}");
                    failing = true;
                }
            } while (await timer.WaitForNextTickAsync(cancellationToken).ConfigureAwait(false));
        }
        catch (OperationCanceledException)
        {
            // Stopped.
        }
    }
}
