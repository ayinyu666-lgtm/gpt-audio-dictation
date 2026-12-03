package org.gptdictation.assistant;

public final class RecordingFlowPolicyTest {
    private static void check(boolean ok, String why) { if (!ok) throw new AssertionError(why); }
    public static void main(String[] args) {
        check(!RecordingFlowPolicy.actionReady(false, true, true), "disabled waits");
        check(!RecordingFlowPolicy.actionReady(true, false, true), "invisible waits");
        check(!RecordingFlowPolicy.actionReady(true, true, false), "empty bounds wait");
        check(RecordingFlowPolicy.actionReady(true, true, true), "ready can attempt once");
        check(RecordingFlowPolicy.visualPauseFeasible(60000, 1000, 2400), "60s learns references and waits a pause");
        check(!RecordingFlowPolicy.visualPauseFeasible(10000, 1000, 2400), "10s cannot learn then wait");
        check(!RecordingFlowPolicy.visualPauseFeasible(15000, 1000, 9000), "long pause needs a longer cap");
        check(!RecordingFlowPolicy.visualPauseFeasible(60000, 0, 2400), "missing cadence is not feasible");
        check(!RecordingFlowPolicy.visualPauseFeasible(0, 1000, 2400), "missing maximum is not feasible");
        check(RecordingFlowPolicy.postNamingSettleComplete(1000, 0), "no pending naming settle passes immediately");
        check(!RecordingFlowPolicy.postNamingSettleComplete(1500, 1000), "500ms after naming still settles");
        check(RecordingFlowPolicy.postNamingSettleComplete(2200, 1000), "1200ms after naming completes settle");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3000, 1000, 0, true, false, false, false),
                "retry waits full 2500ms after previous tap");
        check(RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 0, true, false, false, false),
                "idle ChatGPT screen after 2500ms allows retry");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 3, true, false, false, false),
                "retry budget exhausted after 3 tries");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 0, true, true, false, false),
                "recording controls present blocks retry");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 0, true, false, true, false),
                "send button visible blocks retry");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 0, true, false, false, true),
                "draft text blocks retry");
        check(!RecordingFlowPolicy.shouldRetryChatGptRecordStart(3500, 1000, 0, false, false, false, false),
                "missing voice button blocks retry");
        System.out.println("RecordingFlowPolicy: button readiness and pause feasibility passed");
    }
}
