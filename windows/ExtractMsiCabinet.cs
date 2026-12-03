using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

public static class ExtractMsiCabinet
{
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    private static extern uint MsiOpenDatabase(string path, IntPtr persistence, out uint handle);
    [DllImport("msi.dll", CharSet = CharSet.Unicode)]
    private static extern uint MsiDatabaseOpenView(uint db, string query, out uint view);
    [DllImport("msi.dll")]
    private static extern uint MsiViewExecute(uint view, uint record);
    [DllImport("msi.dll")]
    private static extern uint MsiViewFetch(uint view, out uint record);
    [DllImport("msi.dll")]
    private static extern uint MsiRecordReadStream(uint record, int field, byte[] bytes, ref uint size);
    [DllImport("msi.dll")]
    private static extern uint MsiCloseHandle(uint handle);

    private static void Check(uint status)
    {
        if (status != 0) throw new Win32Exception((int)status);
    }

    public static void Read(string file, string destination)
    {
        uint db = 0, view = 0, record = 0;
        try {
            Check(MsiOpenDatabase(file, IntPtr.Zero, out db));
            Check(MsiDatabaseOpenView(db, "SELECT `Data` FROM `_Streams` WHERE `Name`='cab1.cab'", out view));
            Check(MsiViewExecute(view, 0));
            Check(MsiViewFetch(view, out record));
            using (var output = File.Create(destination)) {
                var buffer = new byte[65536];
                for (;;) {
                    uint length = (uint)buffer.Length;
                    Check(MsiRecordReadStream(record, 1, buffer, ref length));
                    if (length == 0) break;
                    output.Write(buffer, 0, (int)length);
                }
            }
        } finally {
            if (record != 0) MsiCloseHandle(record);
            if (view != 0) MsiCloseHandle(view);
            if (db != 0) MsiCloseHandle(db);
        }
    }
}
