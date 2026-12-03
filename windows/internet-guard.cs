using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace VPNSoft
{
    public sealed class InternetGuard : IDisposable
    {
        private const uint Persistent = 1;
        private const uint BootTime = 2;
        private const uint NotFound = 0x80320003;
        private const uint AlreadyExists = 0x80320009;
        private const uint Block = 0x1001;
        private const uint Permit = 0x1002;
        public const int MaxApplications = 32;
        private static readonly Guid SublayerKey = new Guid("ade1e891-70c6-4e78-bee6-24dbdf061c8e");
        private static readonly Guid[] Connect = {
            new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82"), new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4")
        };
        private static readonly Guid[] Accept = {
            new Guid("e1cd9fe7-f4b5-4273-96c0-592e487b8650"), new Guid("a3b42c97-9f04-4672-b87e-cee9c483257f")
        };
        private static readonly Guid Flags = new Guid("632ce23b-5167-435c-86d7-e903684aa80c");
        private static readonly Guid Protocol = new Guid("3971ef2b-623e-4f9a-8cb1-6e79b806b9a7");
        private static readonly Guid LocalPort = new Guid("0c1ba1af-5765-453f-af22-a8f791ac775b");
        private static readonly Guid RemotePort = new Guid("c35a604d-d22b-4e1a-91b4-68f674ee674b");
        private static readonly Guid RemoteAddress = new Guid("b235ae9a-1d64-49b8-a44c-5ff3d9095045");
        private static readonly Guid Application = new Guid("d78e1e87-8644-4ea5-9437-d809ecefc971");
        private static readonly Guid NextHop = new Guid("93ae8f5b-7f6f-4719-98c8-14e97429ef04");
        private static readonly Guid LocalInterface = new Guid("4cd62a49-59c3-4969-b7f3-bda5d32890a4");
        private IntPtr engine;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Display { public string Name, Description; }

        [StructLayout(LayoutKind.Sequential)]
        private struct Session
        {
            public Guid Key;
            public Display Display;
            public uint Flags, Wait, ProcessId;
            public IntPtr Sid, Username;
            public int KernelMode;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Blob { public uint Size; public IntPtr Data; }

        [StructLayout(LayoutKind.Explicit, Size = 16)]
        private struct Value
        {
            [FieldOffset(0)] public uint Type;
            [FieldOffset(8)] public uint Number;
            [FieldOffset(8)] public IntPtr Pointer;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Condition { public Guid Field; public uint Match; public Value Value; }

        [StructLayout(LayoutKind.Sequential)]
        private struct Action { public uint Type; public Guid Key; }

        [StructLayout(LayoutKind.Sequential)]
        private struct Sublayer
        {
            public Guid Key;
            public Display Display;
            public uint Flags;
            public IntPtr Provider;
            public Blob ProviderData;
            public ushort Weight;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Filter
        {
            public Guid Key;
            public Display Display;
            public uint Flags;
            public IntPtr Provider;
            public Blob ProviderData;
            public Guid Layer, Sublayer;
            public Value Weight;
            public uint Count;
            public IntPtr Conditions;
            public Action Action;
            // The native context union contains a UINT64 and a GUID.
            public ulong Context1, Context2;
            public IntPtr Reserved;
            public ulong Id;
            public Value EffectiveWeight;
        }

        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmEngineOpen0(IntPtr server, uint auth, IntPtr identity, ref Session session, out IntPtr handle);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmEngineClose0(IntPtr handle);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmSubLayerAdd0(IntPtr handle, ref Sublayer layer, IntPtr security);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmFilterAdd0(IntPtr handle, ref Filter filter, IntPtr security, out ulong id);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmFilterGetByKey0(IntPtr handle, ref Guid key, out IntPtr filter);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmFilterDeleteByKey0(IntPtr handle, ref Guid key);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmTransactionBegin0(IntPtr handle, uint flags);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmTransactionCommit0(IntPtr handle);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern uint FwpmTransactionAbort0(IntPtr handle);
        [DllImport("fwpuclnt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint FwpmGetAppIdFromFileName0(string executable, out IntPtr appId);
        [DllImport("fwpuclnt.dll", ExactSpelling = true)]
        private static extern void FwpmFreeMemory0(ref IntPtr pointer);
        [DllImport("iphlpapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint ConvertInterfaceAliasToLuid(string alias, out ulong luid);

        private InternetGuard(bool temporary)
        {
            if (IntPtr.Size != 8) throw new PlatformNotSupportedException("Windows x64 is required.");
            var session = new Session { Display = new Display { Name = "VPNSoft" }, Flags = temporary ? 1u : 0u, Wait = 5000 };
            Check(FwpmEngineOpen0(IntPtr.Zero, 10, IntPtr.Zero, ref session, out engine), "open filter engine");
        }

        public void Dispose()
        {
            if (engine == IntPtr.Zero) return;
            FwpmEngineClose0(engine);
            engine = IntPtr.Zero;
        }

        private static void Check(uint status, string operation)
        {
            if (status != 0) throw new Win32Exception(unchecked((int)status),
                "Windows Filtering Platform: " + operation + " (0x" + status.ToString("X8") + ")");
        }

        private void Transaction(System.Action set)
        {
            Check(FwpmTransactionBegin0(engine, 0), "begin transaction");
            try {
                set();
                Check(FwpmTransactionCommit0(engine), "commit transaction");
            } catch {
                FwpmTransactionAbort0(engine);
                throw;
            }
        }

        private void AddSublayer()
        {
            var layer = new Sublayer {
                Key = SublayerKey, Display = new Display { Name = "VPNSoft internet protection" },
                Flags = Persistent, Weight = 0xfff0
            };
            uint status = FwpmSubLayerAdd0(engine, ref layer, IntPtr.Zero);
            if (status != AlreadyExists) Check(status, "add VPNSoft sublayer");
        }

        private static Guid BaseKey(int family, bool inbound, uint flags, int rule)
        {
            byte[] data = SublayerKey.ToByteArray();
            data[15] = (byte)(1 + 16 * (flags - 1) + 8 * family + (inbound ? 4 : 0) + rule);
            return new Guid(data);
        }

        private static Guid ApplicationKey(int family, bool inbound, uint flags, int slot)
        {
            byte[] data = SublayerKey.ToByteArray();
            data[14] = (byte)(slot + 1);
            data[15] = (byte)(0x40 + 4 * (flags - 1) + 2 * family + (inbound ? 1 : 0));
            return new Guid(data);
        }

        private static Condition Number(Guid field, uint type, uint number, uint match = 0)
        {
            return new Condition { Field = field, Match = match, Value = new Value { Type = type, Number = number } };
        }

        private static Condition Pointer(Guid field, uint type, IntPtr pointer)
        {
            return new Condition { Field = field, Value = new Value { Type = type, Pointer = pointer } };
        }

        private void Add(Guid layer, Guid key, uint flags, bool permit, string name, params Condition[] conditions)
        {
            AddWeighted(layer, key, flags, permit, permit ? 12u : 1u, name, conditions);
        }

        private void AddWeighted(Guid layer, Guid key, uint flags, bool permit, uint weight, string name, params Condition[] conditions)
        {
            var size = Marshal.SizeOf(typeof(Condition));
            IntPtr memory = conditions.Length > 0 ? Marshal.AllocHGlobal(conditions.Length * size) : IntPtr.Zero;
            try {
                for (int i = 0; i < conditions.Length; i++)
                    Marshal.StructureToPtr(conditions[i], IntPtr.Add(memory, i * size), false);
                var filter = new Filter {
                    Key = key, Layer = layer, Sublayer = SublayerKey, Flags = flags,
                    Display = new Display { Name = "VPNSoft: " + name },
                    Weight = new Value { Type = 1, Number = weight },
                    Action = new Action { Type = permit ? Permit : Block },
                    Count = (uint)conditions.Length, Conditions = memory
                };
                ulong id;
                Check(FwpmFilterAdd0(engine, ref filter, IntPtr.Zero, out id), "add " + name + " (flags " + flags + ")");
            } finally { Marshal.FreeHGlobal(memory); }
        }

        private bool Contains(Guid key)
        {
            IntPtr filter;
            uint status = FwpmFilterGetByKey0(engine, ref key, out filter);
            if (status == NotFound) return false;
            Check(status, "read VPNSoft filter");
            FwpmFreeMemory0(ref filter);
            return true;
        }

        public static bool IsBlocked() { return PolicyScope() != "off"; }

        public static string PolicyScope()
        {
            using (var guard = new InternetGuard(false)) {
                int all = 0, selected = 0;
                for (int family = 0; family < 2; family++) {
                    foreach (bool inbound in new[] { false, true }) {
                        if (guard.Contains(BaseKey(family, inbound, Persistent, 0))) all++;
                        if (guard.Contains(ApplicationKey(family, inbound, Persistent, 0))) selected++;
                    }
                }
                if (all == 0 && selected == 0) return "off";
                if (all == 4 && selected == 0) return "all";
                if (all == 0 && selected == 4) return "selected";
                throw new InvalidOperationException("VPNSoft filter policy is incomplete.");
            }
        }

        private bool Remove(Guid key)
        {
            uint status = FwpmFilterDeleteByKey0(engine, ref key);
            if (status == NotFound) return false;
            Check(status, "remove VPNSoft filter");
            return true;
        }

        private void WritePolicy(string scope, List<IntPtr> appIds)
        {
            for (uint flags = Persistent; flags <= BootTime; flags++) {
                for (int family = 0; family < 2; family++) {
                    foreach (bool inbound in new[] { false, true }) {
                        Guid layer = inbound ? Accept[family] : Connect[family];
                        for (int rule = 0; rule < 3; rule++) Remove(BaseKey(family, inbound, flags, rule));
                        for (int slot = 0; slot < MaxApplications; slot++)
                            if (!Remove(ApplicationKey(family, inbound, flags, slot))) break;
                        if (scope == "off") continue;
                        if (scope == "all") Add(layer, BaseKey(family, inbound, flags, 0), flags, false, "block outside VPN");
                        for (int slot = 0; slot < appIds.Count; slot++)
                            AddWeighted(layer, ApplicationKey(family, inbound, flags, slot), flags, false, 14, "block selected application outside verified VPN",
                                Pointer(Application, 12, appIds[slot]));
                        if (scope != "all") continue;
                        Add(layer, BaseKey(family, inbound, flags, 1), flags, true, "local loopback",
                            Number(Flags, 3, 1, 6));
                        Add(layer, BaseKey(family, inbound, flags, 2), flags, true, "DHCP",
                            Number(Protocol, 1, 17), Number(LocalPort, 2, family == 0 ? 68u : 546u),
                            Number(RemotePort, 2, family == 0 ? 67u : 547u));
                    }
                }
            }
        }

        public static void SetBlocked(bool enable)
        {
            SetPolicy(enable ? "all" : "off", new string[0]);
        }

        public static void SetPolicy(string scope, string[] executablePaths)
        {
            if (scope != "off" && scope != "all" && scope != "selected") throw new ArgumentOutOfRangeException("scope");
            if (scope == "selected" && (executablePaths.Length == 0 || executablePaths.Length > MaxApplications))
                throw new ArgumentOutOfRangeException("executablePaths");
            using (var guard = new InternetGuard(false)) {
                var ids = new List<IntPtr>();
                try {
                    if (scope == "selected") {
                        foreach (string executable in executablePaths) {
                            IntPtr appId;
                            Check(FwpmGetAppIdFromFileName0(executable, out appId), "identify selected application");
                            ids.Add(appId);
                        }
                    }
                    guard.Transaction(() => {
                        if (scope != "off") guard.AddSublayer();
                        guard.WritePolicy(scope, ids);
                    });
                } finally {
                    foreach (IntPtr id in ids) {
                        IntPtr appId = id;
                        FwpmFreeMemory0(ref appId);
                    }
                }
            }
        }

        public static InternetGuard OpenForTunnel(string executable, string[] endpoints)
        {
            return OpenForTunnel(new[] { new KeyValuePair<string, string[]>(executable, endpoints) });
        }

        public static InternetGuard OpenForTunnel(IEnumerable<KeyValuePair<string, string[]>> engines)
        {
            using (var management = new InternetGuard(false)) management.AddSublayer();
            var guard = new InternetGuard(true);
            try {
                guard.Transaction(() => {
                    foreach (var engine in engines) {
                        IntPtr appId;
                        Check(FwpmGetAppIdFromFileName0(engine.Key, out appId), "identify VPN engine");
                        try {
                            foreach (string endpoint in engine.Value) guard.AllowEndpoint(appId, endpoint);
                        } finally { FwpmFreeMemory0(ref appId); }
                    }
                });
                return guard;
            } catch {
                guard.Dispose();
                throw;
            }
        }

        private void AllowEndpoint(IntPtr appId, string endpoint)
        {
            string[] parts = endpoint.Split('|');
            ushort port;
            IPAddress address;
            if (parts.Length != 2 || !IPAddress.TryParse(parts[0], out address) ||
                !ushort.TryParse(parts[1], out port) || port == 0) throw new FormatException("Invalid VPN endpoint.");
            byte[] bytes = address.GetAddressBytes();
            bool ipv4 = address.AddressFamily == AddressFamily.InterNetwork;
            IntPtr memory = ipv4 ? IntPtr.Zero : Marshal.AllocHGlobal(bytes.Length);
            try {
                Condition remote;
                if (ipv4) {
                    uint ip = ((uint)bytes[0] << 24) | ((uint)bytes[1] << 16) | ((uint)bytes[2] << 8) | bytes[3];
                    remote = Number(RemoteAddress, 3, ip);
                } else {
                    Marshal.Copy(bytes, 0, memory, bytes.Length);
                    remote = Pointer(RemoteAddress, 11, memory);
                }
                int family = ipv4 ? 0 : 1;
                foreach (Guid layer in new[] { Connect[family], Accept[family] })
                    Add(layer, Guid.NewGuid(), 0, true, "VPN server",
                        Pointer(Application, 12, appId), remote, Number(RemotePort, 2, port));
            } finally { Marshal.FreeHGlobal(memory); }
        }

        public void AllowTunnelInterface(string alias)
        {
            AllowTunnelInterface(alias, 12, false);
        }

        private void AllowTunnelInterface(string alias, uint weight, bool ipv4Only)
        {
            ulong luid;
            Check(ConvertInterfaceAliasToLuid(alias, out luid), "identify TUN interface");
            IntPtr memory = Marshal.AllocHGlobal(sizeof(ulong));
            Marshal.WriteInt64(memory, unchecked((long)luid));
            try {
                Transaction(() => {
                    for (int family = 0; family < (ipv4Only ? 1 : 2); family++) {
                        AddWeighted(Connect[family], Guid.NewGuid(), 0, true, weight, "TUN route", Pointer(NextHop, 4, memory));
                        AddWeighted(Accept[family], Guid.NewGuid(), 0, true, weight, "TUN interface", Pointer(LocalInterface, 4, memory));
                    }
                });
            } finally { Marshal.FreeHGlobal(memory); }
        }

        public static InternetGuard OpenForVerifiedTunnel(string alias, bool ipv4Only)
        {
            var guard = new InternetGuard(true);
            try {
                guard.AllowTunnelInterface(alias, 15, ipv4Only);
                return guard;
            } catch {
                guard.Dispose();
                throw;
            }
        }

    }
}
