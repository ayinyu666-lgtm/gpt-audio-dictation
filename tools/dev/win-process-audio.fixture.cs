// Compiled only by win-process-audio.test.mjs using /main:Fixture. No PID input:
// this harness can select only a process it created itself.
using System;
using System.Diagnostics;
using System.IO;
using System.Media;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class Fixture
{
    static Process Launch(string args)
    {
        return Process.Start(new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, args) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
        });
    }

    static int Tone(int hz, string signal)
    {
        const int rate = 48000;
        using (var wav = new MemoryStream())
        using (var writer = new BinaryWriter(wav))
        {
            writer.Write(0x46464952); writer.Write(36 + rate * 2); writer.Write(0x45564157);
            writer.Write(0x20746d66); writer.Write(16); writer.Write((short)1);
            writer.Write((short)1); writer.Write(rate); writer.Write(rate * 2);
            writer.Write((short)2); writer.Write((short)16);
            writer.Write(0x61746164); writer.Write(rate * 2);
            for (int i = 0; i < rate; i++)
                writer.Write((short)(240 * Math.Sin(2 * Math.PI * hz * i / rate)));
            wav.Position = 0;
            using (var player = new SoundPlayer(wav))
            {
                player.Load();
                player.PlayLooping();
                using (var started = EventWaitHandle.OpenExisting(signal)) started.Set();
                Console.OpenStandardInput().ReadByte();
                player.Stop();
            }
        }
        return 0;
    }

    static void End(Process child)
    {
        if (!child.HasExited) child.StandardInput.Close();
        if (!child.WaitForExit(1500)) child.Kill();
        child.Dispose();
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args[0] == "tone") return Tone(Int32.Parse(args[1]), args[2]);
        if (args[0] == "tree")
        {
            var child = Launch("tone 600 " + args[1]);
            try { Console.OpenStandardInput().ReadByte(); }
            finally { End(child); }
            return 0;
        }
        Application.EnableVisualStyles();
        AudioCapture.WatchInput();
        if (args[0] == "stale")
        {
            using (var self = Process.GetCurrentProcess())
                return AudioCapture.Run(new Target {
                    Id = self.Id, Name = self.ProcessName, Created = self.StartTime.ToUniversalTime().AddSeconds(-1)
                });
        }
        string id = Guid.NewGuid().ToString("N");
        using (var a = new EventWaitHandle(false, EventResetMode.ManualReset, id + "a"))
        using (var b = new EventWaitHandle(false, EventResetMode.ManualReset, id + "b"))
            return Compare(args[0], id, a, b);
    }

    static int Compare(string mode, string id, WaitHandle a, WaitHandle b)
    {
        var first = Launch("tree " + id + "a");
        var second = Launch("tone 1400 " + id + "b");
        try
        {
            if (!a.WaitOne(4000) || !b.WaitOne(4000)) throw new TimeoutException("Tone startup");
            var app = mode == "reverse" ? second : first;
            var target = new Target { Id = app.Id, Name = app.ProcessName, Created = app.StartTime.ToUniversalTime() };
            if (mode == "exit")
                new Thread(delegate() { Thread.Sleep(1800); if (!app.HasExited) app.StandardInput.Close(); })
                    { IsBackground = true }.Start();
            return AudioCapture.Run(target);
        }
        finally { End(first); End(second); }
    }
}
