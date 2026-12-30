/**
 * Native Windows Job Object containment for bounded direct host processes.
 *
 * A built-in Windows PowerShell host compiles this launcher with `Add-Type`
 * (no installation). It creates a kill-on-close job that permits no breakaway,
 * creates the worker suspended, assigns it to the job and only then resumes it,
 * so every descendant (including orphans whose parent already exited) stays a
 * job member. On every settlement it terminates the remaining members and
 * reports whether the job's active-process count actually reached zero.
 *
 * Protocol over the launcher's stdin: one header line of `|`-separated base64
 * fields, then exactly the declared prompt bytes, which are forwarded to the
 * worker. Any later byte or end-of-file requests termination, so a coordinator
 * that disappears also ends the job. A pending request before creation starts
 * no worker. After the worker resumes, an empty `<result>.started` marker lets
 * the host start its process deadline. The result is written atomically to the
 * declared file; the worker owns the launcher's stdout and stderr. Batch files
 * are refused with EINVAL, as Node refuses them without a shell.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";

/**
 * How the host asks a contained launcher to terminate, and how long it waits
 * before killing an unresponsive launcher's tree. Tests may swap these to
 * exercise that fallback; production uses these defaults.
 */
export const windowsJobTermination = {
  fallbackMs: 20000,
  endControl: (stdin: Writable) => {
    stdin.end();
  },
};

