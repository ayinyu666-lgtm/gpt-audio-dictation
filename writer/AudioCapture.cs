// Build as x64 with .NET Framework csc.exe /target:winexe /codepage:65001. No audio endpoint
// or microphone fallback: only VAD\Process_Loopback with INCLUDE_TARGET_PROCESS_TREE.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

internal static class AudioCapture
{
    internal static readonly ManualResetEvent Stop = new ManualResetEvent(false);
    static readonly StreamWriter Status = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true };
    static volatile bool ready;
    static string failure;

    [STAThread]
    static int Main()
    {
        try
        {
            WatchInput();
            Application.EnableVisualStyles();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            Target selected;
            using (var picker = new Picker())
            {
                if (picker.ShowDialog() != DialogResult.OK || Stop.WaitOne(0))
                {
                    Status.WriteLine("CANCEL");
                    return 0;
                }
                selected = picker.Selected;
            }
            return Run(selected);
        }
        catch (Exception ex)
        {
            Stop.Set();
            try { Status.WriteLine("ERROR 录音助手启动失败（0x{0:X8}）", ex.HResult); }
            catch (IOException) { }
            return 1;
        }
    }

    internal static void WatchInput()
    {
        new Thread(delegate()
        {
            try { Console.OpenStandardInput().ReadByte(); }
            catch (IOException) { }
            finally { Stop.Set(); }
        }) { IsBackground = true }.Start();
    }

    internal static int Run(Target target)
    {
        // Keep the original process object open across activation and recording.
        // Never follow a restarted app or acquire a new target by PID.
        using (var process = target.Open())
        {
            if (process == null)
            {
                Status.WriteLine("ERROR 所选应用已退出或无法访问，请重新选择。");
                return 1;
            }
            var worker = new Thread(delegate()
            {
                try { Record(process, target); }
                catch (Exception ex)
                {
                    if (!Stop.WaitOne(0))
                        failure = String.Format("无法录制应用声音，请检查 Windows 音频服务（0x{0:X8}）。", ex.HResult);
                }
                finally { Stop.Set(); }
            }) { IsBackground = true };
            worker.SetApartmentState(ApartmentState.MTA);
            using (var menu = new ContextMenu())
            using (var tray = new NotifyIcon())
            using (var poll = new System.Windows.Forms.Timer { Interval = 100 })
            {
                menu.MenuItems.Add("停止录音", delegate { Stop.Set(); });
                tray.ContextMenu = menu;
                tray.Icon = SystemIcons.Information;
                tray.Text = "正在录制 " + target.Name.Substring(0, Math.Min(42, target.Name.Length)) + " · 右键停止";
                poll.Tick += delegate
                {
                    if (!Stop.WaitOne(0) && process.WaitOne(0))
                    {
                        failure = "所选应用已退出，录音已停止。";
                        Stop.Set();
                    }
                    if (Stop.WaitOne(0)) Application.ExitThread();
                    else if (ready && !tray.Visible) tray.Visible = true;
                };
                worker.Start();
                poll.Start();
                Application.Run();
                Stop.Set();
                // A closed or backpressured pipe must never keep capture alive.
                worker.Join(500);
            }
            if (failure != null) Status.WriteLine("ERROR " + failure);
            else if (!ready) Status.WriteLine("CANCEL");
            return failure == null ? 0 : 1;
        }
    }

    static bool Active(WaitHandle process)
    {
        if (Stop.WaitOne(0)) return false;
        if (!process.WaitOne(0)) return true;
        failure = "所选应用已退出，录音已停止。";
        Stop.Set();
        return false;
    }

    static void Record(WaitHandle process, Target target)
    {
        if (!Active(process)) return;
        var client = Activate(target.Id);
        if (client == null) return;
        ICapture capture = null;
        using (var samples = new AutoResetEvent(false))
        try
        {
            // Shared mode, automatic PCM conversion, event callback, loopback.
            var format = new Wave { Tag = 1, Channels = 1, Rate = 48000, BytesPerSecond = 96000, Align = 2, Bits = 16 };
            client.Initialize(0, 0x80060000u, 0, 0, ref format, IntPtr.Zero);
            client.SetEventHandle(samples.SafeWaitHandle.DangerousGetHandle());
            Guid iid = typeof(ICapture).GUID;
            client.GetService(ref iid, out capture);
            if (!Active(process)) return;
            var output = Console.OpenStandardOutput();
            var waits = new WaitHandle[] { Stop, samples };
            var pcm = new byte[9600];
            var silence = new byte[960];
            long sent = 0;
            client.Start();
            try
            {
                if (!Active(process)) return;
                Status.WriteLine("READY " + target.Name);
                ready = true;
                var clock = Stopwatch.StartNew();
                while (WaitHandle.WaitAny(waits, 20) != 0 && Active(process))
                {
                    uint next;
                    capture.GetNextPacketSize(out next);
                    while (next != 0 && Active(process))
                    {
                        IntPtr data;
                        uint frames, flags;
                        capture.GetBuffer(out data, out frames, out flags, IntPtr.Zero, IntPtr.Zero);
                        if (frames == 0) break;
                        int bytes = checked((int)frames * 2);
                        try
                        {
                            if (bytes > pcm.Length) pcm = new byte[bytes];
                            if ((flags & 2) != 0) Array.Clear(pcm, 0, bytes);
                            else Marshal.Copy(data, pcm, 0, bytes);
                        }
                        finally { capture.ReleaseBuffer(frames); }
                        if (!Active(process)) return;
                        output.Write(pcm, 0, bytes);
                        sent += frames;
                        capture.GetNextPacketSize(out next);
                    }
                    // Some drivers deliver no packets while playback is idle.
                    // Allow scheduling slack and never replay a long sleep as a burst.
                    long due = (clock.ElapsedMilliseconds - 50) * 48;
                    if (due - sent > 48000) sent = due - 480;
                    while (due - sent >= 480 && Active(process))
                    {
                        output.Write(silence, 0, silence.Length);
                        sent += 480;
                    }
                }
            }
            finally { client.Stop(); }
        }
        finally
        {
            if (capture != null) Marshal.ReleaseComObject(capture);
            Marshal.ReleaseComObject(client);
        }
    }

    static IAudioClient Activate(int pid)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS = { PROCESS_LOOPBACK, pid, INCLUDE_TREE }.
        var blob = new PropVariant { Type = 65, Size = 12, Data = Marshal.AllocHGlobal(12) };
        try
        {
            Marshal.Copy(new int[] { 1, pid, 0 }, 0, blob.Data, 3);
            var done = new Completion();
            var iid = typeof(IAudioClient).GUID;
            IOperation operation;
            ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", ref iid, ref blob, done, out operation);
            int result = WaitHandle.WaitAny(new WaitHandle[] { Stop, done.Signal }, 10000);
            GC.KeepAlive(operation);
            if (result == 0) return null;
            if (result == WaitHandle.WaitTimeout) throw new TimeoutException();
            Marshal.ThrowExceptionForHR(done.Result);
            return (IAudioClient)done.Client;
        }
        finally { Marshal.FreeHGlobal(blob.Data); }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropVariant { public long Type; public int Size; public IntPtr Data; }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    struct Wave
    {
        public ushort Tag, Channels;
        public uint Rate, BytesPerSecond;
        public ushort Align, Bits, Extra;
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void ActivateAudioInterfaceAsync(string device, ref Guid iid, ref PropVariant activation,
        ICompletion callback, out IOperation operation);

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        void Initialize(int mode, uint flags, long duration, long period, ref Wave format, IntPtr session);
        void GetBufferSize();
        void GetStreamLatency();
        void GetCurrentPadding();
        void IsFormatSupported();
        void GetMixFormat();
        void GetDevicePeriod();
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid iid, out ICapture capture);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ICapture
    {
        void GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr position, IntPtr timestamp);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IOperation
{
    void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object client);
}

