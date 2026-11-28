package org.gptdictation.assistant;

enum DictationProvider {
    CHATGPT("chatgpt", "ChatGPT", "com.openai.chatgpt", "com.openai.chatgpt"),
    GEMINI("gemini", "Gemini", "com.google.android.apps.bard", "com.google.android.googlequicksearchbox");

    static final String PREF_PROVIDER = "provider";

    final String setting;
    final String displayName;
    final String launchPackage;
    final String windowPackage;

    DictationProvider(String setting, String displayName, String launchPackage, String windowPackage) {
        this.setting = setting;
        this.displayName = displayName;
        this.launchPackage = launchPackage;
        this.windowPackage = windowPackage;
    }

    static DictationProvider fromSetting(String setting) {
        return GEMINI.setting.equals(setting) ? GEMINI : CHATGPT;
    }

    boolean matchesWindowPackage(CharSequence packageName) {
        return packageName != null && windowPackage.contentEquals(packageName);
    }
}