const source = String.raw`
using System;using System.Collections.Generic;using System.ComponentModel;using System.IO;using System.Runtime.InteropServices;using System.Text;using System.Threading;
public static class SandcastleJob{
[StructLayout(LayoutKind.Sequential)]struct BasicLimit{public long a,b;public uint Flags;public UIntPtr c,d;public uint e;public UIntPtr f;public uint g,h;}
[StructLayout(LayoutKind.Sequential)]struct ExtendedLimit{public BasicLimit Basic;public ulong i1,i2,i3,i4,i5,i6;public UIntPtr p,q,r,s;}
[StructLayout(LayoutKind.Sequential)]struct Accounting{public long a,b,c,d;public uint Faults,Total,Active,Terminated;}
[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]struct StartupInfo{public int cb;public string r,d,t;public int x,y,w,h,cx,cy,fill,Flags;public short Show,r2;public IntPtr r3,In,Out,Err;}
[StructLayout(LayoutKind.Sequential)]struct ProcessInfo{public IntPtr Process,Thread;public int Pid,Tid;}
[StructLayout(LayoutKind.Sequential)]struct Security{public int Length;public IntPtr Descriptor;public bool Inherit;}
[DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr CreateJobObject(IntPtr a,string n);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool SetInformationJobObject(IntPtr j,int c,ref ExtendedLimit i,int l);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool QueryInformationJobObject(IntPtr j,int c,out Accounting i,int l,IntPtr r);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool TerminateJobObject(IntPtr j,uint c);
[DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref StartupInfo si,out ProcessInfo pi);
[DllImport("kernel32.dll",SetLastError=true)]static extern uint ResumeThread(IntPtr t);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool TerminateProcess(IntPtr p,uint c);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool GetExitCodeProcess(IntPtr p,out uint c);
[DllImport("kernel32.dll",SetLastError=true)]static extern uint WaitForMultipleObjects(uint n,IntPtr[] h,bool all,uint ms);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool CreatePipe(out IntPtr r,out IntPtr w,ref Security sa,int size);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool SetHandleInformation(IntPtr h,int mask,int flags);
[DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr GetStdHandle(int n);
[DllImport("kernel32.dll",SetLastError=true)]static extern IntPtr CreateEvent(IntPtr a,bool manual,bool initial,string n);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool SetEvent(IntPtr e);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool CloseHandle(IntPtr h);
[DllImport("kernel32.dll",SetLastError=true)]static extern bool PeekNamedPipe(IntPtr h,IntPtr b,uint s,IntPtr r,out uint avail,IntPtr left);
static string D(string s){return Encoding.UTF8.GetString(Convert.FromBase64String(s));}
static string Quote(string arg){if(arg.Length>0&&arg.IndexOfAny(new[]{' ','\t','"'})<0)return arg;var sb=new StringBuilder("\"");int n=0;foreach(char c in arg){if(c=='\\'){n++;continue;}sb.Append('\\',c=='"'?n*2+1:n);n=0;sb.Append(c);}sb.Append('\\',n*2).Append('"');return sb.ToString();}
static string Resolve(string file,string cwd,string search){var exts=Path.HasExtension(file)?new[]{""}:new[]{".com",".exe"};var dirs=new List<string>{cwd};if(!Path.IsPathRooted(file)&&file.IndexOfAny(new[]{'\\','/'})<0)foreach(var d in(search??"").Split(';'))if(d.Trim().Length>0)dirs.Add(d.Trim().Trim('"'));foreach(var d in dirs)foreach(var e in exts){string p;try{p=Path.GetFullPath(Path.Combine(d,file+e));}catch{continue;}if(File.Exists(p))return p;}return null;}
static readonly string[] Required={"HOMEDRIVE","HOMEPATH","LOGONSERVER","PATH","SYSTEMDRIVE","SYSTEMROOT","TEMP","USERDOMAIN","USERNAME","USERPROFILE","WINDIR"};
static uint Active(IntPtr job){Accounting a;if(!QueryInformationJobObject(job,1,out a,Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero))throw new Win32Exception(Marshal.GetLastWin32Error());return a.Active;}
static bool Drain(IntPtr job,int ms){var until=Environment.TickCount+ms;while(Active(job)!=0){if(Environment.TickCount-until>0)return false;Thread.Sleep(25);}return true;}
static void Report(string file,string text){File.WriteAllText(file+".tmp",text);File.Move(file+".tmp",file);}
public static int Run(){
var control=Console.OpenStandardInput();var header=new MemoryStream();for(int b;(b=control.ReadByte())!='\n';){if(b<0)return 0;header.WriteByte((byte)b);}
var parts=Encoding.ASCII.GetString(header.ToArray()).Split('|');var file=D(parts[0]);var cwd=D(parts[1]);var result=D(parts[2]);var length=int.Parse(parts[3]);
var count=int.Parse(parts[4]);var names=new List<string>();var values=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
for(int i=5;i<5+count;i++){var entry=D(parts[i]);var at=entry.IndexOf('=',1);var name=entry.Substring(0,at);if(!values.ContainsKey(name))names.Add(name);values[name]=entry.Substring(at+1);}
// Like libuv, required variables absent from the worker environment come from the host.
foreach(var name in Required)if(!values.ContainsKey(name)){var host=Environment.GetEnvironmentVariable(name);if(host!=null){names.Add(name);values[name]=host;}}
names.Sort(StringComparer.OrdinalIgnoreCase);var block=new StringBuilder();foreach(var name in names)block.Append(name).Append('=').Append(values[name]).Append('\0');block.Append('\0');
string search;values.TryGetValue("PATH",out search);
var cmd=new StringBuilder(Quote(file));for(int i=5+count;i<parts.Length;i++)cmd.Append(' ').Append(Quote(D(parts[i])));
try{
var resolved=Resolve(file,cwd,search);if(resolved==null){Report(result,"launch=2\n");return 0;}
var ext=Path.GetExtension(resolved).ToLowerInvariant();if(ext==".cmd"||ext==".bat"){Report(result,"launch=87\n");return 0;}
if(cmd.Length>32766){Report(result,"launch=206\n");return 0;}
var prompt=new byte[length];for(int read=0;read<length;){var n=control.Read(prompt,read,length-read);if(n<=0){Report(result,"reason=cancel\nexit=0\nsurvivors=0\nverified=1\n");return 0;}read+=n;}
uint pending;if(!PeekNamedPipe(GetStdHandle(-10),IntPtr.Zero,0,IntPtr.Zero,out pending,IntPtr.Zero)||pending!=0){Report(result,"reason=cancel\nexit=0\nsurvivors=0\nverified=1\n");return 0;}
var job=CreateJobObject(IntPtr.Zero,null);if(job==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error());
var limits=new ExtendedLimit();limits.Basic.Flags=0x2000;
if(!SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(typeof(ExtendedLimit))))throw new Win32Exception(Marshal.GetLastWin32Error());
var sa=new Security{Length=Marshal.SizeOf(typeof(Security)),Inherit=true};IntPtr childIn,feed;
if(!CreatePipe(out childIn,out feed,ref sa,0))throw new Win32Exception(Marshal.GetLastWin32Error());SetHandleInformation(feed,1,0);
var si=new StartupInfo{cb=Marshal.SizeOf(typeof(StartupInfo)),Flags=0x100,In=childIn,Out=GetStdHandle(-11),Err=GetStdHandle(-12)};ProcessInfo pi;
if(!CreateProcess(resolved,cmd,IntPtr.Zero,IntPtr.Zero,true,0x404,Marshal.StringToHGlobalUni(block.ToString()),cwd,ref si,out pi)){Report(result,"launch="+Marshal.GetLastWin32Error()+"\n");return 0;}
CloseHandle(childIn);
if(!AssignProcessToJobObject(job,pi.Process)){var error=Marshal.GetLastWin32Error();TerminateProcess(pi.Process,1);throw new Win32Exception(error);}
ResumeThread(pi.Thread);File.WriteAllText(result+".started","");
var cancel=CreateEvent(IntPtr.Zero,true,false,null);bool inputFailed=false;
var feeder=new Thread(()=>{try{using(var input=new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(feed,true),FileAccess.Write))input.Write(prompt,0,prompt.Length);}catch{inputFailed=true;SetEvent(cancel);}}){IsBackground=true};feeder.Start();
new Thread(()=>{try{control.ReadByte();}catch{}SetEvent(cancel);}){IsBackground=true}.Start();
var which=WaitForMultipleObjects(2,new[]{pi.Process,cancel},false,0xFFFFFFFF);uint code=0;
if(which==0){GetExitCodeProcess(pi.Process,out code);if(!feeder.Join(2000))inputFailed=true;}
uint survivors=0;if(which==0&&!Drain(job,200))survivors=Active(job);
if(which!=0||survivors!=0)TerminateJobObject(job,1);
var verified=Drain(job,10000);
Report(result,"reason="+(inputFailed?"stdin":which==0?"exit":"cancel")+"\nexit="+code+"\nsurvivors="+survivors+"\nverified="+(verified?1:0)+"\n");
return 0;
}catch(Exception error){try{Report(result,"error="+error.GetType().Name+"\n");}catch{}return 0;}
}}`;

