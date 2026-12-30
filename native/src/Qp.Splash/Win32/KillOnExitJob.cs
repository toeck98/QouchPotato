using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Qp.Splash.Win32;

/// <summary>
/// Ties the daemon to this process: when the Task Scheduler stops the task (upgrade, uninstall), node.exe ends as
/// well. Only node.exe itself: whatever it starts (Edge, Steam, the updater, …) leaves the job silently.
/// </summary>
[SupportedOSPlatform("windows")]
internal static class KillOnExitJob
{
    private const uint LimitSilentBreakawayOk = 0x1000;
    private const uint LimitKillOnJobClose = 0x2000;
    private const int ExtendedLimitInformationClass = 9;

    /// <summary>The handle is never closed on purpose: it has to live exactly as long as this process.</summary>
    public static unsafe void Assign(nint process)
    {
        var job = Native.CreateJobObjectW(0, 0);
        var info = default(Native.JobObjectExtendedLimitInformation);
        info.BasicLimitInformation.LimitFlags = LimitKillOnJobClose | LimitSilentBreakawayOk;
        if (job != 0
            && Native.SetInformationJobObject(
                job,
                ExtendedLimitInformationClass,
                &info,
                (uint)sizeof(Native.JobObjectExtendedLimitInformation)) != 0)
        {
            // Best effort: a daemon outside the job is better than no daemon.
            _ = Native.AssignProcessToJobObject(job, process);
        }
    }
}
