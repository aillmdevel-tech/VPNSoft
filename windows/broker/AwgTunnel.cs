using System.Net;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace VPNSoft;

internal sealed class AwgTunnel
{
    internal const string Adapter = "VPNSoft-AWG";
    private const string Service = "AmneziaWGTunnel$" + Adapter;
    private static readonly HashSet<string> Interface = new(StringComparer.OrdinalIgnoreCase) {
        "PrivateKey", "Address", "DNS", "MTU", "Jc", "Jmin", "Jmax", "S1", "S2", "S3", "S4", "H1", "H2", "H3", "H4",
        "I1", "I2", "I3", "I4", "I5", "HeaderProtectionKey", "RandomTrailers", "ContentPaddingAddition",
        "RekeyAfterTime", "RekeyTimeout", "RejectAfterTime", "KeepaliveTimeout", "MaxHandshakeAttempts", "DisableCookies",
    };
    private static readonly HashSet<string> Peer = new(StringComparer.OrdinalIgnoreCase) {
        "PublicKey", "PresharedKey", "AllowedIPs", "Endpoint", "PersistentKeepalive",
    };
    private readonly string root;
    internal bool Ipv6 { get; private set; }

    internal AwgTunnel(string installRoot) { root = installRoot; }

    internal static string Executable(string app) => Path.Combine(app, "engines", "amneziawg", "amneziawg.exe");

    internal static void CreatePrivateRuntime(string path)
    {
        var permission = new DirectorySecurity();
        permission.SetAccessRuleProtection(true, false);
        foreach (var account in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid }) {
            permission.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(account, null), FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        }
        var directory = new DirectoryInfo(path);
        if (directory.Exists) {
            if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException("Invalid VPNSoft runtime directory.");
            directory.SetAccessControl(permission);
        } else directory.Create(permission);
    }

    private string Validate(string configuration, VpnEndpoint[] endpoints)
    {
        if (configuration.Length is < 1 or > 24576) throw new ArgumentException("Неверный размер профиля AmneziaWG");
        var approved = endpoints.Where(entry => entry.Engine == "amneziawg")
            .Select(entry => new IPEndPoint(IPAddress.Parse(entry.Ip), entry.Port)).ToHashSet();
        var output = new StringBuilder();
        HashSet<string>? allowed = null;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool defaultV4 = false;
        bool defaultV6 = false;
        bool localV6 = false;
        int peers = 0;
        foreach (var raw in configuration.Split('\n')) {
            string line = raw.Split('#', 2)[0].Trim();
            if (line.Length == 0) continue;
            if (string.Equals(line, "[Interface]", StringComparison.OrdinalIgnoreCase) && allowed == null) {
                allowed = Interface;
                output.AppendLine("[Interface]");
                continue;
            }
            if (string.Equals(line, "[Peer]", StringComparison.OrdinalIgnoreCase) && allowed != null) {
                if (allowed == Peer && !seen.Contains("Endpoint")) throw new ArgumentException("У пира AmneziaWG нет адреса");
                allowed = Peer;
                peers++;
                seen.Clear();
                output.AppendLine("[Peer]");
                continue;
            }
            int equal = line.IndexOf('=');
            if (equal < 1 || allowed == null) throw new ArgumentException("Неверный формат профиля AmneziaWG");
            string key = line[..equal].Trim();
            string value = line[(equal + 1)..].Trim();
            if (!allowed.Contains(key) || !seen.Add(key) || !Regex.IsMatch(value, @"^[A-Za-z0-9+/_.,=: \[\]<>-]+$"))
                throw new ArgumentException("Профиль AmneziaWG содержит неподдерживаемые параметры");
            if (key.Equals("Endpoint", StringComparison.OrdinalIgnoreCase)) {
                if (!IPEndPoint.TryParse(value, out var remote) || !approved.Contains(remote))
                    throw new ArgumentException("Адрес пира AmneziaWG недоступен");
            } else if (key.Equals("AllowedIPs", StringComparison.OrdinalIgnoreCase)) {
                var routes = value.Split(',', StringSplitOptions.TrimEntries).ToList();
                bool fullV4 = routes.Remove("0.0.0.0/0");
                bool fullV6 = routes.Remove("::/0");
                defaultV4 |= fullV4;
                defaultV6 |= fullV6;
                // Equivalent destinations without the vendor client's additional all-program firewall.
                if (fullV4) routes.AddRange(["0.0.0.0/1", "128.0.0.0/1"]);
                if (fullV6) routes.AddRange(["::/1", "8000::/1"]);
                value = string.Join(", ", routes);
            } else if (key.Equals("Address", StringComparison.OrdinalIgnoreCase)) localV6 = value.Contains(':');
            output.Append(key).Append(" = ").AppendLine(value);
        }
        if (peers == 0 || !seen.Contains("Endpoint") || !defaultV4)
            throw new ArgumentException("Для режима TUN нужен профиль AmneziaWG с маршрутом IPv4 по умолчанию");
        Ipv6 = defaultV6 && localV6;
        return output.ToString();
    }

    internal void Start(string working, string configuration, VpnEndpoint[] endpoints)
    {
        var engine = Executable(Path.Combine(root, "resources", "app"));
        if (!File.Exists(engine)) throw new FileNotFoundException("Ядро AmneziaWG отсутствует");
        if (ExistingImage() != null) throw new InvalidOperationException("Служба туннеля AmneziaWG уже существует");
        var file = Path.Combine(working, Adapter + ".conf");
        File.WriteAllText(file, Validate(configuration, endpoints));
        string command = $"\"{engine}\" /tunnelservice \"{file}\"";
        if (WindowsService.Sc("create", Service, "binpath=", command, "start=", "demand",
                "depend=", "Nsi/TcpIp", "DisplayName=", "VPNSoft AmneziaWG") != 0)
            throw new InvalidOperationException("Windows не зарегистрировала туннель AmneziaWG");
        if (WindowsService.Sc("start", Service) != 0) {
            Stop();
            throw new InvalidOperationException("Windows не запустила туннель AmneziaWG");
        }
    }

    private static string? ExistingImage()
    {
        using var entry = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + Service);
        return (string?)entry?.GetValue("ImagePath");
    }

    internal void Stop()
    {
        var command = ExistingImage();
        var executable = Executable(Path.Combine(root, "resources", "app"));
        string prefix = $"\"{executable}\" /tunnelservice \"{Path.Combine(root, "runtime")}\\";
        if (command == null || !command.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return;
        WindowsService.Sc("stop", Service);
        for (int attempt = 0; attempt < 30 && TunWorker.OwnsRoute(Adapter); attempt++) Thread.Sleep(150);
        WindowsService.Sc("delete", Service);
    }
}
