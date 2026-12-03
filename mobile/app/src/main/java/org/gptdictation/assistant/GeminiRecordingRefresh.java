package org.gptdictation.assistant;

/** Bounds cache refreshes while waiting for a microphone action to become recording. */
final class GeminiRecordingRefresh {
    private static final long INTERVAL_MS = 1000;
    private long refreshedAt = -1;
    private long tracedAt = -1;
    private int refreshCount;

    void reset() {
        refreshedAt = -1;
        tracedAt = -1;
        refreshCount = 0;
    }

    boolean shouldRefresh(long now, long deadline, boolean complete, boolean mic,
                          boolean stop, boolean send) {
        if (now >= deadline || !complete || !mic || (!stop && !send)
                || withinInterval(now, refreshedAt)) return false;
        refreshedAt = now;
        refreshCount++;
        return true;
    }

    int refreshCount() {
        return refreshCount;
    }

    boolean canBypassGhostConflict(int minRefreshes) {
        return refreshCount >= minRefreshes;
    }

    boolean shouldTrace(long now) {
        if (withinInterval(now, tracedAt)) return false;
        tracedAt = now;
        return true;
    }

    private static boolean withinInterval(long now, long previous) {
        return previous >= 0 && now >= previous && now - previous < INTERVAL_MS;
    }
}
