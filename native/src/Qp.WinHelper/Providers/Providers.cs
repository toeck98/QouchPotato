using Qp.Common.Helper;
using Qp.WinHelper.Providers.Win32;

namespace Qp.WinHelper.Providers;

public interface IIdleProvider
{
    bool IsSupported { get; }

    IdleInfo GetIdle();
}

public interface IExecutionStateProvider
{
    bool IsSupported { get; }

    /// <summary>Applies the requested state; throws <c>RpcException(not_supported)</c> when unavailable.</summary>
    ExecutionStateResult Set(ExecutionStateRequest request);
}

public interface IAudioProvider
{
    bool IsSupported { get; }

    bool IsVolumeSupported { get; }

    AudioEndpointsResult GetEndpoints();

    /// <summary>Throws <c>RpcException</c> when the endpoint is unknown or Windows refuses.</summary>
    AudioSelectResult Select(AudioSelectRequest request);
}

/// <summary>System Media Transport Controls (what is playing, from which app).</summary>
public interface ISmtcProvider
{
    bool IsSupported { get; }

    SmtcSnapshot GetSnapshot();

    /// <summary>Raised when the current session or its playback state changes (only where supported).</summary>
    event Action<SmtcSnapshot>? Changed;
}

public interface ISteamStateProvider
{
    bool IsSupported { get; }

    SteamState GetState();
}

public interface IDisplayTopologyProvider
{
    bool IsSupported { get; }

    DisplayTopology GetTopology();
}

/// <summary>
/// Starts processes without a shell. <see cref="SpawnInJob"/> places the child in the helper's job object
/// (<c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>), <see cref="LaunchBreakaway"/> starts it outside of any job
/// (<c>CREATE_BREAKAWAY_FROM_JOB</c>) so it survives the helper.
/// </summary>
public interface IProcessLauncher
{
    bool IsSupported { get; }

    SpawnResult SpawnInJob(SpawnRequest request);

    SpawnResult LaunchBreakaway(SpawnRequest request);
}

/// <summary>Listens for <c>Global\QouchPotato.Shutdown</c> (set by the updater).</summary>
public interface IShutdownListener : IDisposable
{
    bool IsSupported { get; }

    event Action? ShutdownRequested;

    void Start();
}

/// <summary>The provider set used by <see cref="HelperRpcServer"/>.</summary>
public sealed class HelperProviders : IDisposable
{
    public required string Platform { get; init; }

    public required IIdleProvider Idle { get; init; }

    public required IExecutionStateProvider ExecutionState { get; init; }

    public required IAudioProvider Audio { get; init; }

    public required ISmtcProvider Smtc { get; init; }

    public required ISteamStateProvider Steam { get; init; }

    public required IDisplayTopologyProvider Display { get; init; }

    public required IProcessLauncher Processes { get; init; }

    public required IShutdownListener Shutdown { get; init; }

    /// <summary>Win32 implementations on Windows, <see cref="CreateFallback"/> everywhere else.</summary>
    public static HelperProviders CreateForCurrentPlatform()
    {
        if (OperatingSystem.IsWindows())
        {
            return new HelperProviders
            {
                Platform = "win32",
                Idle = new Win32IdleProvider(),
                ExecutionState = new Win32ExecutionStateProvider(),
                Audio = new Win32AudioProvider(),
                Smtc = new Win32SmtcProvider(),
                Steam = new Win32SteamStateProvider(),
                Display = new Win32DisplayTopologyProvider(),
                Processes = new Win32ProcessLauncher(),
                Shutdown = new Win32ShutdownListener(),
            };
        }

        return CreateFallback(OperatingSystem.IsLinux() ? "linux" : OperatingSystem.IsMacOS() ? "darwin" : "unknown");
    }

    /// <summary>Providers that report <c>supported: false</c> / <c>not_supported</c> for everything.</summary>
    public static HelperProviders CreateFallback(string platform) => new()
    {
        Platform = platform,
        Idle = new FallbackIdleProvider(),
        ExecutionState = new FallbackExecutionStateProvider(),
        Audio = new FallbackAudioProvider(),
        Smtc = new FallbackSmtcProvider(),
        Steam = new FallbackSteamStateProvider(),
        Display = new FallbackDisplayTopologyProvider(),
        Processes = new FallbackProcessLauncher(),
        Shutdown = new FallbackShutdownListener(),
    };

    public void Dispose()
    {
        Shutdown.Dispose();
        (ExecutionState as IDisposable)?.Dispose();
        (Processes as IDisposable)?.Dispose();
    }
}
