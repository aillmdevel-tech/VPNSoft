using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json.Nodes;

namespace VPNSoft;

internal sealed record VpnEndpoint(string Engine, string Ip, int Port);

internal sealed class TunnelSession
{
    private const string Adapter = "VPNSoft-TUN";
    private static readonly HashSet<string> Engines = ["xray", "sing-box", "trusttunnel", "mieru", "amneziawg"];
    private readonly object gate = new();
    private readonly string engine;
    private readonly string directory;
    private readonly string template;
    private readonly Process owner;
    private readonly string root;
    private readonly VpnEndpoint[] endpoints;
    private readonly string[] bypass;
    private readonly int port;
    private readonly CancellationTokenSource lifetime = new();
    private readonly Timer verificationTimer;
    private InternetGuard? permits;
    private InternetGuard? verifiedPermits;
    private long verifiedUntil;
    private bool permittedInterface;
    private Task? worker;
    private Task? watch;
    private AwgTunnel? awg;

    internal TunnelSession(string root, int pid, int listenPort, VpnEndpoint[] endpoints)
    {
        if (listenPort < 1024 || listenPort > ushort.MaxValue || endpoints.Length is < 1 or > 128)
            throw new ArgumentException("Неверные параметры туннеля");
        this.root = root;
        this.endpoints = endpoints;
        var app = Path.Combine(root, "resources", "app");
        var engines = Path.Combine(app, "engines");
        engine = Path.Combine(engines, "sing-box.exe");
        template = Path.Combine(app, "tun-template.json");
        port = listenPort;
        var entries = endpoints.Select(entry => {
            if (!Engines.Contains(entry.Engine) || !IPAddress.TryParse(entry.Ip, out var address) ||
                entry.Port < 1 || entry.Port > ushort.MaxValue)
                throw new ArgumentException("Неверный адрес VPN-сервера");
            string executable = entry.Engine == "amneziawg" ? AwgTunnel.Executable(app) : Path.Combine(engines, entry.Engine + ".exe");
            return (Executable: executable, Address: address.ToString(), entry.Port,
                Prefix: address.AddressFamily == AddressFamily.InterNetwork ? 32 : 128);
        }).Distinct().ToArray();
        bypass = entries.Select(item => $"{item.Address}/{item.Prefix}").Distinct().ToArray();
        owner = Process.GetProcessById(pid);
        var runtime = Path.Combine(root, "runtime");
        AwgTunnel.CreatePrivateRuntime(runtime);
        directory = Path.Combine(runtime, Guid.NewGuid().ToString("N"));
        verificationTimer = new Timer(_ => CheckVerification());
        try {
            Directory.CreateDirectory(directory);
            permits = InternetGuard.OpenForTunnel(entries.GroupBy(item => item.Executable).Select(group =>
                new KeyValuePair<string, string[]>(group.Key, group.Select(item => $"{item.Address}|{item.Port}").ToArray())));
            watch = ObserveOwner();
        } catch {
            ReleasePermits();
            verificationTimer.Dispose();
            owner.Dispose();
            DeleteWorkingDirectory();
            throw;
        }
    }

    internal bool IsOwnedBy(int pid) => owner.Id == pid && !owner.HasExited;
    internal bool Finished => owner.HasExited || (worker?.IsCompleted ?? false);
    internal bool? AwgIpv6 => awg?.Ipv6;
    internal bool UsesOnly(string address) => endpoints.All(endpoint => endpoint.Ip == address);
    internal bool AccessVerified
    {
        get { lock (gate) return verifiedPermits != null && Environment.TickCount64 < verifiedUntil; }
    }
    private string AdapterName => awg == null ? Adapter : AwgTunnel.Adapter;

    internal void SetVerified(int seconds, bool ipv4Only = false)
    {
        if (seconds is < 0 or > 100) throw new ArgumentOutOfRangeException(nameof(seconds));
        lock (gate) {
            if (seconds == 0) {
                verifiedPermits?.Dispose();
                verifiedPermits = null;
                return;
            }
            if (Status() != "ready" || !TunWorker.OwnsRoute(AdapterName))
                throw new InvalidOperationException("Маршрут VPNSoft исчез до завершения проверки VPN");
            if (verifiedPermits == null) {
                verifiedPermits = InternetGuard.OpenForVerifiedTunnel(AdapterName, ipv4Only);
                verificationTimer.Change(1000, 1000);
            }
            verifiedUntil = Environment.TickCount64 + seconds * 1000L;
        }
    }

