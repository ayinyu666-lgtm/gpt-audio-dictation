package org.gptdictation.assistant;

/**
 * Decides when leftover Gemini voice transcript in the composer should be submitted
 * automatically (for example after native 8-second silence auto-stop) and prevents
 * repeated clicks on the same unchanged text.
 */
final class GeminiDraftSubmitPolicy {
    static final long ACTIVE_SETTLE_MS = 1500L;
    static final long INITIAL_SETTLE_MS = 6000L;
    static final long SUBMIT_COOLDOWN_MS = 2500L;
    static final long MISSING_SEND_REFRESH_MS = 1500L;
    static final int MAX_SAME_DRAFT_ATTEMPTS = 3;

    enum Action {
        NONE,
        WAIT_SETTLE,
        SUBMIT_NOW,
        REFRESH_TREE,
        HOLD_FAILED
    }

    private String seenText;
    private long changedAt;
    private long lastSubmitAt;
    private String submittedText;
    private int sameDraftAttempts;
    private long readyWithoutSendSince = -1;

    void reset() {
        seenText = null;
        changedAt = 0;
        lastSubmitAt = 0;
        submittedText = null;
        sameDraftAttempts = 0;
        readyWithoutSendSince = -1;
    }

    Action observe(long now, boolean hasDraft, String draftText, boolean recording,
                   boolean conflictingRecordingControls, boolean textSendAvailable,
                   boolean activeSession) {
        if (recording || !hasDraft || draftText == null || draftText.trim().isEmpty()) {
            reset();
            return Action.NONE;
        }
        if (!draftText.equals(seenText)) {
            seenText = draftText;
            changedAt = now;
            readyWithoutSendSince = -1;
            if (!draftText.equals(submittedText)) {
                sameDraftAttempts = 0;
                submittedText = null;
            }
            return Action.WAIT_SETTLE;
        }
        long settleMs = activeSession ? ACTIVE_SETTLE_MS : INITIAL_SETTLE_MS;
        if (now - changedAt < settleMs) {
            return Action.WAIT_SETTLE;
        }
        if (sameDraftAttempts >= MAX_SAME_DRAFT_ATTEMPTS && draftText.equals(submittedText)) {
            return Action.HOLD_FAILED;
        }
        if (lastSubmitAt > 0 && now - lastSubmitAt < SUBMIT_COOLDOWN_MS) {
            return Action.WAIT_SETTLE;
        }
        if (conflictingRecordingControls || !textSendAvailable) {
            if (readyWithoutSendSince < 0) {
                readyWithoutSendSince = now;
                return Action.WAIT_SETTLE;
            }
            if (now - readyWithoutSendSince >= MISSING_SEND_REFRESH_MS) {
                return Action.REFRESH_TREE;
            }
            return Action.WAIT_SETTLE;
        }
        readyWithoutSendSince = -1;
        return Action.SUBMIT_NOW;
    }

    void onSubmitResult(long now, String draftText, boolean attempted) {
        if (attempted) {
            lastSubmitAt = now;
            if (draftText != null && draftText.equals(submittedText)) {
                sameDraftAttempts++;
            } else {
                submittedText = draftText;
                sameDraftAttempts = 1;
            }
        } else {
            changedAt = now;
        }
    }
}
