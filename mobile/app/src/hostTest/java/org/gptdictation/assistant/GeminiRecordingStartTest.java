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

        start.attempted(17000);
        check(!start.canRetry(19500, true), "retry still needs stable idle evidence");
        check(start.canRetry(20300, true), "first retry is ready");
        start.retryResult(20300, false);
        check(!start.canRetry(20301, true), "NOT_READY invalidates the preceding idle proof");
        check(start.canRetry(21101, true), "NOT_READY did not spend the second attempt");
        start.retryResult(21101, false);
        check(!start.canRetry(21102, true), "another readiness failure starts a new observation");
        check(start.canRetry(21902, true), "repeated readiness failures leave an actual retry available");
        start.retryResult(21902, true);
        check(!start.canRetry(24402, true), "a dispatched retry requires fresh idle evidence");
        check(start.canRetry(25202, true), "the third actual attempt remains available");
        start.retryResult(25202, true);
        check(!start.canRetry(28000, true), "start observing after the third actual attempt");
        check(!start.canRetry(29000, true), "three actual attempts still exhaust the retry budget");
        System.out.println("GeminiRecordingStart: idle proof, readiness failures and actual-attempt limit passed");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
