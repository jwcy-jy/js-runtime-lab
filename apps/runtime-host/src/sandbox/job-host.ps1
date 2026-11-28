param(
  [string]$EnvJson = '',
  [Parameter(Mandatory=$true)][string]$NodeExe,
  [Parameter(Mandatory=$true)][string]$ArgsJson,
  [Parameter(Mandatory=$true)][int]$TimeoutMs,
  [int]$MemoryLimitMb = 0,
  [int]$ActiveProcessLimit = 0,
  [string]$CancelFile = '',
  [string]$StdoutFile = '',
  [string]$StderrFile = '',
  [string]$EnvelopeFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WinJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr a, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY  = 0x00000100;
  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS  = 0x00000008;
  public const int JobObjectExtendedLimitInformation = 9;

  public static bool ApplyLimits(IntPtr hJob, long processMemoryLimitBytes, uint activeProcessLimit) {
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (processMemoryLimitBytes > 0) {
      info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY;
      info.ProcessMemoryLimit = (UIntPtr)processMemoryLimitBytes;
    }
    if (activeProcessLimit > 0) {
      info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
      info.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit;
    }
    int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(len);
    try {
      Marshal.StructureToPtr(info, ptr, false);
      return SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)len);
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
  }
}
'@

function Emit($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 5
  if ($EnvelopeFile -ne '') {
    try {
      [System.IO.File]::WriteAllText($EnvelopeFile, $json, (New-Object System.Text.UTF8Encoding($false)))
      Write-Output 'ENVELOPE_WRITTEN'
      return
    } catch { }
  }
  Write-Output $json
}

