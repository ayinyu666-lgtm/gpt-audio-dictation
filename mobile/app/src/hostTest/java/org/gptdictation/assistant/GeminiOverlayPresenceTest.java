package org.gptdictation.assistant;

import static org.gptdictation.assistant.GeminiOverlayPresence.Observation.AWAY;
import static org.gptdictation.assistant.GeminiOverlayPresence.Observation.PRESENT;
import static org.gptdictation.assistant.GeminiOverlayPresence.Observation.UNKNOWN;

public final class GeminiOverlayPresenceTest {
    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    public static void main(String[] args) {
        GeminiOverlayPresence presence = new GeminiOverlayPresence();
        long grace = GeminiOverlayPresence.GRACE_MS;
        check(!presence.shouldShow(UNKNOWN, 0), "startup without Gemini evidence stays hidden");
        check(presence.shouldShow(PRESENT, 0), "confirmed Gemini shows the bubble");
        check(presence.shouldShow(UNKNOWN, 1_200), "one missing window read keeps the bubble");
        check(presence.shouldShow(UNKNOWN, grace - 1), "a brief unreadable tree preserves visibility");
        check(!presence.shouldShow(UNKNOWN, grace), "repeated unknown reads never renew the grace");
        check(presence.shouldShow(PRESENT, grace + 1), "a new confirmation restores the bubble");
        check(!presence.shouldShow(AWAY, grace + 2), "a known app switch hides immediately");
        check(!presence.shouldShow(UNKNOWN, grace + 3), "unknown after an app switch stays hidden");
        check(presence.shouldShow(PRESENT, grace + 4), "Gemini return restores the bubble");
        presence.reset();
        check(!presence.shouldShow(UNKNOWN, grace + 5), "stop or lock clears remembered evidence");
        System.out.println("GeminiOverlayPresence: transient window, timeout, app switch and reset passed");
    }
}
