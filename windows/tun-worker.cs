using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace VPNSoft
{
    public static class TunWorker
    {
        private const uint CreateSuspended = 0x4;
        private const uint CreateNewProcessGroup = 0x200;
        private const uint ControlBreak = 1;
        private const uint KillOnJobClose = 0x2000;
        private const uint WaitTimeout = 258;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Startup
        {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
            public short Show, ReservedSize;
            public IntPtr ReservedData, StandardInput, StandardOutput, StandardError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Child
        {
            public IntPtr Process, Thread;
            public uint ProcessId, ThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobLimits
        {
            public long PerProcessTime, PerJobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
            IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits settings, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GenerateConsoleCtrlEvent(uint control, uint group);
        [DllImport("kernel32.dll")]
        private static extern uint GetConsoleProcessList(uint[] processes, uint count);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AllocConsole();
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetConsoleWindow();
        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr window, int command);
        [DllImport("iphlpapi.dll")]
        private static extern uint GetBestInterface(uint destination, out uint index);

        public static void Run(int ownerId, string engine, string directory, string adapter, bool protectedRoute)
        {
            string config = Path.Combine(directory, "tun.json");
            string stop = Path.Combine(directory, "stop");
            string state = Path.Combine(directory, "state");
            if (!Directory.Exists(directory) || File.Exists(stop)) return;
            Child child = new Child();
            IntPtr job = IntPtr.Zero;
            InternetGuard guard = null;
            string result = "stopped";
            try {
                using (Process owner = Process.GetProcessById(ownerId)) {
                    // Keep a handle to the original process even if Windows later reuses its PID.
                    IntPtr ownerHandle = owner.Handle;
                    if (WaitForSingleObject(ownerHandle, 0) == 0 || File.Exists(stop)) return;
                    if (protectedRoute) {
                        guard = InternetGuard.OpenForTunnel(Path.Combine(Path.GetDirectoryName(engine), "xray.exe"),
                            File.ReadAllLines(Path.Combine(directory, "endpoints"), Encoding.UTF8));
                        File.WriteAllText(state, "armed");
                        while (!File.Exists(config)) {
                            if (File.Exists(stop) || WaitForSingleObject(ownerHandle, 150) != WaitTimeout) return;
                        }
                    }
                    if (!File.Exists(config) || File.Exists(stop)) return;
                    if (GetConsoleProcessList(new uint[2], 2) == 0) {
                        if (!AllocConsole()) throw new Win32Exception(Marshal.GetLastWin32Error());
                        ShowWindow(GetConsoleWindow(), 0);
                    }
                    job = CreateJobObject(IntPtr.Zero, null);
                    JobLimits limits = new JobLimits { Flags = KillOnJobClose };
                    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits)))) {
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    }
                    Startup startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)) };
                    var command = new StringBuilder("\"" + engine + "\" run -c \"" + config + "\"");
                    if (!CreateProcess(engine, command, IntPtr.Zero, IntPtr.Zero, false, CreateNewProcessGroup | CreateSuspended,
                        IntPtr.Zero, Path.GetDirectoryName(engine), ref startup, out child)
                        || !AssignProcessToJobObject(job, child.Process) || ResumeThread(child.Thread) == uint.MaxValue) {
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    }
                    File.WriteAllText(state, "starting");
                    bool ready = false;
                    while (!File.Exists(stop) && File.Exists(config) && WaitForSingleObject(ownerHandle, 0) == WaitTimeout) {
                        if (WaitForSingleObject(child.Process, 150) != WaitTimeout) {
                            result = "exited";
                            break;
                        }
                        if (!ready && OwnsRoute(adapter)) {
                            if (guard != null) guard.AllowTunnelInterface(adapter);
                            ready = true;
                            File.WriteAllText(state, "ready");
                        }
                    }
                }
            } catch (Exception error) {
                var win32 = error as Win32Exception;
                result = win32 == null ? "error" : "error:" + win32.NativeErrorCode;
            } finally {
                // Drop the permits before closing the VPN adapter. Persistent block rules stay in effect.
                if (guard != null) guard.Dispose();
                if (child.Process != IntPtr.Zero) {
                    if (WaitForSingleObject(child.Process, 0) == WaitTimeout) {
                        GenerateConsoleCtrlEvent(ControlBreak, child.ProcessId);
                        if (WaitForSingleObject(child.Process, 6000) == WaitTimeout) {
                            TerminateProcess(child.Process, 1);
                            WaitForSingleObject(child.Process, 3000);
                        }
                    }
                    CloseHandle(child.Process);
                    CloseHandle(child.Thread);
                }
                if (job != IntPtr.Zero) CloseHandle(job);
                if (Directory.Exists(directory)) File.WriteAllText(state, result);
            }
        }

        internal static bool OwnsRoute(string adapter)
        {
            return NetworkInterface.GetAllNetworkInterfaces().Any(item => {
                if (item.Name != adapter || item.OperationalStatus != OperationalStatus.Up) return false;
                var ipv4 = item.GetIPProperties().GetIPv4Properties();
                if (ipv4 == null) return false;
                uint found;
                return (GetBestInterface(0x01010101, out found) == 0 && ipv4.Index == found)
                    || (GetBestInterface(0x08080808, out found) == 0 && ipv4.Index == found);
            });
        }
    }
}
