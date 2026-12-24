using Qp.Common.Helper;
using Qp.Common.Rpc;

namespace Qp.WinHelper.Providers;

internal static class Fallback
{
    public const string Reason = "Requires Windows (fallback provider).";
}

public sealed class FallbackIdleProvider : IIdleProvider
{
    public bool IsSupported => false;

    public IdleInfo GetIdle() => new() { Supported = false, Reason = Fallback.Reason };
}

public sealed class FallbackExecutionStateProvider : IExecutionStateProvider
{
    public bool IsSupported => false;

    public ExecutionStateResult Set(ExecutionStateRequest request) =>
        throw RpcException.NotSupported($"SetThreadExecutionState: {Fallback.Reason}");
}

public sealed class FallbackAudioProvider : IAudioProvider
{
    public bool IsSupported => false;

    public bool IsVolumeSupported => false;

    public AudioEndpointsResult GetEndpoints() => new() { Supported = false, Reason = Fallback.Reason };

    public AudioSelectResult Select(AudioSelectRequest request) =>
        throw RpcException.NotSupported($"Core Audio: {Fallback.Reason}");
}

public sealed class FallbackSmtcProvider : ISmtcProvider
{
    public bool IsSupported => false;

    public event Action<SmtcSnapshot>? Changed
    {
        add { }
        remove { }
    }

    public SmtcSnapshot GetSnapshot() => new() { Supported = false, Reason = Fallback.Reason };
}

public sealed class FallbackSteamStateProvider : ISteamStateProvider
{
    public bool IsSupported => false;

    public SteamState GetState() => new() { Supported = false, Reason = Fallback.Reason };
}

public sealed class FallbackDisplayTopologyProvider : IDisplayTopologyProvider
{
    public bool IsSupported => false;

    public DisplayTopology GetTopology() => new() { Supported = false, Reason = Fallback.Reason };
}

public sealed class FallbackProcessLauncher : IProcessLauncher
{
    public bool IsSupported => false;

    public SpawnResult SpawnInJob(SpawnRequest request)
    {
        // Validate first so callers get the same invalid_params errors on every platform.
        _ = ProcessLaunchValidator.Validate(request);
        throw RpcException.NotSupported($"Job objects: {Fallback.Reason}");
    }

    public SpawnResult LaunchBreakaway(SpawnRequest request)
    {
        _ = ProcessLaunchValidator.Validate(request);
        throw RpcException.NotSupported($"Breakaway launch: {Fallback.Reason}");
    }
}

public sealed class FallbackShutdownListener : IShutdownListener
{
    public bool IsSupported => false;

    public event Action? ShutdownRequested
    {
        add { }
        remove { }
    }

    public void Start()
    {
    }

    public void Dispose()
    {
    }
}
