using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace VPNSoft;

internal sealed class Broker : IDisposable
{
    private const string PipeName = @"\\.\pipe\VPNSoftJourney";
    private const int FrameLimit = 32768;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly string root;
    private readonly string ui;
    private readonly NamedPipeServerStream pipe;
    private readonly string configPath;
    private readonly string pendingPath;
    private PolicyConfig policy;
    private TunnelSession? tunnel;

    private sealed record PolicyConfig(string Scope, string[] Apps, string? ExitIp = null);
    private sealed record PolicyChange(PolicyConfig Preferences, bool Enabled);
    private sealed record Request(string Type, string? Scope, string[]? Apps, bool? Enable,
        int Port, VpnEndpoint[]? Endpoints, bool? Ipv6, string? Awg, int VerifiedSeconds, string? ObservedExit);

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr Descriptor;
        public int Inherit;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
        string text, uint version, out IntPtr descriptor, out int size);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr pointer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string name, uint access, uint mode, uint instances,
        uint outputBuffer, uint inputBuffer, uint timeout, ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle handle, out int pid);

    internal Broker(string installRoot)
    {
        root = installRoot;
        new AwgTunnel(root).Stop();
        ui = Path.Combine(root, "VPNSoft.exe");
        configPath = Path.Combine(root, "protection.json");
        pendingPath = configPath + ".pending";
        policy = File.Exists(configPath)
            ? JsonSerializer.Deserialize<PolicyConfig>(File.ReadAllText(configPath), Json)!
            : new("all", []);
        if (File.Exists(pendingPath)) {
            var change = JsonSerializer.Deserialize<PolicyChange>(File.ReadAllText(pendingPath), Json)!;
            ApplyPolicy(change);
        }
        var owner = new SecurityIdentifier(File.ReadAllText(Path.Combine(root, "owner.sid")).Trim());
        pipe = OpenPipe(owner.Value);
    }

    private static NamedPipeServerStream OpenPipe(string sid)
    {
        var sddl = $"D:P(A;;GA;;;SY)(A;;GRGW;;;{sid})";
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out var descriptor, out _))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var security = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), Descriptor = descriptor };
            const uint Duplex = 3, Overlapped = 0x40000000, FirstInstance = 0x00080000, RejectRemote = 8;
            var handle = CreateNamedPipe(PipeName, Duplex | Overlapped | FirstInstance,
                RejectRemote, 1, FrameLimit, FrameLimit, 0, ref security);
            if (handle.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new Win32Exception(error, "Unable to create the VPNSoft control pipe.");
            }
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { LocalFree(descriptor); }
    }

    private int AuthenticateClient()
    {
        if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out int pid))
            throw new UnauthorizedAccessException("Unknown VPNSoft client.");
        using var process = Process.GetProcessById(pid);
        if (!string.Equals(process.MainModule?.FileName, ui, StringComparison.OrdinalIgnoreCase))
            throw new UnauthorizedAccessException("The VPNSoft control pipe only accepts the installed client.");
        return pid;
    }

    internal async Task Run(CancellationToken stopping)
    {
        while (!stopping.IsCancellationRequested) {
            bool connected = false;
            try {
                await pipe.WaitForConnectionAsync(stopping);
                connected = true;
                using var requestTimeout = CancellationTokenSource.CreateLinkedTokenSource(stopping);
                requestTimeout.CancelAfter(TimeSpan.FromSeconds(4));
                object response;
                try {
                    var request = await ReadRequest(requestTimeout.Token);
                    int pid = AuthenticateClient();
                    response = new { ok = true, state = await Dispatch(pid, request) };
                } catch (Exception error) when (!stopping.IsCancellationRequested) {
                    response = new { ok = false, message = error.Message };
                }
                var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(response, Json) + "\n");
                await pipe.WriteAsync(bytes, stopping);
                // DisconnectNamedPipe discards unread bytes. Wait for the client's acknowledgment
                // before reusing this pipe instance.
                using var replyTimeout = CancellationTokenSource.CreateLinkedTokenSource(stopping);
                replyTimeout.CancelAfter(TimeSpan.FromSeconds(2));
                await pipe.ReadExactlyAsync(new byte[1], replyTimeout.Token);
            } catch (OperationCanceledException) when (stopping.IsCancellationRequested) { break; }
            catch (Exception error) when (error is IOException or OperationCanceledException) { }
            finally {
                // An EOF/read failure may set IsConnected to false while the native pipe
                // still needs to be disconnected before WaitForConnectionAsync runs again.
                if (connected) pipe.Disconnect();
            }
        }
    }

    private async Task<Request> ReadRequest(CancellationToken token)
    {
        var buffer = new byte[4096];
        using var frame = new MemoryStream();
        while (true) {
            int count = await pipe.ReadAsync(buffer, token);
            if (count == 0) throw new EndOfStreamException();
            int end = Array.IndexOf(buffer, (byte)'\n', 0, count);
            int length = end >= 0 ? end : count;
            if (frame.Length + length > FrameLimit) throw new InvalidDataException("VPNSoft request is too large.");
            frame.Write(buffer, 0, length);
            if (end >= 0) return JsonSerializer.Deserialize<Request>(frame.ToArray(), Json)
                ?? throw new InvalidDataException("VPNSoft request is empty.");
        }
    }

    private async Task<object> Dispatch(int pid, Request request)
    {
        if (tunnel?.Finished == true) await StopTunnel();
        switch (request.Type) {
            case "status":
                break;
            case "policy":
                var preferences = request.Scope == null ? policy : ReadPolicy(request.Scope, request.Apps ?? [], policy.ExitIp);
                var change = new PolicyChange(preferences, request.Enable ?? InternetGuard.IsBlocked());
                if (change.Enabled && preferences.Scope == "selected" && preferences.Apps.Length == 0)
                    throw new InvalidOperationException("Добавьте хотя бы одну программу в список");
                WriteAtomic(pendingPath, change);
                tunnel?.SetVerified(0);
                ApplyPolicy(change);
                break;
            case "prepare":
                if (tunnel != null) {
                    EnsureOwner(pid);
                    await StopTunnel();
                }
                tunnel = new TunnelSession(root, pid, request.Port, request.Endpoints ?? []);
                break;
            case "launch":
                EnsureOwner(pid);
                tunnel!.Start(request.Ipv6 ?? false);
                break;
            case "launch-awg":
                EnsureOwner(pid);
                tunnel!.StartAwg(request.Awg ?? "");
                break;
            case "verified":
                EnsureOwner(pid);
                bool selected = policy.Scope == "selected" && InternetGuard.IsBlocked();
                bool pinned = policy.ExitIp != null;
                bool matches = !pinned || (request.ObservedExit == policy.ExitIp && tunnel!.UsesOnly(policy.ExitIp!));
                int seconds = selected && matches ? request.VerifiedSeconds : 0;
                tunnel!.SetVerified(pinned ? Math.Min(seconds, 7) : seconds, pinned);
                break;
            case "stop":
                if (tunnel != null) {
                    EnsureOwner(pid);
                    await StopTunnel();
                }
                break;
            default:
                throw new InvalidOperationException("Unknown VPNSoft service command.");
        }
        string current = InternetGuard.PolicyScope();
        return new { blocked = current != "off", scope = policy.Scope, policy.Apps, policy.ExitIp,
            accessVerified = tunnel?.AccessVerified ?? false,
            tun = tunnel?.Status() ?? "stopped", awgIpv6 = tunnel?.AwgIpv6 };
    }

    private void EnsureOwner(int pid)
    {
        if (tunnel == null || !tunnel.IsOwnedBy(pid))
            throw new InvalidOperationException("Туннель VPNSoft занят другим процессом");
    }

    private static PolicyConfig ReadPolicy(string scope, string[] apps, string? exitIp = null)
    {
        if (scope != "all" && scope != "selected") throw new ArgumentException("Неверный список защиты");
        if (exitIp != null && (scope != "selected" || apps.Length == 0 || !IPAddress.TryParse(exitIp, out var address)
            || address.AddressFamily != AddressFamily.InterNetwork || address.ToString() != exitIp))
            throw new ArgumentException("Для привязки нужен IPv4 и список программ");
        if (apps.Length > InternetGuard.MaxApplications) throw new ArgumentException("Допускается до 32 программ");
        var paths = apps.Select(app => {
            if (string.IsNullOrEmpty(app) || app.Length > 1024 || !Path.IsPathFullyQualified(app)
                || app.Length < 4 || app[1] != ':' || !app.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("Выберите локальный файл .exe");
            var file = Path.GetFullPath(app);
            if (new DriveInfo(file[..3]).DriveType == DriveType.Network || !File.Exists(file))
                throw new FileNotFoundException("Программа из списка недоступна на диске");
            return file;
        }).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        return new PolicyConfig(scope, paths, exitIp);
    }

    private void ApplyPolicy(PolicyChange change)
    {
        WritePolicy(configPath, pendingPath, change);
        policy = change.Preferences;
    }

    internal static void SetLocalProtection(string root, string scope, string[] apps, string? exitIp = null)
    {
        var config = Path.Combine(root, "protection.json");
        var pending = config + ".pending";
        var preferences = scope == "off" ? new PolicyConfig("all", []) : ReadPolicy(scope, apps, exitIp);
        var change = new PolicyChange(preferences, scope != "off");
        WriteAtomic(pending, change);
        WritePolicy(config, pending, change);
    }

    private static void WritePolicy(string configPath, string pendingPath, PolicyChange change)
    {
        try {
            InternetGuard.SetPolicy(change.Enabled ? change.Preferences.Scope : "off", change.Preferences.Apps);
        } catch {
            File.Delete(pendingPath);
            throw;
        }
        WriteAtomic(configPath, change.Preferences);
        File.Delete(pendingPath);
    }

    private static void WriteAtomic<T>(string file, T value)
    {
        File.WriteAllText(file + ".tmp", JsonSerializer.Serialize(value, Json));
        File.Move(file + ".tmp", file, true);
    }

    private async Task StopTunnel()
    {
        if (tunnel == null) return;
        await tunnel.Stop();
        tunnel = null;
    }

    public void Dispose()
    {
        pipe.Dispose();
        StopTunnel().GetAwaiter().GetResult();
    }
}
