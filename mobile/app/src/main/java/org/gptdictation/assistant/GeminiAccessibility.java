package org.gptdictation.assistant;

import android.graphics.Point;
import android.graphics.Rect;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayDeque;
import java.util.ArrayList;

/** Reads the native Gemini chat composer hosted by the Google app. */
final class GeminiAccessibility {
    static final String ACTIVITY_CLASS =
            "com.google.android.apps.search.assistant.surfaces.voice.robin.main.MainActivity";
    private static final String ID_PREFIX = "com.google.android.googlequicksearchbox:id/";
    private static final String MAIN = ID_PREFIX + "assistant_robin_main_activity";
    private static final String CONVERSATION = ID_PREFIX + "assistant_robin_conversation_container";
    private static final String COMPOSE_TOOLBAR = ID_PREFIX + "assistant_robin_chat_compose_toolbar";
    private static final String ZERO_STATE = ID_PREFIX + "assistant_zero_state_simplified_container";
    private static final String USER_MESSAGE = ID_PREFIX + "assistant_robin_user_message_container";
    private static final String RESPONSE = ID_PREFIX + "assistant_robin_message_content";
    private static final String COMPOSER = ID_PREFIX + "assistant_robin_input_collapsed_text_half_sheet";
    private static final String MIC = ID_PREFIX + "assistant_robin_chat_input_mic_btn_compose";
    private static final String WAVE = ID_PREFIX + "assistant_robin_input_collapsed_voice_wave_view";
    private static final String STOP = ID_PREFIX + "assistant_robin_chat_stop_listening_btn_compose";
    private static final String RECORD_SEND = ID_PREFIX + "assistant_robin_input_manual_endpointing_send_button_compose";
    private static final String TEXT_SEND = ID_PREFIX + "assistant_robin_input_send_button_compose";
    private static final int MAX_NODES = 5000;

    private enum Control { NONE, MIC, RECORD_SEND, TEXT_SEND }
    enum Action { MIC, RECORD_SEND, TEXT_SEND }

    static final class Snapshot {
        boolean activityTree, surface, incomplete, ambiguous, newConversation, existingConversation;
        AccessibilityNodeInfo composer, mic, recordingSend, recordingStop, textSend;
        private AccessibilityNodeInfo micOwner, recordingSendOwner, textSendOwner, micLabel, recordingSendLabel;
        private final ArrayList<AccessibilityNodeInfo> gestureControls = new ArrayList<>();
        String draftText;
        Rect waveform;
        int nodesRead;
        String resourceIds;

        boolean isRecording() {
            return surface && !ambiguous && !incomplete && mic == null
                    && recordingStop != null && recordingSend != null;
        }

        boolean hasGhostRecordSendOnly() {
            return surface && !ambiguous && !incomplete && composer != null && draftText == null
                    && mic != null && mic.isClickable() && recordingStop == null && waveform == null
                    && textSend == null && recordingSend != null;
        }
    }

    private static final class Visit {
        final AccessibilityNodeInfo node;
        final boolean inMain;
        final boolean inComposerArea;
        final Control control;
        final AccessibilityNodeInfo controlOwner;
        final AccessibilityNodeInfo clickableAncestor;

        Visit(AccessibilityNodeInfo node, boolean inMain, boolean inComposerArea,
              Control control, AccessibilityNodeInfo controlOwner, AccessibilityNodeInfo clickableAncestor) {
            this.node = node;
            this.inMain = inMain;
            this.inComposerArea = inComposerArea;
            this.control = control;
            this.controlOwner = controlOwner;
            this.clickableAncestor = clickableAncestor;
        }
    }

    private GeminiAccessibility() { }

    static boolean isConversationActivity(CharSequence packageName, CharSequence className) {
        return DictationProvider.GEMINI.matchesWindowPackage(packageName)
                && className != null && ACTIVITY_CLASS.contentEquals(className);
    }

    static Snapshot scan(AccessibilityNodeInfo root) {
        return scan(root, false);
    }

