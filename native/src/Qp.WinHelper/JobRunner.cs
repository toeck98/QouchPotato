using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Qp.Common.Helper;
using Qp.WinHelper.Providers.Win32;

namespace Qp.WinHelper;

/// <summary>
/// <c>qp-winhelper --run-job &lt;exe&gt; [args…]</c>: runs one tool in a job object of its own
/// (<c>KILL_ON_JOB_CLOSE</c>). This process joins the job before it starts the tool, so everything the tool starts
/// belongs to it as well. When this process ends, for whatever reason, Windows ends all of them.
/// <para>
/// stdout and stderr are passed on, the exit code is the one of the tool. stdin is the lifeline: when the daemon
/// closes it or dies, the job ends.
/// </para>
/// </summary>
public static class JobRunner
{
    public const string Switch = "--run-job";
    private const int Failed = 125;

    public static int Run(ReadOnlySpan<string> command)
    {
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("[qp-winhelper] job objects only exist on Windows");
            return Failed;
        }

        if (command.IsEmpty)
        {
            Console.Error.WriteLine($"[qp-winhelper] {Switch} needs an executable");
            return Failed;
        }

        try
        {
            return RunInJob(command[0], command[1..].ToArray());
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[qp-winhelper] {ex.Message}");
            return Failed;
        }
    }

    [SupportedOSPlatform("windows")]
    private static int RunInJob(string executable, string[] args)
    {
        // Same rules as for the RPC methods: absolute local .exe, no shell hosts.
        _ = ProcessLaunchValidator.Validate(new SpawnRequest { Executable = executable, Args = args });
        EnterJob();

        var start = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
        };
        foreach (var arg in args)
        {
            start.ArgumentList.Add(arg);
        }

        using var process = Process.Start(start) ?? throw new InvalidOperationException("the tool did not start");
        process.StandardInput.Close();
        new Thread(ExitWhenParentIsGone) { IsBackground = true }.Start();
        process.WaitForExit();
        return process.ExitCode;
    }

    private static void ExitWhenParentIsGone()
    {
        try
        {
            using var stdin = Console.OpenStandardInput();
            Span<byte> buffer = stackalloc byte[64];
            while (stdin.Read(buffer) > 0)
            {
                // Only the end matters.
            }
        }
        catch (IOException)
        {
            // Broken pipe: the parent is gone.
        }

        Environment.Exit(Failed);
    }

    /// <summary>The handle is never closed on purpose: it has to live exactly as long as this process.</summary>
    [SupportedOSPlatform("windows")]
    private static unsafe void EnterJob()
    {
        var job = Kernel32.CreateJobObjectW(0, 0);
        var info = new Kernel32.JobObjectExtendedLimitInformation();
        // No breakaway: nothing may leave this job.
        info.BasicLimitInformation.LimitFlags = Kernel32.JobObjectLimitKillOnJobClose;
        if (job == 0
            || Kernel32.SetInformationJobObject(
                job,
                Kernel32.JobObjectExtendedLimitInformationClass,
                &info,
                (uint)sizeof(Kernel32.JobObjectExtendedLimitInformation)) == 0
            || Kernel32.AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle) == 0)
        {
            throw new InvalidOperationException($"the job object cannot be used (error {Marshal.GetLastPInvokeError()})");
        }
    }
}
