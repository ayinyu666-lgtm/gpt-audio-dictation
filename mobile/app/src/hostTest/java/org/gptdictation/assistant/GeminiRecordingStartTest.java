package org.gptdictation.assistant;

public final class GeminiRecordingStartTest {
    public static void main(String[] args) {
        GeminiRecordingStart start = new GeminiRecordingStart();
        check(!start.canRetry(5000, true), "an idle mic alone cannot authorize a retry");
        start.attempted(5000);
        check(!start.canRetry(5100, true), "give Gemini time to open the microphone");
        check(!start.canRetry(6000, false), "recording or an unreadable screen clears the idle proof");
        check(!start.canRetry(7600, true), "one idle observation cannot authorize a retry");
        check(start.canRetry(8400, true), "stable idle mic after a failed attempt can be retried");
        start.attempted(8400);
        check(!start.canRetry(10000, true), "each retry needs a new observation");
        check(start.canRetry(10900, true), "a second retry is allowed");
        start.attempted(10900);
        check(!start.canRetry(13000, true), "start a new stability interval");
        check(!start.canRetry(15000, true), "stop after three attempts");
        start.reset();
        check(!start.canRetry(16000, true), "attempt count does not leak into another segment");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
