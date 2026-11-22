import SystemConfiguration
import CryptoKit
import Darwin
import Foundation
import Network

/// A session owned by the application. The privileged worker receives only a
/// generated packet-bridge configuration, never an imported provider profile.
final class MacTunnel {
    private var lease: URL?
    private var worker: Process?
    private(set) var name = ""
    var pending: Bool { worker != nil }
    var established: Bool { pending && lease != nil && !name.isEmpty && if_nametoindex(name) != 0 && Self.internetInterface() == name && Self.dnsInstalled(name) }

    static func dnsInstalled(_ name:String) -> Bool {
        guard let store=SCDynamicStoreCreate(nil,"Route DNS status" as CFString,nil,nil),
              let value=SCDynamicStoreCopyValue(store,("State:/Network/Service/Route-"+name+"/DNS") as CFString) as? [String:Any] else { return false }
        return (value["ServerAddresses"] as? [String])?.contains("198.18.83.2") == true
    }
    static func internetInterface() -> String? {
        let p=Process(), out=Pipe()
        p.executableURL=URL(fileURLWithPath:"/sbin/route")
        p.arguments=["-n","get","1.0.0.1"]
        p.standardOutput=out; p.standardError=FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let result=String(decoding:out.fileHandleForReading.readDataToEndOfFile(),as:UTF8.self)
        p.waitUntilExit()
        return result.split(separator:"\n").compactMap { line -> String? in
            let words=line.split(whereSeparator:{$0.isWhitespace})
            return words.count==2 && words[0]=="interface:" ? String(words[1]) : nil
        }.first
    }
    static func config(name: String, port: Int, token: String, endpoints: [String], resources: URL) throws -> Data {
        let bypass = Set(endpoints.compactMap { host -> String? in
            if IPv4Address(host) != nil { return host + "/32" }
            if IPv6Address(host) != nil { return host + "/128" }
            return nil
        })
        let bin = resources.appendingPathComponent("engines")
        let engines = ["xray","sing-box","awg","trusttunnel","mieru"].map { bin.appendingPathComponent($0).path }
        let ru = try String(contentsOf:resources.appendingPathComponent("ru.txt"), encoding:.utf8)
            .split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !ru.isEmpty, (1024...65535).contains(port) else { throw CocoaError(.fileReadCorruptFile) }
        let rules: [[String:Any]] = [
            ["port":53,"action":"hijack-dns"],
            ["process_path":engines + [resources.appendingPathComponent("route-client").path],"action":"route","outbound":"physical"],
            ["ip_is_private":true,"action":"route","outbound":"physical"],
            ["ip_cidr":ru,"action":"route","outbound":"physical"]
        ]
        let inbound: [String:Any] = ["type":"tun","interface_name":name,"address":["198.18.83.1/30","fd83:3e5c:1::1/126"],
            "mtu":1400,"stack":"mixed","auto_route":true,"dns_mode":"hijack","route_exclude_address":bypass.sorted()]
        let config: [String:Any] = ["log":["level":"error"],
            "inbounds":[inbound],
            "outbounds":[["type":"socks","tag":"routes","server":"127.0.0.1","server_port":port,"version":"5","username":"route","password":token,"bind_interface":"lo0"] as [String:Any],
                         ["type":"direct","tag":"physical"]],
            "dns":["servers":[["type":"https","tag":"dns","server":"1.1.1.1","tls":["server_name":"cloudflare-dns.com"],"detour":"routes"]]],
            "route":["auto_detect_interface":true,"rules":rules,"final":"routes"]]
        return try JSONSerialization.data(withJSONObject:config)
    }
    private static func quote(_ s:String) -> String { "'" + s.replacingOccurrences(of:"'",with:"'\\''") + "'" }