const encode = (script: string) =>
  Buffer.from(script, "utf16le").toString("base64");

export const windowsJobHost = () =>
  path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );

const hostFlags = ["-NoLogo", "-NoProfile", "-NonInteractive"];

let compiled: Promise<Buffer> | undefined;

/**
 * Compiles the launcher once per host process and keeps the assembly in memory.
 * Each launch receives these exact bytes over its stdin, so no on-disk cache
 * exists that a same-user worker could replace between launches.
 */
export const windowsJobLauncher = (): Promise<Buffer> => {
  compiled ??= (async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "sandcastle-launcher-"),
    );
    try {
      const output = path.join(directory, "launcher.dll");
      const quoted = output.replaceAll("'", "''");
      await new Promise<void>((resolve, reject) =>
        execFile(
          windowsJobHost(),
          [
            ...hostFlags,
            "-EncodedCommand",
            encode(
              `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';Add-Type -OutputType Library -OutputAssembly '${quoted}' -TypeDefinition @'\n${source.trim()}\n'@`,
            ),
          ],
          { windowsHide: true, timeout: 120000, env: process.env },
          (error) =>
            error
              ? reject(new Error("Windows job launcher compilation failed"))
              : resolve(),
        ),
      );
      return await readFile(output);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })();
  compiled.catch(() => {
    compiled = undefined;
  });
  return compiled;
};

/** The host reads exactly `assemblyBytes` from stdin before the launcher protocol. */
export const windowsJobHostArgs = (assemblyBytes: number): string[] => [
  ...hostFlags,
  "-EncodedCommand",
  encode(
    `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$s=[Console]::OpenStandardInput();$b=New-Object byte[] ${assemblyBytes};$o=0;while($o -lt $b.Length){$r=$s.Read($b,$o,$b.Length-$o);if($r -le 0){exit 3};$o+=$r};[Reflection.Assembly]::Load($b)|Out-Null;exit [SandcastleJob]::Run()`,
  ),
];

