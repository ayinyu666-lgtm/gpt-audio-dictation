package org.gptdictation.assistant;

import android.graphics.Rect;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayDeque;

/** Reads the native Gemini chat composer hosted by the Google app. */
final class GeminiAccessibility {
    static final String ACTIVITY_CLASS =
            "com.google.android.apps.search.assistant.surfaces.voice.robin.main.MainActivity";
    private static final String ID_PREFIX = "com.google.android.googlequicksearchbox:id/";
    private static final String MAIN = ID_PREFIX + "assistant_robin_main_activity";
    private static final String CONVERSATION = ID_PREFIX + "assistant_robin_conversation_container";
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

    private enum Control { NONE, MIC, RECORD_SEND }

    static final class Snapshot {
        boolean activityTree, surface, incomplete, ambiguous, newConversation, existingConversation;
        AccessibilityNodeInfo composer, mic, recordingSend, recordingStop, textSend;
        private AccessibilityNodeInfo micOwner, recordingSendOwner;
        String draftText;
        Rect waveform;
        int nodesRead;
        String resourceIds;

        boolean isRecording() {
            return surface && !ambiguous && !incomplete && mic == null
                    && recordingStop != null && recordingSend != null;
        }
    }

    private static final class Visit {
        final AccessibilityNodeInfo node;
        final boolean inMain;
        final Control control;
        final AccessibilityNodeInfo controlOwner;

        Visit(AccessibilityNodeInfo node, boolean inMain, Control control, AccessibilityNodeInfo controlOwner) {
            this.node = node;
            this.inMain = inMain;
            this.control = control;
            this.controlOwner = controlOwner;
        }
    }

    private GeminiAccessibility() { }

    static boolean isConversationActivity(CharSequence packageName, CharSequence className) {
        return DictationProvider.GEMINI.matchesWindowPackage(packageName)
                && className != null && ACTIVITY_CLASS.contentEquals(className);
    }

    static boolean isGestureControlContainer(AccessibilityNodeInfo node) {
        String id = resourceId(node);
        return TEXT_SEND.equals(id) || MIC.equals(id) || RECORD_SEND.equals(id);
    }

    static Snapshot scan(AccessibilityNodeInfo root) {
        return scan(root, false);
    }

    static Snapshot scan(AccessibilityNodeInfo root, boolean traceResources) {
        Snapshot result = new Snapshot();
        if (root == null || !DictationProvider.GEMINI.matchesWindowPackage(root.getPackageName())) return result;
        StringBuilder ids = traceResources ? new StringBuilder() : null;
        ArrayDeque<Visit> queue = new ArrayDeque<>();
        queue.add(new Visit(root, false, Control.NONE, null));
        int count = 0;
        while (!queue.isEmpty()) {
            if (++count > MAX_NODES) {
                result.incomplete = true;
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
            Control control = visit.control;
            AccessibilityNodeInfo owner = visit.controlOwner;
            if (MIC.equals(id)) {
                control = Control.MIC;
                owner = node;
            } else if (RECORD_SEND.equals(id)) {
                control = Control.RECORD_SEND;
                owner = node;
            }
            if (inMain) result.activityTree = true;
            if (CONVERSATION.equals(id)) result.surface = true;
            if (ZERO_STATE.equals(id) && node.isVisibleToUser()) result.newConversation = true;
            if ((USER_MESSAGE.equals(id) || RESPONSE.equals(id)) && node.isVisibleToUser()) {
                result.existingConversation = true;
            }
            readComposerNode(result, node, id, control, owner);
            for (int i = 0; i < node.getChildCount(); i++) {
                AccessibilityNodeInfo child = node.getChild(i);
                if (child == null) {
                    result.incomplete = true;
                } else {
                    queue.addLast(new Visit(child, inMain, control, owner));
                }
            }
        }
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

    private static boolean isBareGeminiId(String id) {
        return id != null && id.startsWith("assistant_") && id.indexOf(':') < 0;
    }

    private static void readComposerNode(Snapshot result, AccessibilityNodeInfo node, String id,
                                         Control control, AccessibilityNodeInfo owner) {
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
            if (result.textSend == null) result.textSend = node;
            else result.ambiguous = true;
        }
        if (control == Control.NONE || owner == null || !node.isEnabled()
                || (!node.isVisibleToUser() && !owner.isVisibleToUser())) return;
        CharSequence label = node.getContentDescription();
        boolean directClick = node.isClickable() && node.isVisibleToUser();
        AccessibilityNodeInfo target = directClick ? node : owner;
        switch (control) {
            case MIC:
                if (labeled(label, "麦克风", "Microphone")) {
                    if (result.micOwner != null && !result.micOwner.equals(owner)) result.ambiguous = true;
                    else if (result.mic == null || (directClick && !result.mic.isClickable())) result.mic = target;
                    result.micOwner = owner;
                }
                break;
            case RECORD_SEND:
                if (labeled(label, "发送", "Send")) {
                    if (result.recordingSendOwner != null && !result.recordingSendOwner.equals(owner)) result.ambiguous = true;
                    else if (result.recordingSend == null || (directClick && !result.recordingSend.isClickable())) result.recordingSend = target;
                    result.recordingSendOwner = owner;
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
