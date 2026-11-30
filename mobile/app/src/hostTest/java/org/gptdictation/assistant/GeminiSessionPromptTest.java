package org.gptdictation.assistant;

public final class GeminiSessionPromptTest {
    public static void main(String[] args) {
        if (DictationProvider.fromSetting(null) != DictationProvider.CHATGPT
                || DictationProvider.fromSetting("unknown") != DictationProvider.CHATGPT
                || DictationProvider.fromSetting("gemini") != DictationProvider.GEMINI) {
            throw new AssertionError("Provider preference must preserve the ChatGPT default");
        }
        DictationProvider gemini = DictationProvider.GEMINI;
        if (!gemini.matchesWindowPackage("com.google.android.googlequicksearchbox")
                || gemini.matchesWindowPackage(gemini.launchPackage)
                || gemini.matchesWindowPackage("com.openai.chatgpt")) {
            throw new AssertionError("Gemini launcher and surface are separate Android packages");
        }
        if (GeminiSessionPrompt.Language.fromSetting(null) != GeminiSessionPrompt.Language.CHINESE
                || GeminiSessionPrompt.Language.fromSetting("unknown") != GeminiSessionPrompt.Language.CHINESE) {
            throw new AssertionError("Default Gemini output must be Chinese");
        }
        for (GeminiSessionPrompt.Language language : GeminiSessionPrompt.Language.values()) {
            if (GeminiSessionPrompt.Language.fromSetting(language.setting) != language) {
                throw new AssertionError("Gemini output language setting did not round trip");
            }
            String message = GeminiSessionPrompt.message(0, language);
            if (!message.startsWith(SessionNaming.message(0) + "\n")
                    || !message.contains("默认用" + language.displayName + "输出逐段翻译")
                    || !message.contains("简短参考答案")
                    || !message.contains("交互演示或 Canvas")
                    || !message.contains("段间留一空行")
                    || !message.contains("每条回复最多三处加粗")
                    || !message.contains("自问自答")
                    || !message.endsWith("等待第一段录音。")) {
                throw new AssertionError("Gemini initialization rules are incomplete");
            }
        }
    }
}
