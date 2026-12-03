using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace VPNSoft;

internal static class WindowsService
{
    internal const string Name = "VPNSoftJourney";
    internal static readonly string InstallRoot = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "VPNSoft");
    private const uint OwnProcess = 0x10;
    private const uint Stopped = 1, StartPending = 2, StopPending = 3, Running = 4;
    private static CancellationTokenSource? shutdown;
    private static IntPtr statusHandle;
    private static readonly ServiceMainCallback ServiceEntry = ServiceMain;
    private static readonly ServiceControlCallback ControlEntry = Control;

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate void ServiceMainCallback(uint count, IntPtr args);
    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate uint ServiceControlCallback(uint control, uint eventType, IntPtr eventData, IntPtr context);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry
    {
        public string? Name;
        public ServiceMainCallback? Main;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Status
    {
        public uint Type, State, Accepted, Error, SpecificError, CheckPoint, WaitHint;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StartServiceCtrlDispatcher([In] Entry[] table);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr RegisterServiceCtrlHandlerEx(string name, ServiceControlCallback callback, IntPtr context);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetServiceStatus(IntPtr handle, ref Status status);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManager(string? machine, string? database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenService(IntPtr manager, string name, uint access);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatus(IntPtr handle, out Status status);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr handle);

    internal static void Run()
    {
        if (!StartServiceCtrlDispatcher([new Entry { Name = Name, Main = ServiceEntry }, new Entry()]))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void Report(uint state, uint error = 0)
    {
        var status = new Status {
            Type = OwnProcess, State = state, Accepted = state == Running ? 5u : 0u, Error = error,
            CheckPoint = state is StartPending or StopPending ? 1u : 0u,
            WaitHint = state is StartPending or StopPending ? 15000u : 0u
        };
        SetServiceStatus(statusHandle, ref status);
    }

    private static void ServiceMain(uint count, IntPtr args)
    {
        statusHandle = RegisterServiceCtrlHandlerEx(Name, ControlEntry, IntPtr.Zero);
        if (statusHandle == IntPtr.Zero) return;
        Report(StartPending);
        using var lifetime = new CancellationTokenSource();
        shutdown = lifetime;
        try {
            using (var broker = new Broker(InstallRoot)) {
                Report(Running);
                broker.Run(lifetime.Token).GetAwaiter().GetResult();
            }
            Report(Stopped);
        } catch (Exception error) {
            File.AppendAllText(Path.Combine(InstallRoot, "broker-error.log"),
                DateTimeOffset.UtcNow.ToString("O") + " " + error.Message + Environment.NewLine);
            Report(Stopped, 1);
        } finally { shutdown = null; }
    }

    private static uint Control(uint control, uint type, IntPtr data, IntPtr context)
    {
        if (control is 1 or 5 && shutdown != null) {
            Report(StopPending);
            shutdown.Cancel();
        }
        return 0;
    }

    internal static void Install(string owner)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
            throw new UnauthorizedAccessException("Confirm the Windows administrator prompt to install VPNSoft.");
        var sid = new SecurityIdentifier(owner);
        if (!sid.IsAccountSid()) throw new ArgumentException("Expected a Windows user SID.");

        var source = CheckPackage();
        bool serviceExists = Sc("query", Name) == 0;
        if (Directory.Exists(InstallRoot) || serviceExists) {
            if (!Directory.Exists(InstallRoot) || !serviceExists)
                throw new InvalidOperationException("Inconsistent VPNSoft installation. Repair the existing installation first.");
            Upgrade(source, sid);
            return;
        }

        var staging = InstallRoot + "-setup-" + Guid.NewGuid().ToString("N");
        bool moved = false;
        bool registered = false;
        try {
            CopyTree(source, staging);
            File.WriteAllText(Path.Combine(staging, "owner.sid"), sid.Value);
            Directory.Move(staging, InstallRoot);
            moved = true;
            var dotnet = Path.Combine(InstallRoot, "dotnet", "dotnet.exe");
            if (!File.Exists(dotnet))
                dotnet = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "dotnet", "dotnet.exe");
            var dll = Path.Combine(InstallRoot, "resources", "app", "broker", "VPNSoft.Service.dll");
            string command = $"\"{dotnet}\" \"{dll}\" --service";
            if (Sc("create", Name, "binpath=", command, "start=", "auto",
                   "depend=", "BFE", "DisplayName=", "VPNSoft") != 0)
                throw new InvalidOperationException("Windows could not register the VPNSoft service.");
            registered = true;
            if (Sc("start", Name) != 0) throw new InvalidOperationException("Windows could not start the VPNSoft service.");
            WaitForState(Running);
            Sc("failure", Name, "reset=", "86400", "actions=", "restart/2500/restart/5000");
        } catch {
            if (registered) {
                Sc("stop", Name);
                try { WaitForState(Stopped); } catch { /* Continue unregistering the failed installation. */ }
                Sc("delete", Name);
            }
            if (moved && Directory.Exists(InstallRoot)) Directory.Delete(InstallRoot, true);
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
            throw;
        }
    }

    private static void Upgrade(string source, SecurityIdentifier owner)
    {
        if (new DirectoryInfo(InstallRoot).Attributes.HasFlag(FileAttributes.ReparsePoint) ||
            File.ReadAllText(Path.Combine(InstallRoot, "owner.sid")).Trim() != owner.Value)
            throw new UnauthorizedAccessException("The installation belongs to another Windows account.");
        if (string.Equals(source, InstallRoot, StringComparison.OrdinalIgnoreCase)) {
            WaitForState(Running);
            return;
        }
        if (File.ReadAllText(Path.Combine(source, "version")).Trim() != File.ReadAllText(Path.Combine(InstallRoot, "version")).Trim())
            throw new InvalidOperationException("This installer can update installations with the same Electron runtime version.");
        var executable = Path.Combine(InstallRoot, "VPNSoft.exe");
        foreach (var client in Process.GetProcessesByName("VPNSoft")) {
            using (client) {
                if (!client.HasExited && string.Equals(client.MainModule?.FileName, executable, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Exit the installed VPNSoft from the Windows tray, then run Setup again.");
            }
        }
        var app = Path.Combine(InstallRoot, "resources", "app");
        if (new DirectoryInfo(app).Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException("Invalid installed app folder.");
        var staging = Path.Combine(InstallRoot, "upgrade-staging-" + Guid.NewGuid().ToString("N"));
        var backup = Path.Combine(InstallRoot, "previous-app-" + Guid.NewGuid().ToString("N"));
        bool stopped = false, backedUp = false, replaced = false;
        try {
            CopyTree(Path.Combine(source, "resources", "app"), staging);
            var localPolicy = Path.Combine(app, "protected-exit.json");
            if (File.Exists(localPolicy)) File.Copy(localPolicy, Path.Combine(staging, "protected-exit.json"));
            Sc("stop", Name);
            WaitForState(Stopped);
            stopped = true;
            Directory.Move(app, backup);
            backedUp = true;
            Directory.Move(staging, app);
            replaced = true;
            if (Sc("start", Name) != 0) throw new InvalidOperationException("Could not restart VPNSoft after updating.");
            WaitForState(Running);
        } catch {
            if (stopped) {
                Sc("stop", Name);
                WaitForState(Stopped);
                if (replaced) Directory.Move(app, staging);
                if (backedUp) Directory.Move(backup, app);
                Sc("start", Name);
                WaitForState(Running);
            }
            throw;
        } finally {
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
        }
    }

    internal static string CheckPackage()
    {
        var source = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", ".."));
        var app = Path.Combine(source, "resources", "app");
        if (!File.Exists(Path.Combine(source, "VPNSoft.exe"))) throw new FileNotFoundException("VPNSoft.exe is missing.");
        foreach (var file in new[] { "desktop.cjs", "service.cjs", "tun-template.json", "engines/xray.exe",
                     "engines/sing-box.exe", "engines/wintun.dll", "engines/amneziawg/amneziawg.exe" }) {
            if (!File.Exists(Path.Combine(app, file))) throw new FileNotFoundException("Incomplete VPNSoft package: " + file);
        }
        return source;
    }

    private static void WaitForState(uint desired)
    {
        IntPtr manager = OpenSCManager(null, null, 1);
        if (manager == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            IntPtr service = OpenService(manager, Name, 4);
            if (service == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                var elapsed = Stopwatch.StartNew();
                do {
                    if (!QueryServiceStatus(service, out var state)) throw new Win32Exception(Marshal.GetLastWin32Error());
                    if (state.State == desired) return;
                    if (desired == Running && state.State == Stopped)
                        throw new InvalidOperationException($"VPNSoft service exited during startup ({state.Error}).");
                    Thread.Sleep(150);
                } while (elapsed.Elapsed < TimeSpan.FromSeconds(20));
                throw new TimeoutException("VPNSoft service did not reach the requested state.");
            } finally { CloseServiceHandle(service); }
        } finally { CloseServiceHandle(manager); }
    }

    private static void CopyTree(string from, string to)
    {
        if ((File.GetAttributes(from) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("The installation package must contain regular files.");
        Directory.CreateDirectory(to);
        foreach (var file in Directory.EnumerateFiles(from)) {
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The installation package must contain regular files.");
            File.Copy(file, Path.Combine(to, Path.GetFileName(file)));
        }
        foreach (var child in Directory.EnumerateDirectories(from))
            CopyTree(child, Path.Combine(to, Path.GetFileName(child)));
    }

    internal static int Sc(params string[] args)
    {
        var command = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe")) {
            UseShellExecute = false, CreateNoWindow = true,
        };
        foreach (string arg in args) command.ArgumentList.Add(arg);
        using var process = Process.Start(command) ?? throw new InvalidOperationException("Unable to run the Windows Service Control Manager.");
        process.WaitForExit();
        return process.ExitCode;
    }
}
