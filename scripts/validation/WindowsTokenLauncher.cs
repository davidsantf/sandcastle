using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

// CI-only: never adjust the caller token, privileges, groups, or filesystem ACLs.
public static class WindowsTokenLauncher
{
    [StructLayout(LayoutKind.Sequential)]
    struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct Luid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)]
    struct LuidAndAttributes { public Luid Id; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong A, B, C, D, E, F; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobAccounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr value, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attributes, int level, int type, out IntPtr duplicate);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, IntPtr value, int size);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeValue(string system, string name, out Luid luid);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessWithTokenW(IntPtr token, uint logonFlags, string application, StringBuilder command, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out JobAccounting value, int size, IntPtr returnedLength);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    static void Check(bool success, string operation) {
        if (!success) throw new InvalidOperationException(operation + ": win32=" + Marshal.GetLastWin32Error());
    }
    static IntPtr Read(IntPtr token, int kind) {
        int size;
        GetTokenInformation(token, kind, IntPtr.Zero, 0, out size);
        if (size <= 0) throw new InvalidOperationException("token-query-size");
        IntPtr memory = Marshal.AllocHGlobal(size);
        try { Check(GetTokenInformation(token, kind, memory, size, out size), "token-query"); return memory; }
        catch { Marshal.FreeHGlobal(memory); throw; }
    }
    static string Sid(IntPtr value) { return new SecurityIdentifier(value).Value; }
    static string TokenSid(IntPtr token, int kind) {
        IntPtr memory = Read(token, kind);
        try { return Sid(Marshal.ReadIntPtr(memory)); }
        finally { Marshal.FreeHGlobal(memory); }
    }
    static string Groups(IntPtr token) {
        IntPtr memory = Read(token, 2);
        try {
            int count = Marshal.ReadInt32(memory);
            int offset = IntPtr.Size == 8 ? 8 : 4;
            int stride = Marshal.SizeOf(typeof(SidAndAttributes));
            var groups = new List<string>();
            for (int i = 0; i < count; i++) {
                var item = (SidAndAttributes)Marshal.PtrToStructure(IntPtr.Add(memory, offset + i * stride), typeof(SidAndAttributes));
                groups.Add(Sid(item.Sid) + ":" + item.Attributes);
            }
            return String.Join(",", groups.OrderBy(x => x, StringComparer.Ordinal));
        } finally { Marshal.FreeHGlobal(memory); }
    }
    static string Privileges(IntPtr token, out bool impersonateEnabled) {
        Luid impersonate;
        Check(LookupPrivilegeValue(null, "SeImpersonatePrivilege", out impersonate), "privilege-query");
        impersonateEnabled = false;
        IntPtr memory = Read(token, 3);
        try {
            int count = Marshal.ReadInt32(memory);
            int stride = Marshal.SizeOf(typeof(LuidAndAttributes));
            var values = new List<string>();
            for (int i = 0; i < count; i++) {
                var item = (LuidAndAttributes)Marshal.PtrToStructure(IntPtr.Add(memory, 4 + i * stride), typeof(LuidAndAttributes));
                values.Add(item.Id.High + ":" + item.Id.Low + ":" + item.Attributes);
                if (item.Id.High == impersonate.High && item.Id.Low == impersonate.Low && (item.Attributes & 2) != 0)
                    impersonateEnabled = true;
            }
            return String.Join(",", values.OrderBy(x => x, StringComparer.Ordinal));
        } finally { Marshal.FreeHGlobal(memory); }
    }
    static string Dacl(IntPtr token) {
        IntPtr memory = Read(token, 6);
        try {
            IntPtr acl = Marshal.ReadIntPtr(memory);
            if (acl == IntPtr.Zero) return "null";
            int size = (ushort)Marshal.ReadInt16(acl, 2);
            byte[] bytes = new byte[size];
            Marshal.Copy(acl, bytes, 0, size);
            return Convert.ToBase64String(bytes);
        } finally { Marshal.FreeHGlobal(memory); }
    }
    static string Snapshot(IntPtr token, bool includeOwner) {
        bool ignored;
        IntPtr type = Read(token, 8);
        IntPtr integrity = Read(token, 25);
        IntPtr session = Read(token, 12);
        try {
            return String.Join("|", new[] {
                TokenSid(token, 1), includeOwner ? TokenSid(token, 4) : "",
                TokenSid(token, 5), Groups(token), Privileges(token, out ignored), Dacl(token),
                Marshal.ReadInt32(type).ToString(), Marshal.ReadInt32(session).ToString(),
                Sid(Marshal.ReadIntPtr(integrity)),
                Marshal.ReadInt32(integrity, IntPtr.Size).ToString()
            });
        } finally {
            Marshal.FreeHGlobal(type); Marshal.FreeHGlobal(integrity); Marshal.FreeHGlobal(session);
        }
    }
    static string Quote(string value) {
        if (value.IndexOfAny(new[] { '"', '\r', '\n', '\0' }) >= 0 || value.EndsWith("\\", StringComparison.Ordinal))
            throw new InvalidOperationException("unsupported-command-argument");
        return "\"" + value + "\"";
    }
    public static bool HasLaunchPrivilege() {
        IntPtr token;
        Check(OpenProcessToken(GetCurrentProcess(), 0x8, out token), "open-query-token");
        try { bool enabled; Privileges(token, out enabled); return enabled; }
        finally { CloseHandle(token); }
    }
    public static bool CleanupVerified { get; private set; }
    public static int Run(string powershell, string childScript, string repository, string output, string mode, int timeoutSeconds) {
        CleanupVerified = false;
        if (mode != "probe" && mode != "targeted" && mode != "full") throw new InvalidOperationException("invalid-mode");
        if (timeoutSeconds < 1 || timeoutSeconds > 3600) throw new InvalidOperationException("invalid-timeout");
        IntPtr original = IntPtr.Zero, duplicate = IntPtr.Zero, job = IntPtr.Zero, environment = IntPtr.Zero;
        ProcessInfo process = new ProcessInfo();
        bool assigned = false, resumed = false;
        string before = null;
        try {
            // QUERY + DUPLICATE only: this handle cannot adjust the original token.
            Check(OpenProcessToken(GetCurrentProcess(), 0xA, out original), "open-original-token");
            before = Snapshot(original, true);
            bool enabled;
            Privileges(original, out enabled);
            if (!enabled) throw new InvalidOperationException("unsupported: SeImpersonatePrivilege is not already enabled; no privilege changes attempted");
            Check(DuplicateTokenEx(original, 0x8B, IntPtr.Zero, 2, 1, out duplicate), "duplicate-token");
            if (Snapshot(duplicate, true) != before) throw new InvalidOperationException("duplicate-security-mismatch");
            IntPtr user = Read(original, 1);
            IntPtr owner = Marshal.AllocHGlobal(IntPtr.Size);
            try {
                Marshal.WriteIntPtr(owner, Marshal.ReadIntPtr(user));
                Check(SetTokenInformation(duplicate, 4, owner, IntPtr.Size), "set-duplicate-owner");
            } finally { Marshal.FreeHGlobal(owner); Marshal.FreeHGlobal(user); }
            if (Snapshot(duplicate, false) != Snapshot(original, false) || TokenSid(duplicate, 4) != TokenSid(original, 1))
                throw new InvalidOperationException("duplicate-security-changed-beyond-owner");
            Console.WriteLine("{\"duplicateUserGroupsPrivilegesDaclUnchanged\":true,\"duplicateOwnerIsUser\":true}");

            var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string name in new[] { "SystemRoot", "WINDIR", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "HOMEDRIVE", "HOMEPATH", "NUMBER_OF_PROCESSORS" }) {
                string value = Environment.GetEnvironmentVariable(name);
                if (value != null) variables[name] = value;
            }
            variables["CI"] = "true";
            variables["TEMP"] = System.IO.Path.Combine(output, "temp");
            variables["TMP"] = variables["TEMP"];
            environment = Marshal.StringToHGlobalUni(String.Join("\0", variables.Select(x => x.Key + "=" + x.Value)) + "\0\0");
            job = CreateJobObject(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "create-owned-job");
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway.
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))), "set-owned-job-limits");
            string command = Quote(powershell) + " -NoProfile -NonInteractive -File " + Quote(childScript) +
                " -Repository " + Quote(repository) + " -OutputDirectory " + Quote(output) + " -Mode " + mode;
            if (command.Length >= 1024) throw new InvalidOperationException("command-too-long");
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
            // Start suspended so containment and token verification precede all child work.
            Check(CreateProcessWithTokenW(duplicate, 0, powershell, new StringBuilder(command), 0x404, environment, repository, ref startup, out process), "launch-owned-child");
            Check(AssignProcessToJobObject(job, process.Process), "contain-owned-child");
            assigned = true;
            IntPtr childToken;
            Check(OpenProcessToken(process.Process, 0x8, out childToken), "query-child-token");
            try {
                if (Snapshot(childToken, true) != Snapshot(duplicate, true))
                    throw new InvalidOperationException("child-token-mismatch");
            } finally { CloseHandle(childToken); }
            Console.WriteLine("{\"childTokenMatchesDuplicate\":true,\"ownedJobAssigned\":true}");
            Check(ResumeThread(process.Thread) != UInt32.MaxValue, "resume-owned-child");
            resumed = true;
            uint wait = WaitForSingleObject(process.Process, (uint)timeoutSeconds * 1000);
            if (wait == 258) throw new InvalidOperationException("owned-child-timeout");
            Check(wait == 0, "wait-owned-child");
            uint exitCode;
            Check(GetExitCodeProcess(process.Process, out exitCode), "child-exit-code");
            return checked((int)exitCode);
        } finally {
            try {
                if (process.Process != IntPtr.Zero) {
                    if (assigned) Check(TerminateJobObject(job, 1), "cleanup-owned-job");
                    else Check(TerminateProcess(process.Process, 1), "cleanup-suspended-child");
                    Check(WaitForSingleObject(process.Process, 10000) == 0, "await-owned-child-cleanup");
                    if (assigned) {
                        var deadline = Stopwatch.StartNew();
                        while (true) {
                            JobAccounting accounting;
                            Check(QueryInformationJobObject(job, 1, out accounting, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero), "query-owned-job-cleanup");
                            if (accounting.ActiveProcesses == 0) break;
                            if (deadline.ElapsedMilliseconds >= 10000) throw new InvalidOperationException("owned-descendant-cleanup-unconfirmed");
                            Thread.Sleep(25);
                        }
                    }
                }
                CleanupVerified = true;
                Console.WriteLine("{\"ownedDescendantCleanupVerified\":true}");
            } finally {
                if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
                if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
                if (job != IntPtr.Zero) CloseHandle(job);
                if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
                if (duplicate != IntPtr.Zero) CloseHandle(duplicate);
                try {
                    if (before != null) {
                        bool unchanged = Snapshot(original, true) == before;
                        Console.WriteLine("{\"originalTokenUnchanged\":" + (unchanged ? "true" : "false") + ",\"childResumed\":" + (resumed ? "true" : "false") + "}");
                        if (!unchanged) throw new InvalidOperationException("original-token-changed");
                    }
                } finally { if (original != IntPtr.Zero) CloseHandle(original); }
            }
        }
    }
}
