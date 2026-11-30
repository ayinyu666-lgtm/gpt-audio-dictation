package org.gptdictation.assistant;

/** Keeps the Gemini control visible through a brief loss of window evidence. */
final class GeminiOverlayPresence {
    enum Observation {
        PRESENT,
        UNKNOWN,
        AWAY
    }

    static final long GRACE_MS = 4_000;
    private long lastPresentAt = -1;

    boolean shouldShow(Observation observation, long now) {
        switch (observation) {
            case PRESENT:
                lastPresentAt = now;
                return true;
            case UNKNOWN:
                if (lastPresentAt >= 0 && now >= lastPresentAt && now - lastPresentAt < GRACE_MS) {
                    return true;
                }
                break;
            case AWAY:
                break;
        }
        reset();
        return false;
    }

    void reset() {
        lastPresentAt = -1;
    }
}