const startHost = (launcher: Buffer): ChildProcess => {
  // A neutral working directory: the worker's cwd travels in the header.
  const proc = spawn(windowsJobHost(), windowsJobHostArgs(launcher.length), {
    cwd: os.tmpdir(),
    env: process.env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  proc.on("error", () => undefined);
  proc.stdin!.on("error", () => undefined);
  proc.stdin!.write(launcher);
  return proc;
};

const streams = (proc: ChildProcess) =>
  [proc.stdin, proc.stdout, proc.stderr] as unknown as Socket[];

let warm:
  | { proc: ChildProcess; launcher: Buffer; idle: NodeJS.Timeout }
  | undefined;

/**
 * Returns a launcher host that has already loaded the assembly and is waiting
 * for its launch header, and prepares the next one, so sequential launches do
 * not each pay for PowerShell startup. An idle host holds no job or worker and
 * exits on its own once its stdin closes.
 */
export const takeWindowsJobHost = (launcher: Buffer): ChildProcess => {
  const previous = warm;
  warm = undefined;
  let proc: ChildProcess | undefined;
  if (previous) {
    clearTimeout(previous.idle);
    if (
      previous.launcher === launcher &&
      previous.proc.pid !== undefined &&
      previous.proc.exitCode === null &&
      previous.proc.signalCode === null
    )
      proc = previous.proc;
    else previous.proc.stdin!.destroy();
  }
  proc ??= startHost(launcher);
  proc.ref();
  for (const stream of streams(proc)) stream.ref();
  const next = startHost(launcher);
  next.unref();
  for (const stream of streams(next)) stream.unref();
  const idle = setTimeout(() => {
    if (warm?.proc !== next) return;
    warm = undefined;
    next.stdin!.destroy();
  }, 60000);
  idle.unref();
  warm = { proc: next, launcher, idle };
  return proc;
};

const base64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

/**
 * The worker receives exactly this environment as an explicit block, never the
 * launcher host's own environment, which only has to keep PowerShell working.
 */
export const windowsJobHeader = (request: {
  file: string;
  args: readonly string[];
  cwd: string;
  resultFile: string;
  stdinBytes: number;
  env: Record<string, string | undefined>;
}): string => {
  const entries = Object.entries(request.env).flatMap(([name, value]) =>
    value === undefined || name === "" || name.includes("=")
      ? []
      : [`${name}=${value}`],
  );
  return (
    [
      base64(request.file),
      base64(request.cwd),
      base64(request.resultFile),
      String(request.stdinBytes),
      String(entries.length),
      ...entries.map(base64),
      ...request.args.map(base64),
    ].join("|") + "\n"
  );
};

export type WindowsJobResult =
  | { kind: "launch-failed"; code: string }
  | {
      kind: "settled";
      reason: "exit" | "cancel" | "stdin";
      exitCode: number;
      survivors: number;
      verified: boolean;
    }
  | { kind: "unverified" };

const launchErrors: Record<string, string> = {
  "2": "ENOENT",
  "3": "ENOENT",
  "5": "EACCES",
  "87": "EINVAL",
  "206": "ENAMETOOLONG",
};

/** Anything other than a complete, well-formed report is unverified. */
export const parseWindowsJobResult = (
  text: string | undefined,
): WindowsJobResult => {
  if (text === undefined) return { kind: "unverified" };
  const fields = new Map(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)] as const;
      }),
  );
  const launch = fields.get("launch");
  if (launch !== undefined && /^\d+$/.test(launch))
    return {
      kind: "launch-failed",
      code: launchErrors[launch] ?? `WIN32_${launch}`,
    };
  const reason = fields.get("reason");
  const exitCode = Number(fields.get("exit"));
  const survivors = Number(fields.get("survivors"));
  const verified = fields.get("verified");
  if (
    (reason !== "exit" && reason !== "cancel" && reason !== "stdin") ||
    !Number.isSafeInteger(exitCode) ||
    !Number.isSafeInteger(survivors) ||
    (verified !== "0" && verified !== "1")
  )
    return { kind: "unverified" };
  return {
    kind: "settled",
    reason,
    exitCode,
    survivors,
    verified: verified === "1",
  };
};
