package org.gptdictation.assistant;

import java.io.File;
import java.nio.file.Files;

/** Host test for bounding diagnostic JSONL retention without accumulating hundreds of megabytes. */
public final class DiagnosticsPruneTest {
    private static void check(boolean ok, String why) { if (!ok) throw new AssertionError(why); }

    public static void main(String[] args) throws Exception {
        File dir = Files.createTempDirectory("gad-diag-prune").toFile();
        try {
            for (int i = 1; i <= 15; i++) {
                File f = new File(dir, String.format("diag-%02d.jsonl", i));
                check(f.createNewFile(), "create fixture " + i);
                check(f.setLastModified(1_000_000L + i * 1000L), "set mtime " + i);
            }
            File unrelated = new File(dir, "keep-me.txt");
            check(unrelated.createNewFile(), "create unrelated file");

            DiagnosticLogFiles.pruneOldFiles(dir, 11);

            check(unrelated.exists(), "unrelated files must never be deleted");
            for (int i = 1; i <= 4; i++) {
                check(!new File(dir, String.format("diag-%02d.jsonl", i)).exists(),
                        "oldest jsonl file should be pruned: " + i);
            }
            for (int i = 5; i <= 15; i++) {
                check(new File(dir, String.format("diag-%02d.jsonl", i)).exists(),
                        "newest 11 jsonl files must remain: " + i);
            }
            System.out.println("DiagnosticsPruneTest: old diagnostic jsonl pruning passed");
        } finally {
            File[] left = dir.listFiles();
            if (left != null) for (File f : left) f.delete();
            dir.delete();
        }
    }
}
