package org.gptdictation.assistant;

public final class GeminiRecordingRefreshTest {
    public static void main(String[] args) {
        GeminiRecordingRefresh refresh = new GeminiRecordingRefresh();
        long deadline = 20000;
        check(!refresh.shouldRefresh(0, deadline, true, true, false, false), "a pure idle microphone needs no cache refresh");
        check(!refresh.shouldRefresh(0, deadline, true, false, true, true), "a real recording needs no refresh");
        check(!refresh.shouldRefresh(0, deadline, false, true, false, true), "an incomplete or ambiguous tree cannot authorize the recovery");
        check(refresh.shouldRefresh(0, deadline, true, true, false, true), "the observed mic/send conflict permits one refresh");
        check(refresh.refreshCount() == 1, "first refresh increments refreshCount");
        check(!refresh.canBypassGhostConflict(2), "one refresh cannot bypass ghost conflict yet");
        check(!refresh.shouldRefresh(250, deadline, true, true, false, true), "a failed refresh is not repeated every tick");
        check(!refresh.shouldRefresh(999, deadline, true, true, true, false), "changing the conflicting control cannot bypass the limiter");
        check(refresh.shouldRefresh(1000, deadline, true, true, true, false), "a mic/stop conflict can be refreshed after one second");
        check(refresh.refreshCount() == 2, "second refresh increments refreshCount");
        check(refresh.canBypassGhostConflict(2), "two refreshes allow ghost-conflict direct click");
        check(!refresh.shouldRefresh(1500, deadline, true, true, false, false), "resolved evidence follows the normal start confirmation");
        check(refresh.shouldRefresh(19999, deadline, true, true, false, true), "a late conflict may be refreshed without changing the deadline");
        check(!refresh.shouldRefresh(20000, deadline, true, true, false, true), "the twenty-second deadline is enforced before any refresh");
        check(!refresh.shouldRefresh(21000, deadline, true, true, false, true), "an expired wait cannot be extended by refreshing");

        refresh.reset();
        check(refresh.refreshCount() == 0, "reset clears refreshCount");
        check(!refresh.canBypassGhostConflict(2), "reset revokes ghost-conflict bypass permission");
        GeminiRecordingStart start = new GeminiRecordingStart();
        start.attempted(0);
        check(refresh.shouldRefresh(2500, deadline, true, true, false, true), "a new wait has an independent refresh lease");
        start.interruptObservation();
        check(!start.canRetry(2750, true), "fresh idle evidence after cache recovery still needs the full stable interval");
        check(!start.canRetry(3549, true), "cache clearing cannot shorten the eight-hundred-millisecond proof");
        check(start.canRetry(3550, true), "the original second actual attempt remains available");
        start.retryResult(3550, true);
        check(!start.canRetry(6050, true), "a real retry starts a new idle observation");
        check(start.canRetry(6850, true), "cache recovery did not spend the third actual attempt");
        start.retryResult(6850, true);
        check(!start.canRetry(10000, true), "observe after three actual attempts");
        check(!start.canRetry(11000, true), "cache recovery does not increase the three-attempt budget");

        check(refresh.shouldTrace(0), "first role snapshot is recorded");
        check(!refresh.shouldTrace(999), "role diagnostics are limited independently of cache recovery");
        check(refresh.shouldTrace(1000), "role diagnostics resume at one second");
        refresh.reset();
        check(refresh.shouldTrace(1001), "a new wait records its initial roles immediately");
        System.out.println("GeminiRecordingRefresh: contradiction gate, cooldown, unchanged deadline, stable proof and attempt budget passed");
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
