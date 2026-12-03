package org.gptdictation.assistant;

import java.io.File;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/** Pure retention helper so JSONL diagnostic pruning stays testable on the host JVM. */
final class DiagnosticLogFiles {
    private DiagnosticLogFiles() { }

    static void pruneOldFiles(File dir, int maxKeep) {
        if (dir == null || !dir.isDirectory() || maxKeep < 0) return;
        File[] raw = dir.listFiles();
        if (raw == null || raw.length <= maxKeep) return;
        List<File> files = new ArrayList<>();
        for (File f : raw) {
            if (f != null && f.isFile() && f.getName().startsWith("diag-") && f.getName().endsWith(".jsonl")) {
                files.add(f);
            }
        }
        if (files.size() <= maxKeep) return;
        files.sort(Comparator.comparingLong(File::lastModified).thenComparing(File::getName));
        int toDelete = files.size() - maxKeep;
        for (int i = 0; i < toDelete; i++) {
            //noinspection ResultOfMethodCallIgnored
            files.get(i).delete();
        }
    }
}
