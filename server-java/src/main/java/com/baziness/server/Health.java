package com.baziness.server;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

/**
 * Optional: tells Baziness that your server is alive, so its developers get an alert (in the admin
 * panel, and on Telegram if they connected it) when it goes silent for 5 minutes. Off until {@link #start()}.
 */
public final class Health {
    private static final long DEFAULT_INTERVAL_MS = 60000;
    private static final long MIN_INTERVAL_MS = 10000;
    private static final long MAX_INTERVAL_MS = 240000;

    private final Transport transport;
    private final BazinessLogger logger;
    private ScheduledExecutorService worker;
    private volatile boolean failing;

    Health(Transport transport, BazinessLogger logger) {
        this.transport = transport;
        this.logger = logger;
    }

    /**
     * Sends a heartbeat now and then every minute, on a daemon thread of its own, until {@link #stop()} or
     * {@link BazinessServer#close()}. Calling it again does nothing. It never throws, never blocks and never
     * affects the SDK's other calls.
     */
    public void start() {
        start(DEFAULT_INTERVAL_MS);
    }

    /**
     * {@link #start()} with your own time between heartbeats: 10 seconds to 4 minutes (Baziness reports
     * silence after 5).
     */
    public synchronized void start(long intervalMs) {
        if (worker != null) {
            return;
        }
        long interval = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, intervalMs));
        worker = Executors.newSingleThreadScheduledExecutor(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable runnable) {
                Thread thread = new Thread(runnable, "baziness-heartbeat");
                thread.setDaemon(true);
                return thread;
            }
        });
        worker.scheduleWithFixedDelay(new Runnable() {
            @Override
            public void run() {
                beat();
            }
        }, 0, interval, TimeUnit.MILLISECONDS);
    }

    /**
     * Stops sending. A server that stays silent for 5 minutes is reported, so stop only when shutting
     * down for good.
     */
    public synchronized void stop() {
        if (worker != null) {
            // Not shutdownNow(): a heartbeat on its way ends by itself.
            worker.shutdown();
            worker = null;
        }
    }

    /** Whether heartbeats are being sent. */
    public synchronized boolean isRunning() {
        return worker != null;
    }

    /**
     * Sends one heartbeat, for a schedule of your own instead of {@link #start()}. Blocks, and throws a
     * {@link BazinessException} when the platform can't be reached.
     */
    public void send() {
        Map<String, Object> body = new LinkedHashMap<String, Object>();
        body.put("sdk", "server-java");
        body.put("sdkVersion", BazinessServer.SDK_VERSION);
        transport.request(new Transport.Call("heartbeat", "POST", "/client/heartbeat", body, true, true).noJson());
    }

    private void beat() {
        try {
            send();
            if (failing) {
                logger.info("[baziness] heartbeat: reaching the platform again");
            }
            failing = false;
        } catch (RuntimeException e) {
            // Caught, or the schedule would end. Once per outage, not once a minute.
            if (!failing) {
                logger.warn("[baziness] heartbeat: " + e.getMessage());
            }
            failing = true;
        }
    }
}