    // Use a new root-owned working directory. Verify both copied inputs before
    // executing the packaged engine. No LaunchDaemon, setuid file or sudo rule.
    private static let runner = #"""
    set -eu
    umask 077
    base=$(/usr/bin/mktemp -d /private/tmp/route-utun.XXXXXXXX)
    child=
    dns=
    clean() {
      if [ -n "$dns" ]; then exec 3>&-; wait "$dns" 2>/dev/null || :; fi
      if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null || :; wait "$child" 2>/dev/null || :; fi
      /bin/rm -f "$base/engine" "$base/config.json" "$base/log" "$base/dns.pipe"
      /bin/rmdir "$base" 2>/dev/null || :
    }
    trap clean EXIT
    trap 'exit 1' TERM INT HUP
    cd "$base"
    /bin/cp "$1" engine
    /bin/cp "$2/config.json" config.json
    /bin/chmod 500 engine
    /usr/bin/printf '%s  engine\n%s  config.json\n' "$3" "$4" | /usr/bin/shasum -a 256 -c - >/dev/null
    [ -f "$2/live" ] && kill -0 "$5" && kill -0 "$6" || exit 0
    /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME="$base" ./engine run -c config.json >log 2>&1 &
    child=$!
    # Keep the supplemental DNS entry in a live Dynamic Store session. macOS
    # removes temporary entries when the owner exits, including after a crash.
    /usr/bin/mkfifo dns.pipe
    /usr/sbin/scutil <dns.pipe >/dev/null 2>&1 &
    dns=$!
    exec 3>dns.pipe
    for i in 1 2 3 4 5 6 7 8 9 10; do
      if /sbin/ifconfig "$7" 2>/dev/null | /usr/bin/grep -q 'inet 198.18.83.1 '; then break; fi
      kill -0 "$child" 2>/dev/null || { /usr/bin/tail -c 1000 log >&2; exit 1; }
      /bin/sleep 1
    done
    /sbin/ifconfig "$7" | /usr/bin/grep -q 'inet 198.18.83.1 '
    /usr/bin/printf 'd.init\nd.add ServerAddresses * 198.18.83.2\nd.add SupplementalMatchDomains * ""\nd.add SearchOrder # 1\nadd State:/Network/Service/Route-%s/DNS temporary\n' "$7" >&3
    while [ -f "$2/live" ] && kill -0 "$5" 2>/dev/null && kill -0 "$6" 2>/dev/null; do
      if ! kill -0 "$child" 2>/dev/null; then /usr/bin/tail -c 1000 log >&2; exit 1; fi
      /bin/sleep 1
    done
    """#

    func start(resources: URL, port: Int, token: String, endpoints: [String], corePID: Int32, ended: @escaping @MainActor (String)->Void) throws {
        guard worker == nil, corePID > 1 else { throw CocoaError(.executableRuntimeMismatch) }
        name = (30...200).map { "utun" + String($0) }.first { if_nametoindex($0) == 0 } ?? ""
        guard !name.isEmpty else { throw CocoaError(.fileWriteUnknown) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("route-" + UUID().uuidString)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        do {
            let data = try Self.config(name:name,port:port,token:token,endpoints:endpoints,resources:resources)
            try data.write(to:dir.appendingPathComponent("config.json"),options:.atomic)
            try Data().write(to:dir.appendingPathComponent("live"))
            let digest = SHA256.hash(data:data).map { String(format:"%02x",$0) }.joined()
            let bin = resources.appendingPathComponent("engines/sing-box").path
            let args = [Self.runner,"route-tunnel",bin,dir.path,macTunnelEngineDigest,digest,String(getpid()),String(corePID),name]
            let script = "/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/sh -c " + args.map(Self.quote).joined(separator:" ")
            let proc = Process(), err = Pipe()
            proc.executableURL = URL(fileURLWithPath:"/usr/bin/osascript")
            proc.arguments = ["-e","on run argv","-e","do shell script (item 1 of argv) with prompt \"Маршрут: открыть сетевой туннель для этого Mac.\" with administrator privileges","-e","end run",script]
            proc.standardInput=FileHandle.nullDevice; proc.standardOutput=FileHandle.nullDevice; proc.standardError=err
            proc.terminationHandler = { [weak self] child in
                let diagnostic = String(decoding:err.fileHandleForReading.readDataToEndOfFile(),as:UTF8.self)
                Task { @MainActor in
                    guard let self, self.worker === child else { return }
                    let requested = self.lease != nil
                    self.worker=nil; self.lease=nil; self.name=""
                    try? FileManager.default.removeItem(at:dir)
                    if requested { ended(diagnostic.contains("-128") ? "Доступ к туннелю отменён" : "Системный туннель завершил работу") }
                }
            }
            try proc.run()
            lease=dir; worker=proc
        } catch { try? FileManager.default.removeItem(at:dir); throw error }
    }
    func stop() {
        if let lease { try? FileManager.default.removeItem(at:lease.appendingPathComponent("live")) }
        lease=nil
    }
    deinit { stop() }
}