    static Snapshot scan(AccessibilityNodeInfo root, boolean traceResources) {
        Snapshot result = new Snapshot();
        if (root == null || !DictationProvider.GEMINI.matchesWindowPackage(root.getPackageName())) return result;
        StringBuilder ids = traceResources ? new StringBuilder() : null;
        ArrayDeque<Visit> queue = new ArrayDeque<>();
        queue.add(new Visit(root, false, false, Control.NONE, null, null));
        int count = 0;
        int nullChildren = 0;
        boolean criticalIncomplete = false;
        while (!queue.isEmpty()) {
            if (++count > MAX_NODES) {
                criticalIncomplete = true;
                break;
            }
            Visit visit = queue.removeFirst();
            AccessibilityNodeInfo node = visit.node;
            if (!DictationProvider.GEMINI.matchesWindowPackage(node.getPackageName())) continue;
            String rawId = node.getViewIdResourceName();
            String id = !isBareGeminiId(rawId) ? rawId : ID_PREFIX + rawId;
            result.nodesRead++;
            if (ids != null && ids.length() < 1800 && rawId != null
                    && rawId.length() < 180 && rawId.matches("[A-Za-z0-9_:/.$-]+")) {
                if (ids.length() > 0) ids.append(',');
                ids.append(rawId);
            }
            boolean inMain = visit.inMain || MAIN.equals(id);
            boolean inComposerArea = visit.inComposerArea
                    || COMPOSE_TOOLBAR.equals(id) || COMPOSER.equals(id)
                    || MIC.equals(id) || STOP.equals(id)
                    || RECORD_SEND.equals(id) || TEXT_SEND.equals(id) || WAVE.equals(id);
            Control control = visit.control;
            AccessibilityNodeInfo owner = visit.controlOwner;
            AccessibilityNodeInfo clickableAncestor = visit.clickableAncestor;
            if (MIC.equals(id)) {
                control = Control.MIC;
                owner = node;
                clickableAncestor = null;
            } else if (RECORD_SEND.equals(id)) {
                control = Control.RECORD_SEND;
                owner = node;
                clickableAncestor = null;
            } else if (TEXT_SEND.equals(id)) {
                control = Control.TEXT_SEND;
                owner = node;
                clickableAncestor = null;
            }
            if (control != Control.NONE && node.isClickable() && node.isVisibleToUser() && node.isEnabled()) {
                clickableAncestor = node;
            }
            if (inMain) result.activityTree = true;
            if (CONVERSATION.equals(id)) result.surface = true;
            if (ZERO_STATE.equals(id) && node.isVisibleToUser()) result.newConversation = true;
            if ((USER_MESSAGE.equals(id) || RESPONSE.equals(id)) && node.isVisibleToUser()) {
                result.existingConversation = true;
            }
            if (MIC.equals(id) || STOP.equals(id) || RECORD_SEND.equals(id) || TEXT_SEND.equals(id)) {
                result.gestureControls.add(node);
            }
            readComposerNode(result, node, id, control, owner, clickableAncestor);
            for (int i = 0; i < node.getChildCount(); i++) {
                AccessibilityNodeInfo child = node.getChild(i);
                if (child == null) {
                    nullChildren++;
                    if (visit.node == root || inComposerArea || control != Control.NONE) {
                        criticalIncomplete = true;
                    }
                } else {
                    queue.addLast(new Visit(child, inMain, inComposerArea, control, owner, clickableAncestor));
                }
            }
        }
        boolean anyBottomControl = result.composer != null || result.mic != null || result.textSend != null
                || result.recordingStop != null || result.recordingSend != null;
        result.incomplete = criticalIncomplete || (nullChildren > 0 && !anyBottomControl);
        // Android may omit non-interactive wrapper nodes from a service tree. Two
        // Gemini-only composer controls together with a surviving surface marker
        // also identify it. While listening, the three native recording roles suffice.
        result.surface = (result.activityTree && result.surface)
                || ((result.activityTree || result.surface || result.newConversation)
                    && result.composer != null && (result.mic != null || result.textSend != null))
                || (result.recordingStop != null && result.recordingSend != null && result.waveform != null);
        if (result.existingConversation) result.newConversation = false;
        if (ids != null) result.resourceIds = ids.toString();
        return result;
    }

    private static String resourceId(AccessibilityNodeInfo node) {
        String id = node.getViewIdResourceName();
        return isBareGeminiId(id) ? ID_PREFIX + id : id;
    }

