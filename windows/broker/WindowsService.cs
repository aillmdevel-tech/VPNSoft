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

        var source = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", ".."));
        if (!File.Exists(Path.Combine(source, "VPNSoft.exe"))) throw new FileNotFoundException("VPNSoft.exe is missing.");
        if (Directory.Exists(InstallRoot) || Sc("query", Name) == 0)
            throw new InvalidOperationException("VPNSoft is already installed. Leave the existing installation in place.");

        var staging = InstallRoot + "-setup-" + Guid.NewGuid().ToString("N");
        bool moved = false;
        bool registered = false;
        try {
            CopyTree(source, staging);
            File.WriteAllText(Path.Combine(staging, "owner.sid"), sid.Value);
            Directory.Move(staging, InstallRoot);
            moved = true;
            var dotnet = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "dotnet", "dotnet.exe");
            var dll = Path.Combine(InstallRoot, "resources", "app", "broker", "VPNSoft.Service.dll");
            string command = $"\"{dotnet}\" \"{dll}\" --service";
            if (Sc("create", Name, "binpath=", command, "start=", "auto",
                   "depend=", "BFE", "DisplayName=", "VPNSoft") != 0)
                throw new InvalidOperationException("Windows could not register the VPNSoft service.");
            registered = true;
            if (Sc("start", Name) != 0) throw new InvalidOperationException("Windows could not start the VPNSoft service.");
            Sc("failure", Name, "reset=", "86400", "actions=", "restart/2500/restart/5000");
        } catch {
            if (registered) {
                Sc("stop", Name);
                Sc("delete", Name);
            }
            if (moved && Directory.Exists(InstallRoot)) Directory.Delete(InstallRoot, true);
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
            throw;
        }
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
