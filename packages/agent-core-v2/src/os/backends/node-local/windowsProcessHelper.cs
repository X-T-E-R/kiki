using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class WindowsProcessHelper
{
    [StructLayout(LayoutKind.Sequential)]
    struct Startup
    {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedData, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public uint pid, tid;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits
    {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minimum, maximum;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters
    {
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits
    {
        public BasicLimits limits;
        public IoCounters io;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Accounting
    {
        public long user, kernel, totalUser, totalKernel;
        public uint faults, total, active, terminated;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileZeroDataInformation
    {
        public long FileOffset;
        public long BeyondFinalZero;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileBasicInfo
    {
        public long CreationTime;
        public long LastAccessTime;
        public long LastWriteTime;
        public long ChangeTime;
        public uint FileAttributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public uint CreationTimeLow;
        public uint CreationTimeHigh;
        public uint LastAccessTimeLow;
        public uint LastAccessTimeHigh;
        public uint LastWriteTimeLow;
        public uint LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    const uint FSCTL_SET_SPARSE = 0x000900C4;
    const uint FSCTL_SET_ZERO_DATA = 0x000980C8;
    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint FILE_READ_ATTRIBUTES = 0x0080;
    const uint FILE_WRITE_ATTRIBUTES = 0x0100;
    const uint OPEN_EXISTING = 3;
    const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
    const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    const uint FILE_ATTRIBUTE_SPARSE_FILE = 0x00000200;
    const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    const uint FILE_FLAG_SEQUENTIAL_SCAN = 0x08000000;
    const uint MOVEFILE_REPLACE_EXISTING = 0x00000001;
    const uint MOVEFILE_WRITE_THROUGH = 0x00000008;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint STILL_ACTIVE = 259;

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting value, int size, IntPtr returnedSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string application, string command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, uint code);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string lpFileName, uint dwDesiredAccess, FileShare dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle hDevice, uint dwIoControlCode, IntPtr lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle hDevice, uint dwIoControlCode, ref FileZeroDataInformation lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetCompressedFileSizeW(string lpFileName, out uint lpFileSizeHigh);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint GetFileAttributesW(string lpFileName);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out ByHandleFileInformation lpFileInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle hFile, int FileInformationClass, out FileBasicInfo lpFileInformation, uint dwBufferSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle hFile, int FileInformationClass, ref FileBasicInfo lpFileInformation, uint dwBufferSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FlushFileBuffers(SafeFileHandle hFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr hProcess, out long lpCreationTime, out long lpExitTime, out long lpKernelTime, out long lpUserTime);

    static void Check(bool success, string operation)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    static void Send(StreamWriter writer, string message)
    {
        lock (writer) writer.WriteLine(message);
    }

    static void Failure(StreamWriter writer, string phase, Exception error)
    {
        var native = error as Win32Exception;
        Send(writer, "error:" + phase + ":" + (native == null ? 0 : native.NativeErrorCode) + ":" + Convert.ToBase64String(Encoding.UTF8.GetBytes(error.Message)));
    }

    static string LongPath(string path)
    {
        string normalized = path.Replace('/', '\\');
        if (normalized.StartsWith(@"\\?\")) return normalized;
        if (normalized.StartsWith(@"\\")) return @"\\?\UNC\" + normalized.Substring(2);
        return @"\\?\" + normalized;
    }

    static long AllocatedBytes(string path)
    {
        string lp = LongPath(path);
        uint high;
        uint low = GetCompressedFileSizeW(lp, out high);
        int err = Marshal.GetLastWin32Error();
        if (low == 0xFFFFFFFFu && err != 0) throw new Win32Exception(err, "GetCompressedFileSizeW");
        return ((long)high << 32) | (long)low;
    }

    static int IsSparse(string path)
    {
        string lp = LongPath(path);
        uint attrs = GetFileAttributesW(lp);
        if (attrs == INVALID_FILE_ATTRIBUTES)
        {
            int err = Marshal.GetLastWin32Error();
            if (err == 2 || err == 3) return 0;
            throw new Win32Exception(err, "GetFileAttributesW");
        }
        return (attrs & FILE_ATTRIBUTE_SPARSE_FILE) != 0 ? 1 : 0;
    }

    static void ReplaceAtomic(string srcPath, string dstPath)
    {
        string src = LongPath(srcPath);
        string dst = LongPath(dstPath);
        int lastErr = 0;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            if (MoveFileExW(src, dst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return;
            lastErr = Marshal.GetLastWin32Error();
            if (lastErr != 5 && lastErr != 32) break;
            Thread.Sleep(10 * (attempt + 1));
        }
        throw new Win32Exception(lastErr, "MoveFileExW");
    }

    static string GetTimes(string path)
    {
        string lp = LongPath(path);
        using (SafeFileHandle handle = CreateFileW(lp, FILE_READ_ATTRIBUTES, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero))
        {
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateFileW");
            FileBasicInfo basic;
            if (!GetFileInformationByHandleEx(handle, 0, out basic, (uint)Marshal.SizeOf(typeof(FileBasicInfo))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetFileInformationByHandleEx");
            return basic.CreationTime + "\t" + basic.LastAccessTime + "\t" + basic.LastWriteTime + "\t" + basic.ChangeTime;
        }
    }

    static void SetTimes(string path, long c, long a, long w, long ch)
    {
        string lp = LongPath(path);
        using (SafeFileHandle handle = CreateFileW(lp, GENERIC_WRITE | FILE_WRITE_ATTRIBUTES, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero))
        {
            if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateFileW");
            if (!FlushFileBuffers(handle))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "FlushFileBuffers");
            FileBasicInfo basic;
            if (!GetFileInformationByHandleEx(handle, 0, out basic, (uint)Marshal.SizeOf(typeof(FileBasicInfo))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetFileInformationByHandleEx");
            basic.CreationTime = c;
            basic.LastAccessTime = a;
            basic.LastWriteTime = w;
            basic.ChangeTime = ch;
            basic.FileAttributes = 0;
            if (!SetFileInformationByHandle(handle, 0, ref basic, (uint)Marshal.SizeOf(typeof(FileBasicInfo))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetFileInformationByHandle");
        }
    }

    static string PunchRanges(string path, string rangeSpec)
    {
        string lp = LongPath(path);
        long before;
        try
        {
            before = AllocatedBytes(path);
        }
        catch (Exception ex)
        {
            return "pre_err\tallocated_before:" + ex.Message.Replace("\r", " ").Replace("\n", " ");
        }

        SafeFileHandle handle = CreateFileW(lp, GENERIC_READ | GENERIC_WRITE | FILE_WRITE_ATTRIBUTES, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            int openErr = Marshal.GetLastWin32Error();
            return "pre_err\topen:" + openErr + ":" + new Win32Exception(openErr).Message.Replace("\r", " ").Replace("\n", " ");
        }

        FileBasicInfo savedBasic;
        bool hasSavedBasic = false;
        string mutErr = null;
        try
        {
            if (!GetFileInformationByHandleEx(handle, 0, out savedBasic, (uint)Marshal.SizeOf(typeof(FileBasicInfo))))
            {
                int infoErr = Marshal.GetLastWin32Error();
                return "pre_err\tget_basic_info:" + infoErr + ":" + new Win32Exception(infoErr).Message.Replace("\r", " ").Replace("\n", " ");
            }
            hasSavedBasic = true;
            savedBasic.FileAttributes = 0;

            uint bytesReturned;
            if (!DeviceIoControl(handle, FSCTL_SET_SPARSE, IntPtr.Zero, 0, IntPtr.Zero, 0, out bytesReturned, IntPtr.Zero))
            {
                int sparseErr = Marshal.GetLastWin32Error();
                return "pre_err\tset_sparse:" + sparseErr + ":" + new Win32Exception(sparseErr).Message.Replace("\r", " ").Replace("\n", " ");
            }

            try
            {
                if (!string.IsNullOrEmpty(rangeSpec))
                {
                    string[] items = rangeSpec.Split(',');
                    uint infoSize = (uint)Marshal.SizeOf(typeof(FileZeroDataInformation));
                    foreach (string item in items)
                    {
                        if (string.IsNullOrEmpty(item)) continue;
                        string[] bounds = item.Split(':');
                        FileZeroDataInformation zeroInfo = new FileZeroDataInformation();
                        zeroInfo.FileOffset = long.Parse(bounds[0]);
                        zeroInfo.BeyondFinalZero = long.Parse(bounds[1]);
                        if (!DeviceIoControl(handle, FSCTL_SET_ZERO_DATA, ref zeroInfo, infoSize, IntPtr.Zero, 0, out bytesReturned, IntPtr.Zero))
                        {
                            int zeroErr = Marshal.GetLastWin32Error();
                            mutErr = "zero_data:" + zeroErr + ":" + new Win32Exception(zeroErr).Message;
                            break;
                        }
                    }
                }
            }
            catch (Exception loopEx)
            {
                mutErr = "zero_loop:" + loopEx.Message;
            }
            finally
            {
                if (!FlushFileBuffers(handle))
                {
                    int flushErr = Marshal.GetLastWin32Error();
                    if (mutErr == null) mutErr = "flush:" + flushErr + ":" + new Win32Exception(flushErr).Message;
                }
                if (hasSavedBasic && !SetFileInformationByHandle(handle, 0, ref savedBasic, (uint)Marshal.SizeOf(typeof(FileBasicInfo))))
                {
                    int timeErr = Marshal.GetLastWin32Error();
                    if (mutErr == null) mutErr = "restore_times:" + timeErr + ":" + new Win32Exception(timeErr).Message;
                }
            }
        }
        finally
        {
            handle.Dispose();
        }

        if (mutErr != null)
            return "mut_err\t" + mutErr.Replace("\r", " ").Replace("\n", " ");

        try
        {
            long after = AllocatedBytes(path);
            return "ok\t" + before + "\t" + after;
        }
        catch (Exception afterEx)
        {
            return "mut_err\tallocated_after:" + afterEx.Message.Replace("\r", " ").Replace("\n", " ");
        }
    }

    static string ProcessCreationFileTime(uint pid)
    {
        IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProc == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            if (err == 87) return "dead";
            if (err == 5) return "denied";
            throw new Win32Exception(err, "OpenProcess");
        }
        try
        {
            uint exitCode;
            if (GetExitCodeProcess(hProc, out exitCode) && exitCode != STILL_ACTIVE)
                return "dead";
            long creation, exit, kernel, user;
            Check(GetProcessTimes(hProc, out creation, out exit, out kernel, out user), "GetProcessTimes");
            return creation.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        finally
        {
            CloseHandle(hProc);
        }
    }

    [DllImport("iphlpapi.dll")]
    static extern int GetExtendedTcpTable([Out] byte[] table, ref int size, bool order, int family, int tableClass, int reserved);

    static int TcpPort(byte[] table, int offset)
    {
        return (table[offset] << 8) | table[offset + 1];
    }

    static string TcpOwner(string host, int port, int peerPort)
    {
        const int AF_INET = 2, AF_INET6 = 23, TCP_TABLE_OWNER_PID_ALL = 5, ERROR_INSUFFICIENT_BUFFER = 122;
        const int LISTEN = 2, ESTABLISHED = 5;
        uint owner = 0, peer = 0;
        string address = null;
        foreach (int family in new[] { AF_INET, AF_INET6 })
        {
            bool v6 = family == AF_INET6;
            string target = host == "localhost" ? (v6 ? "::1" : "127.0.0.1") : host;
            if (target.Contains(":") != v6) continue;
            int size = 0, result;
            byte[] table = null;
            while ((result = GetExtendedTcpTable(table, ref size, false, family, TCP_TABLE_OWNER_PID_ALL, 0)) == ERROR_INSUFFICIENT_BUFFER)
                table = new byte[size];
            if (result != 0) throw new Win32Exception(result);
            int count = BitConverter.ToInt32(table, 0);
            int rowSize = v6 ? 56 : 24;
            for (int i = 0, row = 4; i < count; i++, row += rowSize)
            {
                if (TcpPort(table, row + (v6 ? 20 : 8)) != port) continue;
                int state = BitConverter.ToInt32(table, row + (v6 ? 48 : 0));
                byte[] bytes = new byte[v6 ? 16 : 4];
                Buffer.BlockCopy(table, row + (v6 ? 0 : 4), bytes, 0, bytes.Length);
                string ip = new IPAddress(bytes).ToString();
                uint pid = BitConverter.ToUInt32(table, row + rowSize - 4);
                if (state == LISTEN && (ip == target || ip == (v6 ? "::" : "0.0.0.0")))
                {
                    if (owner != 0 && owner != pid) return "";
                    owner = pid;
                    address = target;
                }
                if (peerPort != 0 && state == ESTABLISHED && ip == target && TcpPort(table, row + (v6 ? 44 : 16)) == peerPort)
                {
                    if (peer != 0 && peer != pid) return "";
                    peer = pid;
                }
            }
        }
        if (owner == 0 || (peerPort != 0 && owner != peer)) return "";
        string created = ProcessCreationFileTime(owner);
        return created == "dead" || created == "denied" ? "" : address + "\t" + owner + ":" + created;
    }

    static int RunSparseWorker()
    {
        var utf8NoBom = new UTF8Encoding(false);
        using (var reader = new StreamReader(Console.OpenStandardInput(), utf8NoBom))
        using (var writer = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom))
        {
            writer.AutoFlush = true;
            writer.WriteLine("ready\tsparse-v1");
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                if (line.Length == 0) continue;
                try
                {
                    string[] parts = line.Split('\t');
                    string cmd = parts[0];
                    if (cmd == "ping")
                    {
                        writer.WriteLine("ok\t1");
                        continue;
                    }
                    if (cmd == "tcpowner")
                    {
                        writer.WriteLine("ok\t" + TcpOwner(parts[1], int.Parse(parts[2]), int.Parse(parts[3])));
                        continue;
                    }
                    if (cmd == "proctime")
                    {
                        writer.WriteLine("ok\t" + ProcessCreationFileTime(uint.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture)));
                        continue;
                    }
                    string path = Encoding.UTF8.GetString(Convert.FromBase64String(parts[1]));
                    if (cmd == "size")
                    {
                        writer.WriteLine("ok\t" + AllocatedBytes(path));
                    }
                    else if (cmd == "attrs")
                    {
                        writer.WriteLine("ok\t" + IsSparse(path));
                    }
                    else if (cmd == "replace")
                    {
                        string dst = Encoding.UTF8.GetString(Convert.FromBase64String(parts[2]));
                        ReplaceAtomic(path, dst);
                        writer.WriteLine("ok\t0");
                    }
                    else if (cmd == "gettimes")
                    {
                        writer.WriteLine("ok\t" + GetTimes(path));
                    }
                    else if (cmd == "settimes")
                    {
                        SetTimes(path, long.Parse(parts[2]), long.Parse(parts[3]), long.Parse(parts[4]), long.Parse(parts[5]));
                        writer.WriteLine("ok\t0");
                    }
                    else if (cmd == "punch")
                    {
                        writer.WriteLine(PunchRanges(path, parts[2]));
                    }
                    else
                    {
                        writer.WriteLine("err\tunknown command");
                    }
                }
                catch (Exception ex)
                {
                    writer.WriteLine("err\t" + ex.Message.Replace("\r", " ").Replace("\n", " "));
                }
            }
        }
        return 0;
    }

    static int RunPinnedReader()
    {
        var utf8NoBom = new UTF8Encoding(false);
        using (var reader = new StreamReader(Console.OpenStandardInput(), utf8NoBom))
        using (var errWriter = new StreamWriter(Console.OpenStandardError(), utf8NoBom))
        {
            errWriter.AutoFlush = true;
            string line = reader.ReadLine();
            if (string.IsNullOrEmpty(line))
            {
                errWriter.WriteLine("err\tinvalid_request\tempty");
                return 2;
            }
            string[] parts = line.Split('\t');
            if (parts.Length < 7)
            {
                errWriter.WriteLine("err\tinvalid_request\tfields");
                return 2;
            }
            string mode = parts[0];
            string path = Encoding.UTF8.GetString(Convert.FromBase64String(parts[1]));
            string expectedSha = parts[2];
            string expectedSizeRaw = parts[3];
            string expectedIdentity = parts[4];
            long start = long.Parse(parts[5], System.Globalization.CultureInfo.InvariantCulture);
            long end = long.Parse(parts[6], System.Globalization.CultureInfo.InvariantCulture);
            string lp = LongPath(path);
            using (SafeFileHandle handle = CreateFileW(lp, GENERIC_READ, FileShare.Read, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero))
            {
                if (handle.IsInvalid)
                {
                    int winErr = Marshal.GetLastWin32Error();
                    string code = (winErr == 2 || winErr == 3) ? "not_found" : (winErr == 32 || winErr == 33) ? "sharing_violation" : "open_failed";
                    errWriter.WriteLine("err\t" + code + "\t" + winErr);
                    return 1;
                }
                ByHandleFileInformation info;
                if (!GetFileInformationByHandle(handle, out info))
                {
                    errWriter.WriteLine("err\tstat_failed\t" + Marshal.GetLastWin32Error());
                    return 1;
                }
                if ((info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0)
                {
                    errWriter.WriteLine("err\treparse_or_directory\t" + info.FileAttributes);
                    return 1;
                }
                long fileSize = ((long)info.FileSizeHigh << 32) | (long)info.FileSizeLow;
                string identity = info.VolumeSerialNumber.ToString("x8") + ":" + info.FileIndexHigh.ToString("x8") + ":" + info.FileIndexLow.ToString("x8");
                if (expectedSizeRaw != "-")
                {
                    long expectedSize = long.Parse(expectedSizeRaw, System.Globalization.CultureInfo.InvariantCulture);
                    if (fileSize != expectedSize)
                    {
                        errWriter.WriteLine("err\tsize_mismatch\t" + fileSize);
                        return 1;
                    }
                }
                if (expectedIdentity != "-" && !string.Equals(identity, expectedIdentity, StringComparison.OrdinalIgnoreCase))
                {
                    errWriter.WriteLine("err\tidentity_mismatch\t" + identity);
                    return 1;
                }
                using (var fs = new FileStream(handle, FileAccess.Read, 65536, false))
                using (var sha = SHA256.Create())
                {
                    byte[] buffer = new byte[65536];
                    long hashed = 0;
                    int read;
                    while ((read = fs.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        sha.TransformBlock(buffer, 0, read, null, 0);
                        hashed += read;
                    }
                    sha.TransformFinalBlock(new byte[0], 0, 0);
                    if (hashed != fileSize)
                    {
                        errWriter.WriteLine("err\tshort_read\t" + hashed);
                        return 1;
                    }
                    byte[] hashBytes = sha.Hash;
                    var sb = new StringBuilder(hashBytes.Length * 2);
                    for (int i = 0; i < hashBytes.Length; i++) sb.Append(hashBytes[i].ToString("x2"));
                    string actualSha = sb.ToString();
                    if (expectedSha != "-" && !string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                    {
                        errWriter.WriteLine("err\tdigest_mismatch\t" + actualSha);
                        return 1;
                    }
                    errWriter.WriteLine("ok\t" + actualSha + "\t" + fileSize + "\t" + identity + "\t" + hashed);
                    if (mode == "inspect") return 0;
                    if (mode != "stream")
                    {
                        errWriter.WriteLine("err\tinvalid_mode\t" + mode);
                        return 2;
                    }
                    long rangeStart = start < 0 ? 0 : start;
                    long rangeEnd = end < 0 ? fileSize - 1 : Math.Min(end, fileSize - 1);
                    if (rangeStart >= fileSize || rangeEnd < rangeStart) return 0;
                    fs.Seek(rangeStart, SeekOrigin.Begin);
                    long remaining = rangeEnd - rangeStart + 1;
                    using (var stdout = Console.OpenStandardOutput())
                    {
                        while (remaining > 0)
                        {
                            int toRead = (int)Math.Min((long)buffer.Length, remaining);
                            int got = fs.Read(buffer, 0, toRead);
                            if (got <= 0) return 1;
                            stdout.Write(buffer, 0, got);
                            remaining -= got;
                        }
                        stdout.Flush();
                    }
                    return 0;
                }
            }
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint size, usage, pid;
        public UIntPtr heap;
        public uint moduleId, threads, parentPid;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string file;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32First(SafeFileHandle snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool Process32Next(SafeFileHandle snapshot, ref ProcessEntry entry);

    static void TerminateChildTree(uint pid, Dictionary<uint, List<uint>> children, long snapshotTime, long parentCreated = 0)
    {
        const uint terminate = 1, synchronize = 0x100000;
        IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | terminate | synchronize, false, pid);
        if (handle == IntPtr.Zero && Marshal.GetLastWin32Error() == 87) return;
        Check(handle != IntPtr.Zero, "OpenProcess");
        try
        {
            long created, exited, kernel, user;
            Check(GetProcessTimes(handle, out created, out exited, out kernel, out user), "GetProcessTimes");
            if (created < parentCreated || created > snapshotTime) return;
            if (!TerminateProcess(handle, 1) && WaitForSingleObject(handle, 0) != 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateProcess");
            Check(WaitForSingleObject(handle, 0xffffffff) == 0, "WaitForSingleObject");
            List<uint> nested;
            if (children.TryGetValue(pid, out nested))
            {
                children.Remove(pid);
                foreach (uint child in nested) TerminateChildTree(child, children, snapshotTime, created);
            }
        }
        finally { CloseHandle(handle); }
    }

    static int TerminateChildren(string[] args)
    {
        uint parentPid = uint.Parse(args[1]);
        var targets = new HashSet<uint>();
        for (int i = 2; i < args.Length; i++) targets.Add(uint.Parse(args[i]));
        var children = new Dictionary<uint, List<uint>>();
        const uint snapshotProcesses = 2;
        using (var snapshot = CreateToolhelp32Snapshot(snapshotProcesses, 0))
        {
            Check(!snapshot.IsInvalid, "CreateToolhelp32Snapshot");
            long snapshotTime = DateTime.UtcNow.ToFileTimeUtc();
            var entry = new ProcessEntry { size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            Check(Process32First(snapshot, ref entry), "Process32First");
            do
            {
                List<uint> group;
                if (!children.TryGetValue(entry.parentPid, out group)) children[entry.parentPid] = group = new List<uint>();
                group.Add(entry.pid);
            } while (Process32Next(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception(Marshal.GetLastWin32Error(), "Process32Next");
            List<uint> direct;
            if (children.TryGetValue(parentPid, out direct))
                foreach (uint pid in direct) if (targets.Contains(pid)) TerminateChildTree(pid, children, snapshotTime);
        }
        return 0;
    }

    public static int Main(string[] args)
    {
        if (args.Length >= 3 && args[0] == "--terminate-children")
        {
            try { return TerminateChildren(args); }
            catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
        }
        if (args.Length == 2 && args[0] == "--sparse-worker" && args[1] == "v1") return RunSparseWorker();
        if (args.Length == 2 && args[0] == "--pinned-reader" && args[1] == "v1") return RunPinnedReader();
        if (args.Length != 1) return 2;
        const int UnreleasedExit = 6;
        bool releaseCompleted = false;
        IntPtr job = IntPtr.Zero;
        ProcessInfo child = new ProcessInfo();
        Thread waiter = null;
        var retained = new ManualResetEvent(false);
        var stopWatching = new ManualResetEvent(false);
        try
        {
            var security = new PipeSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
            using (var input = new NamedPipeServerStream(args[0] + "-in", PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, security, HandleInheritability.Inheritable))
            using (var output = new NamedPipeServerStream(args[0] + "-out", PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, security, HandleInheritability.Inheritable))
            using (var errorPipe = new NamedPipeServerStream(args[0] + "-err", PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, security, HandleInheritability.Inheritable))
            using (var pipe = new NamedPipeServerStream(args[0], PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 4096, 4096, security))
            {
                var connection = pipe.BeginWaitForConnection(null, null);
                if (!connection.AsyncWaitHandle.WaitOne(30000)) return 3;
                pipe.EndWaitForConnection(connection);
                connection.AsyncWaitHandle.Close();
                input.WaitForConnection();
                output.WaitForConnection();
                errorPipe.WaitForConnection();
                using (var reader = new StreamReader(pipe, Encoding.UTF8))
                using (var writer = new StreamWriter(pipe, new UTF8Encoding(false)))
                {
                    writer.AutoFlush = true;
                    try
                    {
                        var launch = (reader.ReadLine() ?? "").Split(':');
                        bool ownerLifetime = launch.Length == 5 && launch[4] == "owner-v1";
                        if (launch.Length != 4 && !ownerLifetime) throw new FormatException("Invalid process launch request.");
                        job = CreateJobObject(IntPtr.Zero, null);
                        Check(job != IntPtr.Zero, "CreateJobObject");
                        var limits = new ExtendedLimits();
                        limits.limits.flags = 0x2000;
                        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "SetInformationJobObject");
                        var startup = new Startup();
                        startup.size = Marshal.SizeOf(startup);
                        startup.flags = 0x100;
                        startup.input = input.SafePipeHandle.DangerousGetHandle();
                        startup.output = output.SafePipeHandle.DangerousGetHandle();
                        startup.error = launch[3] == "merge" ? startup.output : errorPipe.SafePipeHandle.DangerousGetHandle();
                        Check(CreateProcess(Encoding.UTF8.GetString(Convert.FromBase64String(launch[0])), Encoding.UTF8.GetString(Convert.FromBase64String(launch[1])), IntPtr.Zero, IntPtr.Zero, true, 0x08000024, IntPtr.Zero, Encoding.UTF8.GetString(Convert.FromBase64String(launch[2])), ref startup, out child), "CreateProcess");
                        Check(AssignProcessToJobObject(job, child.process), "AssignProcessToJobObject");
                        input.Dispose();
                        output.Dispose();
                        errorPipe.Dispose();
                        Check(ResumeThread(child.thread) != 0xffffffff, "ResumeThread");
                        Send(writer, "ready:" + child.pid + (ownerLifetime ? ":owner-v1" : "") + ":release-exit-v2");
                        waiter = new Thread(() =>
                        {
                            WaitForSingleObject(child.process, 0xffffffff);
                            uint code;
                            try
                            {
                                Check(GetExitCodeProcess(child.process, out code), "GetExitCodeProcess");
                                Send(writer, "exit:" + code);
                                if (ownerLifetime && WaitHandle.WaitAny(new WaitHandle[] { retained, stopWatching }) == 0)
                                {
                                    while (!stopWatching.WaitOne(250))
                                    {
                                        Accounting stats;
                                        if (!QueryInformationJobObject(job, 1, out stats, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                                        {
                                            Failure(writer, "watch", new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject"));
                                            break;
                                        }
                                        if (stats.active == 0) { Send(writer, "empty"); break; }
                                    }
                                }
                            }
                            catch (IOException) { }
                            catch (ObjectDisposedException) { }
                        });
                        waiter.IsBackground = true;
                        waiter.Start();
                        string request;
                        while ((request = reader.ReadLine()) != null)
                        {
                            if (request == "kill")
                            {
                                string phase = "terminate";
                                try
                                {
                                    Check(TerminateJobObject(job, 1), "TerminateJobObject");
                                    phase = "verify";
                                    var deadline = Stopwatch.StartNew();
                                    Accounting stats;
                                    do
                                    {
                                        Check(QueryInformationJobObject(job, 1, out stats, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
                                        if (stats.active == 0) break;
                                        Thread.Sleep(10);
                                    } while (deadline.ElapsedMilliseconds < 4000);
                                    Send(writer, "active:" + stats.active);
                                }
                                catch (Exception error) { Failure(writer, phase, error); }
                            }
                            else if (request == "retain" && ownerLifetime)
                            {
                                try
                                {
                                    Accounting stats;
                                    Check(QueryInformationJobObject(job, 1, out stats, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
                                    Send(writer, "active:" + stats.active);
                                    if (stats.active != 0) retained.Set();
                                }
                                catch (Exception error) { Failure(writer, "retain", error); }
                            }
                            else if (request == "release")
                            {
                                try
                                {
                                    limits.limits.flags = 0;
                                    Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)), "ReleaseJob");
                                    releaseCompleted = true;
                                    try { Send(writer, "released"); }
                                    catch (IOException) { }
                                    break;
                                }
                                catch (Exception error) { Failure(writer, "release", error); }
                            }
                        }
                    }
                    catch (Exception error) { Failure(writer, "launch", error); }
                }
            }
            return releaseCompleted ? 0 : UnreleasedExit;
        }
        catch (Exception error)
        {
            if (releaseCompleted && error is IOException) return 0;
            return 4;
        }
        finally
        {
            stopWatching.Set();
            if (child.process != IntPtr.Zero && waiter == null) TerminateProcess(child.process, 1);
            if (waiter != null && WaitForSingleObject(child.process, 0) == 0) waiter.Join(1000);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (waiter != null) waiter.Join(1000);
            retained.Dispose();
            stopWatching.Dispose();
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) CloseHandle(child.process);
        }
    }
}