    /** Fixed diagnostic roles reveal no composer text or arbitrary resource identifiers. */
    static String diagnosticRole(String rawId) {
        String id = isBareGeminiId(rawId) ? ID_PREFIX + rawId : rawId;
        if (MIC.equals(id)) return "gemini_mic";
        if (STOP.equals(id)) return "gemini_stop_listening";
        if (RECORD_SEND.equals(id)) return "gemini_recording_send";
        if (TEXT_SEND.equals(id)) return "gemini_text_send";
        if (COMPOSER.equals(id)) return "gemini_composer";
        if (WAVE.equals(id)) return "gemini_waveform";
        return "";
    }

    private static boolean isBareGeminiId(String id) {
        return id != null && id.startsWith("assistant_") && id.indexOf(':') < 0;
    }

    /** Refreshes and verifies the native role immediately before any click. */
    static boolean actionReady(AccessibilityNodeInfo target, Snapshot snapshot, Action action) {
        return actionReady(target, snapshot, action, false);
    }

    static boolean actionReady(AccessibilityNodeInfo target, Snapshot snapshot, Action action,
                               boolean allowGhostDirectMicClick) {
        if (target == null || snapshot == null || !snapshot.surface || snapshot.incomplete
                || snapshot.ambiguous) return false;
        AccessibilityNodeInfo selected;
        AccessibilityNodeInfo owner;
        AccessibilityNodeInfo labelNode = null;
        String expectedId;
        switch (action) {
            case MIC:
                if (snapshot.draftText != null || snapshot.recordingStop != null) return false;
                if (snapshot.recordingSend != null
                        && !(allowGhostDirectMicClick && target.isClickable() && snapshot.hasGhostRecordSendOnly())) {
                    return false;
                }
                selected = snapshot.mic;
                owner = snapshot.micOwner;
                labelNode = snapshot.micLabel;
                expectedId = MIC;
                break;
            case RECORD_SEND:
                if (!snapshot.isRecording()) return false;
                selected = snapshot.recordingSend;
                owner = snapshot.recordingSendOwner;
                labelNode = snapshot.recordingSendLabel;
                expectedId = RECORD_SEND;
                break;
            case TEXT_SEND:
                if (snapshot.recordingStop != null || snapshot.recordingSend != null) return false;
                selected = snapshot.textSend;
                owner = snapshot.textSendOwner != null ? snapshot.textSendOwner : selected;
                expectedId = TEXT_SEND;
                break;
            default:
                return false;
        }
        if (!target.equals(selected) || owner == null || target.getWindowId() != owner.getWindowId()
                || !target.refresh()
                || !DictationProvider.GEMINI.matchesWindowPackage(target.getPackageName())
                || !target.isVisibleToUser() || !target.isEnabled()) return false;
        Rect targetBounds = new Rect();
        target.getBoundsInScreen(targetBounds);
        if (targetBounds.isEmpty()) return false;
        if (target.equals(owner)) return expectedId.equals(resourceId(target));
        if (!owner.refresh() || !owner.isVisibleToUser() || !expectedId.equals(resourceId(owner))) return false;
        if (action == Action.TEXT_SEND) return true;
        AccessibilityNodeInfo descSource = labelNode != null ? labelNode : target;
        if (descSource != target && (!descSource.refresh() || !descSource.isVisibleToUser())) return false;
        CharSequence label = descSource.getContentDescription();
        return action == Action.MIC ? labeled(label, "麦克风", "Microphone")
                : labeled(label, "发送", "Send");
    }

