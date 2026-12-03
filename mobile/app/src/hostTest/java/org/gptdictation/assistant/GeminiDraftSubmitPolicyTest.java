package org.gptdictation.assistant;

public final class GeminiDraftSubmitPolicyTest {
    public static void main(String[] args) {
        GeminiDraftSubmitPolicy policy = new GeminiDraftSubmitPolicy();

        // 1. No draft or actively recording resets state and returns NONE.
        expect(policy.observe(1000, false, null, false, false, true, true),
                GeminiDraftSubmitPolicy.Action.NONE);
        expect(policy.observe(1100, true, "   ", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.NONE);
        expect(policy.observe(1200, true, "hello", true, false, true, true),
                GeminiDraftSubmitPolicy.Action.NONE);

        // 2. Active session settles in 1500 ms before submitting.
        expect(policy.observe(2000, true, "first segment", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(3499, true, "first segment", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(3500, true, "first segment", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);

        // 3. Text change resets the settle clock.
        expect(policy.observe(3600, true, "first segment updated", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(5099, true, "first segment updated", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(5100, true, "first segment updated", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);

        // 4. Initial ARMED segment == 0 uses 6000 ms settle window.
        policy.reset();
        expect(policy.observe(10000, true, "typed before start", false, false, true, false),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(15999, true, "typed before start", false, false, true, false),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(16000, true, "typed before start", false, false, true, false),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);

        // 5. Cooldown (2500 ms) and 3-attempt bound for identical draft, then HOLD_FAILED.
        policy.reset();
        expect(policy.observe(20000, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(21500, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);
        policy.onSubmitResult(21500, "stuck draft", true);
        expect(policy.observe(23999, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(24000, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);
        policy.onSubmitResult(24000, "stuck draft", true);
        expect(policy.observe(26500, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);
        policy.onSubmitResult(26500, "stuck draft", true);
        expect(policy.observe(29000, true, "stuck draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.HOLD_FAILED);

        // Changing draft text recovers from HOLD_FAILED.
        expect(policy.observe(29100, true, "stuck draft v2", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(30600, true, "stuck draft v2", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);

        // 6. Missing textSend or conflicting recording controls trigger REFRESH_TREE after 1500 ms.
        policy.reset();
        expect(policy.observe(40000, true, "no button", false, false, false, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(41500, true, "no button", false, false, false, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(42999, true, "no button", false, false, false, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(43000, true, "no button", false, false, false, true),
                GeminiDraftSubmitPolicy.Action.REFRESH_TREE);

        policy.reset();
        expect(policy.observe(50000, true, "conflict", false, true, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(51500, true, "conflict", false, true, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(53000, true, "conflict", false, true, true, true),
                GeminiDraftSubmitPolicy.Action.REFRESH_TREE);
        expect(policy.observe(53100, true, "conflict", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);

        // 7. NOT_READY does not spend attempt count, only resets settle timer.
        policy.reset();
        expect(policy.observe(60000, true, "not ready draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(61500, true, "not ready draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);
        policy.onSubmitResult(61500, "not ready draft", false);
        expect(policy.observe(62999, true, "not ready draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.WAIT_SETTLE);
        expect(policy.observe(63000, true, "not ready draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.SUBMIT_NOW);
        policy.onSubmitResult(63000, "not ready draft", true);
        policy.onSubmitResult(65500, "not ready draft", true);
        policy.onSubmitResult(68000, "not ready draft", true);
        expect(policy.observe(70500, true, "not ready draft", false, false, true, true),
                GeminiDraftSubmitPolicy.Action.HOLD_FAILED);

        System.out.println("GeminiDraftSubmitPolicy: settle, cooldown, refresh, recovery and NOT_READY isolation passed");
    }

    private static void expect(GeminiDraftSubmitPolicy.Action actual, GeminiDraftSubmitPolicy.Action expected) {
        if (actual != expected) {
            throw new AssertionError("expected " + expected + ", got " + actual);
        }
    }
}
