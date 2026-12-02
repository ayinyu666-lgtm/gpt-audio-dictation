package org.gptdictation.assistant;

/** A second tap is safe only after the same idle microphone has settled back on screen. */
final class GeminiRecordingStart {
    private static final long RETRY_DELAY_MS = 2500;
    private static final long IDLE_STABLE_MS = 800;
    private static final int MAX_ATTEMPTS = 3;

    private int attempts;
    private long lastAttempt;
    private long idleSince = -1;

    void reset() {
        attempts = 0;
        interruptObservation();
    }

    void attempted(long now) {
        attempts++;
        lastAttempt = now;
        interruptObservation();
    }

    /** A failed readiness check did not dispatch a tap and must not spend an attempt. */
    void retryResult(long now, boolean actionAttempted) {
        if (actionAttempted) attempted(now);
        else interruptObservation();
    }

    void interruptObservation() { idleSince = -1; }

    boolean canRetry(long now, boolean idleMicVisible) {
        if (!idleMicVisible) {
            interruptObservation();
            return false;
        }
        if (idleSince < 0) idleSince = now;
        return attempts > 0 && attempts < MAX_ATTEMPTS
                && now - lastAttempt >= RETRY_DELAY_MS && now - idleSince >= IDLE_STABLE_MS;
    }
}