    /** Returns a tap point only when the selected container has an unobstructed center. */
    static Point gesturePoint(AccessibilityNodeInfo target, Snapshot snapshot, Action action) {
        if (!actionReady(target, snapshot, action)) return null;
        AccessibilityNodeInfo owner = action == Action.MIC ? snapshot.micOwner
                : action == Action.RECORD_SEND ? snapshot.recordingSendOwner
                : (snapshot.textSendOwner != null ? snapshot.textSendOwner : snapshot.textSend);
        if (!target.equals(owner)) return null;
        String expectedId = resourceId(target);
        Rect bounds = new Rect();
        target.getBoundsInScreen(bounds);
        Point point = new Point(bounds.centerX(), bounds.centerY());
        Rect competing = new Rect();
        for (AccessibilityNodeInfo other : snapshot.gestureControls) {
            if (other.equals(target) || other.getWindowId() != target.getWindowId()) continue;
            // A disappearing node may still occupy this point while Gemini animates it out.
            other.getBoundsInScreen(competing);
            if (other.isVisibleToUser() && other.isEnabled()
                    && (competing.isEmpty() || competing.contains(point.x, point.y))) {
                return null;
            }
            if (other.refresh() && other.isVisibleToUser() && other.isEnabled()) {
                other.getBoundsInScreen(competing);
                if (competing.isEmpty() || competing.contains(point.x, point.y)) return null;
            }
        }
        // No other accessibility call may leave us using geometry that has since moved.
        if (!target.refresh() || !target.isVisibleToUser() || !target.isEnabled()
                || !expectedId.equals(resourceId(target))) return null;
        target.getBoundsInScreen(competing);
        return bounds.equals(competing) ? point : null;
    }

    private static void readComposerNode(Snapshot result, AccessibilityNodeInfo node, String id,
                                         Control control, AccessibilityNodeInfo owner,
                                         AccessibilityNodeInfo clickableAncestor) {
        if (COMPOSER.equals(id) && node.isVisibleToUser() && node.isEditable()) {
            if (result.composer == null) {
                result.composer = node;
                result.draftText = composerDraft(node);
            } else {
                result.ambiguous = true;
            }
        }
        if (WAVE.equals(id)) {
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            if (node.isVisibleToUser() && !bounds.isEmpty()) {
                if (result.waveform == null) result.waveform = bounds;
                else result.ambiguous = true;
            }
        }
        if (STOP.equals(id) && node.isVisibleToUser()) {
            if (result.recordingStop == null) result.recordingStop = node;
            else result.ambiguous = true;
        }
        if (TEXT_SEND.equals(id) && node.isVisibleToUser() && node.isEnabled()) {
            if (result.textSendOwner == null) {
                result.textSendOwner = node;
                if (result.textSend == null) result.textSend = node;
            } else if (!result.textSendOwner.equals(node)) {
                result.ambiguous = true;
            }
        }
        if (control == Control.NONE || owner == null || !node.isEnabled()
                || (!node.isVisibleToUser() && !owner.isVisibleToUser())) return;
        CharSequence label = node.getContentDescription();
        boolean directClick = node.isClickable() && node.isVisibleToUser();
        AccessibilityNodeInfo target = directClick ? node : (clickableAncestor != null ? clickableAncestor : owner);
        switch (control) {
            case MIC:
                if (labeled(label, "麦克风", "Microphone")) {
                    if (result.micOwner != null && !result.micOwner.equals(owner)) result.ambiguous = true;
                    else if (result.mic == null || (target.isClickable() && !result.mic.isClickable())) {
                        result.mic = target;
                        result.micLabel = node;
                    }
                    result.micOwner = owner;
                }
                break;
            case RECORD_SEND:
                if (labeled(label, "发送", "Send")) {
                    if (result.recordingSendOwner != null && !result.recordingSendOwner.equals(owner)) result.ambiguous = true;
                    else if (result.recordingSend == null || (target.isClickable() && !result.recordingSend.isClickable())) {
                        result.recordingSend = target;
                        result.recordingSendLabel = node;
                    }
                    result.recordingSendOwner = owner;
                }
                break;
            case TEXT_SEND:
                if (directClick && (result.textSendOwner == null || result.textSendOwner.equals(owner))) {
                    result.textSendOwner = owner;
                    if (result.textSend == null || !result.textSend.isClickable()) {
                        result.textSend = node;
                    }
                }
                break;
            default:
                break;
        }
    }

    private static String composerDraft(AccessibilityNodeInfo node) {
        if (node.isShowingHintText()) return null;
        CharSequence text = node.getText();
        if (text == null || text.toString().trim().isEmpty()) return null;
        return text.toString();
    }

    private static boolean labeled(CharSequence label, String chinese, String english) {
        return label != null && (chinese.contentEquals(label) || english.contentEquals(label));
    }
}