[ComVisible(true), Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICompletion
{
    [PreserveSig] int ActivateCompleted(IOperation operation);
}

[ComVisible(true), Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAgileObject { }

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class Completion : ICompletion, IAgileObject
{
    internal readonly ManualResetEvent Signal = new ManualResetEvent(false);
    internal int Result;
    internal object Client;

    public int ActivateCompleted(IOperation operation)
    {
        try { operation.GetActivateResult(out Result, out Client); }
        catch (Exception ex) { Result = ex.HResult; }
        finally { Signal.Set(); }
        return 0;
    }
}

internal sealed class Target
{
    internal int Id, Parent;
    internal string Name;
    internal DateTime Created;
    internal bool Visible;

    public override string ToString()
    {
        return Name + "     ·     PID " + Id + (Visible ? "" : "     ·     后台");
    }

    sealed class ProcessWait : WaitHandle
    {
        internal ProcessWait(SafeWaitHandle handle) { SafeWaitHandle = handle; }
    }

    [DllImport("kernel32.dll")] static extern SafeWaitHandle OpenProcess(int access, bool inherit, int id);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(SafeWaitHandle handle,
        out long created, out long exited, out long kernel, out long user);

    internal WaitHandle Open()
    {
        // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION. Check creation time
        // and watch for exit on the same handle, without full process access.
        var handle = OpenProcess(0x101000, false, Id);
        long created, exited, kernel, user;
        if (!handle.IsInvalid && GetProcessTimes(handle, out created, out exited, out kernel, out user)
            && Created.ToFileTimeUtc() == created)
        {
            var process = new ProcessWait(handle);
            if (!process.WaitOne(0)) return process;
            process.Dispose();
            return null;
        }
        handle.Dispose();
        return null;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry
    {
        public int Size, Usage, Id;
        public IntPtr Heap;
        public int Module, Threads, Parent, Priority, Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe;
    }
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(int flags, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref Entry entry);
    delegate bool WindowVisitor(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);

    internal static List<Target> ListApps()
    {
        var visible = new HashSet<int>();
        EnumWindows(delegate(IntPtr window, IntPtr data)
        {
            int id;
            if (IsWindowVisible(window) && GetWindowThreadProcessId(window, out id) != 0) visible.Add(id);
            return true;
        }, IntPtr.Zero);
        var apps = new Dictionary<int, Target>();
        using (var self = Process.GetCurrentProcess())
        {
            int session = self.SessionId;
            var snapshot = CreateToolhelp32Snapshot(2, 0);
            if (snapshot == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception();
            try
            {
                var entry = new Entry { Size = Marshal.SizeOf(typeof(Entry)) };
                if (Process32First(snapshot, ref entry)) do
                {
                    if (entry.Id <= 4 || entry.Id == self.Id) continue;
                    try
                    {
                        using (var process = Process.GetProcessById(entry.Id))
                        {
                            if (process.SessionId != session) continue;
                            string name = process.ProcessName;
                            // Avoid selecting the Windows shell or other broad system hosts.
                            switch (name.ToLowerInvariant())
                            {
                                case "explorer": case "svchost": case "audiodg": case "winlogon":
                                case "csrss": case "dwm": case "sihost": case "runtimebroker":
                                case "applicationframehost": case "shellexperiencehost": continue;
                            }
                            if (!String.Equals(name + ".exe", entry.Exe, StringComparison.OrdinalIgnoreCase)) continue;
                            apps[entry.Id] = new Target {
                                Id = entry.Id, Parent = entry.Parent, Created = process.StartTime.ToUniversalTime(),
                                Name = name, Visible = visible.Contains(entry.Id)
                            };
                        }
                    }
                    catch (ArgumentException) { }
                    catch (InvalidOperationException) { }
                    catch (System.ComponentModel.Win32Exception) { }
                } while (Process32Next(snapshot, ref entry));
            }
            finally { CloseHandle(snapshot); }
        }
        // Only collapse same-executable descendants. Never climb to an arbitrary
        // launcher. Selecting Teams includes its WebView children via WASAPI.
        var roots = new HashSet<Target>();
        foreach (var app in apps.Values)
        {
            Target root = app, parent;
            while (apps.TryGetValue(root.Parent, out parent) && parent.Created < root.Created &&
                String.Equals(root.Name, parent.Name, StringComparison.OrdinalIgnoreCase))
                root = parent;
            root.Visible |= app.Visible;
            roots.Add(root);
        }
        return roots.OrderByDescending(t => t.Visible).ThenBy(t => t.Name).ThenBy(t => t.Id).ToList();
    }
}

internal sealed class Picker : Form
{
    readonly ListBox list = new ListBox { Dock = DockStyle.Fill, IntegralHeight = false, HorizontalScrollbar = true };
    readonly CheckBox background = new CheckBox { Text = "显示后台应用", AutoSize = true };
    readonly TextBox search = new TextBox { Dock = DockStyle.Fill, AccessibleName = "搜索应用名或 PID" };
    readonly Button start = new Button { Text = "确认音源", AutoSize = true, Enabled = false };
    List<Target> apps = new List<Target>();
    internal Target Selected { get; private set; }

    internal Picker()
    {
        Text = "选择要录制声音的应用";
        Font = new Font("Microsoft YaHei UI", 10);
        AutoScaleMode = AutoScaleMode.Font;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(520, 425);
        MinimumSize = new Size(480, 390);
        MaximizeBox = false;
        var panel = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(12), ColumnCount = 1, RowCount = 5 };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (int i = 0; i < 5; i++)
            panel.RowStyles.Add(new RowStyle(i == 2 ? SizeType.Percent : SizeType.AutoSize, 100));
        panel.Controls.Add(new Label {
            AutoSize = true, Text = "录制所选应用及其子进程播放的声音，不采集麦克风。\n同一应用的其他窗口和标签页也可能被录入。"
        }, 0, 0);
        var filter = new TableLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, ColumnCount = 2, Margin = Padding.Empty };
        filter.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        filter.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        filter.Controls.Add(new Label { Text = "搜索", Anchor = AnchorStyles.Left, AutoSize = true }, 0, 0);
        filter.Controls.Add(search, 1, 0);
        panel.Controls.Add(filter, 0, 1);
        panel.Controls.Add(list, 0, 2);
        panel.Controls.Add(background, 0, 3);
        var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
        var cancel = new Button { Text = "取消", AutoSize = true, DialogResult = DialogResult.Cancel };
        var refresh = new Button { Text = "刷新", AutoSize = true };
        buttons.Controls.AddRange(new Control[] { start, cancel, refresh });
        panel.Controls.Add(buttons, 0, 4);
        Controls.Add(panel);
        CancelButton = cancel;
        list.SelectedIndexChanged += delegate { start.Enabled = list.SelectedIndex >= 0; };
        start.Click += delegate
        {
            Selected = list.SelectedItem as Target;
            if (Selected != null) DialogResult = DialogResult.OK;
        };
        search.TextChanged += delegate { Filter(); };
        background.CheckedChanged += delegate { Filter(); };
        refresh.Click += delegate { Reload(); };
        Shown += delegate { Activate(); search.Focus(); Reload(); };
        var poll = new System.Windows.Forms.Timer { Interval = 100 };
        poll.Tick += delegate { if (AudioCapture.Stop.WaitOne(0)) DialogResult = DialogResult.Cancel; };
        Disposed += delegate { poll.Dispose(); };
        poll.Start();
    }

    void Reload()
    {
        apps = Target.ListApps();
        Filter();
    }

    void Filter()
    {
        list.BeginUpdate();
        list.Items.Clear();
        foreach (var app in apps)
            if ((background.Checked || app.Visible) && app.ToString().IndexOf(search.Text.Trim(), StringComparison.OrdinalIgnoreCase) >= 0)
                list.Items.Add(app);
        list.SelectedIndex = -1;
        start.Enabled = false;
        list.EndUpdate();
    }
}
