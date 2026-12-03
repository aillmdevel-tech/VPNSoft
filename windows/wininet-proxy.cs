using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace VPNSoft
{
    public sealed class ProxySettings
    {
        public int Flags { get; set; }
        public string Server { get; set; }
        public string Bypass { get; set; }
        public string Pac { get; set; }
    }

    public static class WindowsProxy
    {
        private const int PerConnection = 75;
        private const int SettingsChanged = 39;
        private const int Refresh = 37;
        private const int ProxySettingsChanged = 95;
        private const int FlagsOption = 1;
        private const int FlagsUiOption = 10;
        private const int OptionCount = 4;

        [StructLayout(LayoutKind.Explicit)]
        private struct Value
        {
            [FieldOffset(0)] public int Number;
            [FieldOffset(0)] public IntPtr Text;
            [FieldOffset(0)] public System.Runtime.InteropServices.ComTypes.FILETIME Time;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Option
        {
            public int Id;
            public Value Data;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Options
        {
            public int Size;
            public IntPtr Connection;
            public int Count;
            public int ErrorIndex;
            public IntPtr Items;
        }

        [DllImport("wininet.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool InternetQueryOptionW(IntPtr handle, int option, ref Options value, ref int size);

        [DllImport("wininet.dll", EntryPoint = "InternetSetOptionW", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetOptions(IntPtr handle, int option, ref Options value, int size);

        [DllImport("wininet.dll", EntryPoint = "InternetSetOptionW", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool Notify(IntPtr handle, int option, IntPtr value, int size);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GlobalFree(IntPtr memory);

        private static Options AllocateOptions()
        {
            return new Options {
                Size = Marshal.SizeOf(typeof(Options)),
                Count = OptionCount,
                Items = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Option)) * OptionCount)
            };
        }

        private static IntPtr At(Options list, int index)
        {
            return IntPtr.Add(list.Items, Marshal.SizeOf(typeof(Option)) * index);
        }

        private static Option Get(Options list, int index)
        {
            return (Option)Marshal.PtrToStructure(At(list, index), typeof(Option));
        }

        private static string ReadString(Options list, int index)
        {
            return Marshal.PtrToStringUni(Get(list, index).Data.Text) ?? "";
        }

        public static ProxySettings Read()
        {
            try {
                return Read(FlagsUiOption);
            } catch (Win32Exception) {
                return Read(FlagsOption);
            }
        }

        private static ProxySettings Read(int flagsOption)
        {
            Options list = AllocateOptions();
            try {
                for (int index = 0; index < OptionCount; index++) {
                    int option = index == 0 ? flagsOption : FlagsOption + index;
                    Marshal.StructureToPtr(new Option { Id = option }, At(list, index), false);
                }
                int size = list.Size;
                if (!InternetQueryOptionW(IntPtr.Zero, PerConnection, ref list, ref size)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                return new ProxySettings {
                    Flags = Get(list, 0).Data.Number,
                    Server = ReadString(list, 1),
                    Bypass = ReadString(list, 2),
                    Pac = ReadString(list, 3)
                };
            } finally {
                for (int index = 1; index < OptionCount; index++) {
                    IntPtr text = Get(list, index).Data.Text;
                    if (text != IntPtr.Zero) GlobalFree(text);
                }
                Marshal.FreeHGlobal(list.Items);
            }
        }

        public static void Write(int flags, string server, string bypass, string pac)
        {
            Options list = AllocateOptions();
            IntPtr[] strings = new IntPtr[OptionCount - 1];
            string[] values = { server, bypass, pac };
            try {
                Marshal.StructureToPtr(new Option { Id = FlagsOption, Data = new Value { Number = flags } },
                    At(list, 0), false);
                for (int index = 0; index < strings.Length; index++) {
                    strings[index] = Marshal.StringToHGlobalUni(values[index] ?? "");
                    Marshal.StructureToPtr(new Option { Id = FlagsOption + index + 1, Data = new Value { Text = strings[index] } },
                        At(list, index + 1), false);
                }
                if (!SetOptions(IntPtr.Zero, PerConnection, ref list, list.Size)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                Notify(IntPtr.Zero, SettingsChanged, IntPtr.Zero, 0);
                Notify(IntPtr.Zero, ProxySettingsChanged, IntPtr.Zero, 0);
                Notify(IntPtr.Zero, Refresh, IntPtr.Zero, 0);
            } finally {
                foreach (IntPtr value in strings) {
                    if (value != IntPtr.Zero) Marshal.FreeHGlobal(value);
                }
                Marshal.FreeHGlobal(list.Items);
            }
        }
    }
}
