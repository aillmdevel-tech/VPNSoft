        private static Guid ProxyKey(string executable, int index)
        {
            using (var hash = System.Security.Cryptography.SHA256.Create())
            {
                var name = "VPNSoft-Claude-Vilnius/" + executable.ToLowerInvariant() + "/" + index;
                var bytes = hash.ComputeHash(System.Text.Encoding.UTF8.GetBytes(name));
                var key = new byte[16];
                Array.Copy(bytes, key, key.Length);
                return new Guid(key);
            }
        }

        public static void SetProxyOnly(string[] executables, bool enabled)
        {
            using (var guard = new InternetGuard(false))
            {
                guard.Transaction(() =>
                {
                    if (enabled) guard.AddSublayer();
                    foreach (var executable in executables)
                    {
                        for (var index = 0; index < 4; index++)
                            guard.Remove(ProxyKey(executable, index));
                        if (!enabled) continue;

                        IntPtr appId;
                        Check(FwpmGetAppIdFromFileName0(executable, out appId), "identify Claude Code");
                        try
                        {
                            const uint notEqual = 10;
                            const uint tcp = 6;
                            const uint proxyAddress = 0x7f000001;
                            const uint proxyPort = 17733;
                            var application = Pointer(Application, 12, appId);
                            guard.Add(Connect[0], ProxyKey(executable, 0), Persistent, false,
                                "Claude Code outside local address", application,
                                Number(RemoteAddress, 3, proxyAddress, notEqual));
                            guard.Add(Connect[0], ProxyKey(executable, 1), Persistent, false,
                                "Claude Code outside proxy port", application,
                                Number(RemotePort, 2, proxyPort, notEqual));
                            guard.Add(Connect[0], ProxyKey(executable, 2), Persistent, false,
                                "Claude Code non-TCP", application, Number(Protocol, 1, tcp, notEqual));
                            guard.Add(Connect[1], ProxyKey(executable, 3), Persistent, false,
                                "Claude Code IPv6", application);
                        }
                        finally { FwpmFreeMemory0(ref appId); }
                    }
                });
            }
        }