    private void CheckVerification()
    {
        lock (gate) {
            if (verifiedPermits == null) return;
            try {
                if (Environment.TickCount64 < verifiedUntil && TunWorker.OwnsRoute(AdapterName)) return;
            } catch (NetworkInformationException) { }
            verifiedPermits.Dispose();
            verifiedPermits = null;
        }
    }

    internal void Start(bool ipv6)
    {
        if (worker != null || awg != null) throw new InvalidOperationException("TUN уже запущен");
        int pid = owner.Id;
        var config = JsonNode.Parse(File.ReadAllText(template))!;
        config["log"]!["output"] = Path.Combine(directory, "tun.log");
        config["outbounds"]![0]!["server_port"] = port;
        var exclude = config["inbounds"]![0]!["route_exclude_address"]!.AsArray();
        foreach (var ip in bypass)
            if (!exclude.Any(value => value!.GetValue<string>() == ip)) exclude.Add(ip);
        if (!ipv6) {
            config["dns"]!["strategy"] = "ipv4_only";
            config["dns"]!["rules"] = JsonNode.Parse("""
                [{"query_type":["AAAA","HTTPS","SVCB"],"action":"predefined","rcode":"NOERROR"}]
                """);
            config["route"]!["rules"]!.AsArray().Add(JsonNode.Parse("""
                {"ip_version":6,"action":"reject","method":"default","no_drop":true}
                """));
        }
        File.WriteAllText(Path.Combine(directory, "tun.json"), config.ToJsonString());
        worker = Task.Run(() => {
            try { TunWorker.Run(pid, engine, directory, Adapter, false); }
            finally { ReleasePermits(); }
        });
    }

    internal void StartAwg(string configuration)
    {
        if (worker != null || awg != null) throw new InvalidOperationException("TUN уже запущен");
        var next = new AwgTunnel(root);
        lock (gate) {
            if (owner.HasExited) throw new InvalidOperationException("VPNSoft уже закрыт");
            next.Start(directory, configuration, endpoints);
            awg = next;
        }
    }

    internal string Status()
    {
        string adapter = AdapterName;
        string state;
        if (awg != null) state = TunWorker.OwnsRoute(adapter) ? "ready" : "starting";
        else {
            var statePath = Path.Combine(directory, "state");
            try { state = File.ReadAllText(statePath).Trim(); }
            catch (IOException) { return worker == null ? "armed" : (Finished ? "stopped" : "starting"); }
        }
        lock (gate) {
            if (state != "ready") return state;
            if (permits == null || Finished) return "stopped";
            if (!permittedInterface) {
                permits.AllowTunnelInterface(adapter);
                permittedInterface = true;
            }
            return state;
        }
    }

    private async Task ObserveOwner()
    {
        try { await owner.WaitForExitAsync(lifetime.Token); }
        catch (OperationCanceledException) { return; }
        ReleasePermits();
        lock (gate) awg?.Stop();
    }

    private void ReleasePermits()
    {
        lock (gate) {
            verifiedPermits?.Dispose();
            verifiedPermits = null;
            permits?.Dispose();
            permits = null;
        }
    }

    internal async Task Stop()
    {
        ReleasePermits();
        await verificationTimer.DisposeAsync();
        lifetime.Cancel();
        if (watch != null) await watch;
        awg?.Stop();
        if (worker != null) {
            File.WriteAllText(Path.Combine(directory, "stop"), "");
            await worker.WaitAsync(TimeSpan.FromSeconds(13));
        }
        lifetime.Dispose();
        owner.Dispose();
        DeleteWorkingDirectory();
    }

    private void DeleteWorkingDirectory()
    {
        if (Directory.Exists(directory)) Directory.Delete(directory, true);
    }
}