$hJob = [WinJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($hJob -eq [IntPtr]::Zero) { Emit @{ ok=$false; error='CreateJobObject failed'; stage='create' }; exit 3 }

$memBytes = 0
if ($MemoryLimitMb -gt 0) { $memBytes = [int64]$MemoryLimitMb * 1MB }
if (-not [WinJob]::ApplyLimits($hJob, $memBytes, [uint32]$ActiveProcessLimit)) {
  Emit @{ ok=$false; error='SetInformationJobObject failed'; stage='limits' }
  [WinJob]::CloseHandle($hJob) | Out-Null
  exit 3
}

$argList = @()
if ($ArgsJson) {
  $parsed = ConvertFrom-Json -InputObject $ArgsJson
  if ($parsed -is [System.Array]) { $argList = $parsed } else { $argList = @($parsed) }
}

# PS 5.1 无 ArgumentList，用 Arguments 字符串 + Windows 风格引号
function Quote-Arg([string]$s) {
  if ($s -match '[\s"]') { return '"' + ($s -replace '"','\"') + '"' }
  return $s
}
$argStr = ($argList | ForEach-Object { Quote-Arg ([string]$_) }) -join ' '

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $NodeExe
$psi.Arguments = $argStr
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.RedirectStandardInput = $true

# 显式构造子进程环境：清空 PowerShell 自带的一堆变量（USERNAME/LOGONSERVER/PSMODULEPATH 等），
# 只注入调用方允许的键，避免隐式环境泄露（对应审计 D-01a）。
if ($EnvJson -ne '') {
  $envMap = ConvertFrom-Json -InputObject $EnvJson
  $psi.EnvironmentVariables.Clear()
  foreach ($k in $envMap.PSObject.Properties.Name) {
    $psi.EnvironmentVariables[$k] = [string]$envMap.$k
  }
}

$proc = [System.Diagnostics.Process]::Start($psi)
if ($null -eq $proc) { Emit @{ ok=$false; error='Process.Start returned null'; stage='start' }; [WinJob]::CloseHandle($hJob)|Out-Null; exit 5 }

$jobPid = $proc.Id

# 启动后立即纳入 Job，缩小「创建→纳入」竞态窗口
if (-not [WinJob]::AssignProcessToJobObject($hJob, $proc.Handle)) {
  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  try { $proc.Kill() } catch {}
  [WinJob]::CloseHandle($hJob) | Out-Null
  Emit @{ ok=$false; error="AssignProcessToJobObject failed win32=$err"; stage='assign'; jobAssigned=$false; pid=$jobPid }
  exit 4
}

# 用 Task 异步读取流。不能用 Register-ObjectEvent -Action：
# -Action 脚本块运行在独立的事件动作作用域，$script: 绑定的不是本脚本作用域，
# 追加内容会全部丢失（实测 stdout/stderr 恒为空）。
$outTask = $proc.StandardOutput.ReadToEndAsync()
$errTask = $proc.StandardError.ReadToEndAsync()

$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
$timedOut = $false
$cancelled = $false
$pollCount = 0
$cancelFileSeen = $false
$cancelParamRaw = $CancelFile
while (-not $proc.HasExited) {
  $pollCount++
  if ([DateTime]::UtcNow -gt $deadline) { $timedOut = $true; break }
  if ($CancelFile -ne '' -and (Test-Path -LiteralPath $CancelFile)) { $cancelled = $true; $cancelFileSeen = $true; break }
  Start-Sleep -Milliseconds 80
}

if ($timedOut -or $cancelled) {
  if ($proc.HasExited -eq $false) {
    try { [void]$proc.Kill() } catch {}
  }
}

# 关闭 Job 句柄：KILL_ON_JOB_CLOSE 会连带杀掉 Job 内所有后代（含 detached 孙进程）
[WinJob]::CloseHandle($hJob) | Out-Null

try { $proc.WaitForExit(5000) | Out-Null } catch {}
Start-Sleep -Milliseconds 200

$exitCode = -1
try { $exitCode = $proc.ExitCode } catch {}

# 等待流读取任务收敛（进程已退出/被杀，管道关闭后任务必然完成）
try { [void]$proc.WaitForExit() } catch {}

$stdout = ''
$stderr = ''
$readError = ''
try { $stdout = $outTask.GetAwaiter().GetResult() } catch { $readError += "stdout:$($_.Exception.Message); " }
try { $stderr = $errTask.GetAwaiter().GetResult() } catch { $readError += "stderr:$($_.Exception.Message); " }

# 大块 stdout 走文件，避免 ConvertTo-Json 转义膨胀与超大信封
$outFileWritten = $false
$errFileWritten = $false
if ($StdoutFile -ne '') {
  try {
    [System.IO.File]::WriteAllText($StdoutFile, $stdout, (New-Object System.Text.UTF8Encoding($false)))
    $outFileWritten = $true
  } catch { $readError += "writeStdoutFile:$($_.Exception.Message); " }
}
if ($StderrFile -ne '') {
  try {
    [System.IO.File]::WriteAllText($StderrFile, $stderr, (New-Object System.Text.UTF8Encoding($false)))
    $errFileWritten = $true
  } catch { $readError += "writeStderrFile:$($_.Exception.Message); " }
}

Emit @{
  ok = $true
  jobAssigned = $true
  pid = $jobPid
  timedOut = $timedOut
  cancelled = $cancelled
  exitCode = $exitCode
  argvRaw = $ArgsJson
  argvParsedCount = $argList.Count
  argString = $argStr
  cancelParam = $cancelParamRaw
  cancelFileSeen = $cancelFileSeen
  pollCount = $pollCount
  stdoutBytes = $stdout.Length
  stderrBytes = $stderr.Length
  stdoutFile = $StdoutFile
  stderrFile = $StderrFile
  stdoutFileWritten = $outFileWritten
  stderrFileWritten = $errFileWritten
  # 仅当未写文件时才把原文塞回信封（小响应场景）
  stdout = $(if ($outFileWritten) { '' } else { $stdout })
  stderr = $(if ($errFileWritten) { '' } else { $stderr })
  readError = $readError
}
