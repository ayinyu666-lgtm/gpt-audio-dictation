package org.gptdictation.assistant;

/** Keeps a missing-controls recovery separate from confirmation of an actual send. */
final class GeminiRecordingRecovery {
    private enum WaitOrigin { NONE, MISSING_CONTROLS, HELD_DRAFT }
    private WaitOrigin origin = WaitOrigin.NONE;

    void reset() { origin = WaitOrigin.NONE; }
    void waitForControls() { origin = WaitOrigin.MISSING_CONTROLS; }
    void holdDraft() { origin = WaitOrigin.HELD_DRAFT; }

    boolean draftResolved(boolean recording) {
        boolean adopt = origin == WaitOrigin.HELD_DRAFT && recording;
        reset();
        return adopt;
    }

    boolean resumeCurrentSegment(long now, boolean recording, RecordingGuard guard) {
        if (origin != WaitOrigin.MISSING_CONTROLS || !recording) return false;
        reset();
        recheck(guard, now);
        return true;
    }

    RecordingGuard.Result observeCurrentSegment(long now, boolean recording, RecordingGuard guard) {
        RecordingGuard.Result result = guard.observe(now, recording);
        // The global guard reports PAUSE at the gap limit even when nodes just returned.
        // Stay in this segment, but require its usual stable-node interval before sending.
        return result == RecordingGuard.Result.PAUSE && recording ? recheck(guard, now) : result;
    }

    private static RecordingGuard.Result recheck(RecordingGuard guard, long now) {
        guard.reset();
        guard.observe(now, false);
        return guard.observe(now, true);
    }
}
