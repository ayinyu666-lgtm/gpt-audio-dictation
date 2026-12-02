package org.gptdictation.assistant;

public final class GeminiRecordingRecoveryTest {
    public static void main(String[] args) {
        GeminiRecordingRecovery recovery = new GeminiRecordingRecovery();
        RecordingGuard guard = new RecordingGuard();
        expect(recovery.observeCurrentSegment(0, true, guard), RecordingGuard.Result.READY);
        expect(recovery.observeCurrentSegment(100, false, guard), RecordingGuard.Result.RECHECK);
        // The shared guard alone returns PAUSE here, despite the recovered recording tree.
        expect(recovery.observeCurrentSegment(3100, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(3349, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(3350, true, guard), RecordingGuard.Result.READY);

        expect(recovery.observeCurrentSegment(4000, false, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(7000, false, guard), RecordingGuard.Result.PAUSE);
        recovery.waitForControls();
        guard.reset();
        check(!recovery.resumeCurrentSegment(7500, false, guard), "missing controls cannot resume a segment");
        check(recovery.resumeCurrentSegment(8000, true, guard), "a recovery wait can restore the same segment");
        expect(recovery.observeCurrentSegment(8249, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(8250, true, guard), RecordingGuard.Result.READY);
        check(!recovery.resumeCurrentSegment(8300, true, guard), "recovery permission is consumed once");

        // An actual send, a new run, or starting the next microphone clears recovery permission.
        recovery.waitForControls();
        recovery.reset();
        check(!recovery.resumeCurrentSegment(9000, true, guard), "a pending send must not adopt a lingering old recording tree");
        check(!recovery.draftResolved(true), "recording evidence alone cannot authorize draft recovery");

        recovery.waitForControls();
        recovery.holdDraft();
        check(!recovery.resumeCurrentSegment(10000, true, guard), "a held transcript replaces the missing-controls origin");
        check(recovery.draftResolved(true), "the user can open recording while resolving a held transcript");
        check(!recovery.draftResolved(true), "a resolved draft does not grant future adoption permission");
        recovery.holdDraft();
        check(!recovery.draftResolved(false), "an empty idle composer follows the normal microphone-start path");
        check(!recovery.resumeCurrentSegment(11000, true, guard), "an idle draft resolution clears prior recovery state");
        recovery.holdDraft();
        recovery.reset();
        check(!recovery.draftResolved(true), "ending or restarting a run discards draft adoption permission");

        // GPT continues to receive the original global policy, including its timeout result.
        guard.reset();
        expect(guard.observe(12000, false), RecordingGuard.Result.RECHECK);
        expect(guard.observe(15000, true), RecordingGuard.Result.PAUSE);

        expect(recovery.observeCurrentSegment(15000, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(15020, false, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(15100, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(15349, true, guard), RecordingGuard.Result.RECHECK);
        expect(recovery.observeCurrentSegment(15350, true, guard), RecordingGuard.Result.READY);
        System.out.println("GeminiRecordingRecovery: stable recovery, send isolation, held draft and unchanged shared guard passed");
    }

    private static void expect(RecordingGuard.Result actual, RecordingGuard.Result expected) {
        if (actual != expected) throw new AssertionError("expected " + expected + ", got " + actual);
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
