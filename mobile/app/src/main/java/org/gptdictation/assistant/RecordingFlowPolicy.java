package org.gptdictation.assistant;

final class RecordingFlowPolicy {
    static final long CHATGPT_POST_NAMING_SETTLE_MS = 1200L;
    static final long CHATGPT_WAIT_RECORD_RETRY_MS = 2500L;
    static final int CHATGPT_WAIT_RECORD_MAX_RETRIES = 3;

    // This is checked before performing an action; a failed action must never be retried blindly.
    static boolean actionReady(boolean enabled, boolean visible, boolean hasBounds) {
        return enabled && visible && hasBounds;
    }

    /** After ChatGPT accepts a naming message, let the submit transition settle before clicking voice. */
    static boolean postNamingSettleComplete(long nowMs, long namingSentAtMs) {
        return namingSentAtMs <= 0 || nowMs - namingSentAtMs >= CHATGPT_POST_NAMING_SETTLE_MS;
    }

    /** Retry tapping ChatGPT's voice button only while the screen stays idle in WAIT_RECORD. */
    static boolean shouldRetryChatGptRecordStart(long nowMs, long lastTapAtMs, int retriesUsed,
                                                 boolean voiceVisible, boolean recording,
                                                 boolean sendVisible, boolean draft) {
        return voiceVisible && !recording && !sendVisible && !draft
                && retriesUsed >= 0 && retriesUsed < CHATGPT_WAIT_RECORD_MAX_RETRIES
                && lastTapAtMs > 0 && nowMs - lastTapAtMs >= CHATGPT_WAIT_RECORD_RETRY_MS;
    }

    /**
     * Frames needed before any activity level can be classified, taken from the
     * detector's own baseline requirement. See WaveformDetector.
     */
    static final int BASELINE_FRAMES = 8;

    /**
     * Whether a visual pause can realistically be observed inside one segment.
     *
     * The detector cannot classify anything until enough frames establish a
     * distinguishable reference, and a submit additionally needs the user's requested
     * pause to elapse afterwards. Short maximum durations therefore cannot use visual
     * pauses at all; the timed fallback still applies. Telling the user this is honest;
     * silently pretending a pause was detected would not be.
     *
     * The estimate assumes roughly one usable frame per sampling interval and leaves
     * one frame of slack for a gap, which is what the service's own cadence produces.
     */
    static boolean visualPauseFeasible(long maxDurationMs, long sampleIntervalMs, long requiredPauseMs) {
        if (maxDurationMs <= 0 || sampleIntervalMs <= 0 || requiredPauseMs < 0) return false;
        long framesToLearn = (BASELINE_FRAMES + 1) * sampleIntervalMs;
        long minimum = framesToLearn + requiredPauseMs;
        return maxDurationMs >= minimum;
    }

    /**
     * Minimum maximum-duration worth attempting pause detection on. Below this the
     * service says plainly that only the timed fallback applies, so the user is not
     * left waiting for a "preparing" state that can never finish.
     */
    static long minimumFeasibleDurationMs(long sampleIntervalMs, long requiredPauseMs) {
        if (sampleIntervalMs <= 0 || requiredPauseMs < 0) return Long.MAX_VALUE;
        return (BASELINE_FRAMES + 1) * sampleIntervalMs + requiredPauseMs;
    }
}
