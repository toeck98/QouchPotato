namespace Qp.Common.Helper;

/// <summary>Method names of the helper NDJSON-RPC protocol (mirrored in <c>win-helper-client.ts</c>).</summary>
public static class HelperMethods
{
    public const string Ping = "helper.ping";
    public const string Capabilities = "helper.capabilities";
    public const string GetIdle = "idle.get";
    public const string SetExecutionState = "power.setExecutionState";
    public const string GetAudioEndpoints = "audio.getEndpoints";
    public const string SelectAudioEndpoint = "audio.selectEndpoint";
    public const string GetSmtcState = "smtc.getState";
    public const string GetSteamRunningAppId = "steam.getRunningAppId";
    public const string GetDisplayTopology = "display.getTopology";
    public const string SpawnInJob = "process.spawnInJob";
    public const string LaunchBreakaway = "process.launchBreakaway";

    public static IReadOnlyList<string> All { get; } =
    [
        Ping,
        Capabilities,
        GetIdle,
        SetExecutionState,
        GetAudioEndpoints,
        SelectAudioEndpoint,
        GetSmtcState,
        GetSteamRunningAppId,
        GetDisplayTopology,
        SpawnInJob,
        LaunchBreakaway,
    ];
}

/// <summary>Event names emitted by the helper.</summary>
public static class HelperEvents
{
    public const string SmtcChanged = "smtc.changed";
    public const string ShutdownRequested = "system.shutdownRequested";
}

public sealed class PingResult
{
    public bool Pong { get; set; } = true;

    public string Version { get; set; } = "";

    public int Pid { get; set; }

    public string Platform { get; set; } = "";

    public int ProtocolVersion { get; set; } = 1;
}

public sealed class HelperCapabilities
{
    public string Platform { get; set; } = "";

    public string Version { get; set; } = "";

    public bool Idle { get; set; }

    public bool ExecutionState { get; set; }

    public bool AudioEndpoints { get; set; }

    public bool AudioVolume { get; set; }

    public bool Smtc { get; set; }

    public bool Steam { get; set; }

    public bool DisplayTopology { get; set; }

    public bool JobObjects { get; set; }

    public bool ShutdownEvent { get; set; }

    public IReadOnlyList<string> Methods { get; set; } = [];
}

public sealed class IdleInfo
{
    public bool Supported { get; set; }

    public long? IdleMs { get; set; }

    public string? Reason { get; set; }
}

public sealed class ExecutionStateRequest
{
    /// <summary>Keep the system awake (ES_SYSTEM_REQUIRED | ES_CONTINUOUS). <c>false</c> restores the default.</summary>
    public bool KeepAwake { get; set; }

    /// <summary>Additionally keep the display on (ES_DISPLAY_REQUIRED).</summary>
    public bool KeepDisplayOn { get; set; }
}

public sealed class ExecutionStateResult
{
    public bool Supported { get; set; }

    public bool KeepAwake { get; set; }

    public bool KeepDisplayOn { get; set; }
}

public sealed class AudioEndpoint
{
    public string Id { get; set; } = "";

    public string Name { get; set; } = "";

    public string Flow { get; set; } = "render";

    public bool? IsDefault { get; set; }

    /// <summary>Master volume 0..1 when probed, else <c>null</c>.</summary>
    public double? Volume { get; set; }

    public bool? Muted { get; set; }
}

/// <summary>Makes an endpoint the default output of Windows and sets its master volume.</summary>
public sealed class AudioSelectRequest
{
    /// <summary>Id from <see cref="AudioEndpoint.Id"/>.</summary>
    public string Id { get; set; } = "";

    /// <summary>Master volume 0..1 (also unmutes); <c>null</c> leaves volume and mute alone.</summary>
    public double? Volume { get; set; }
}

public sealed class AudioSelectResult
{
    public bool Supported { get; set; }

    public string Id { get; set; } = "";
}

public sealed class AudioEndpointsResult
{
    public bool Supported { get; set; }

    /// <summary>Backend that produced the list (e.g. <c>coreaudio</c>); <c>null</c> when unsupported.</summary>
    public string? Source { get; set; }

    public bool VolumeSupported { get; set; }

    public IReadOnlyList<AudioEndpoint> Endpoints { get; set; } = [];

    public string? Reason { get; set; }
}

public sealed class SmtcSession
{
    public string AppId { get; set; } = "";

    public string? Title { get; set; }

    public string? Artist { get; set; }

    public string? AlbumTitle { get; set; }

    /// <summary><c>playing</c>, <c>paused</c>, <c>stopped</c>, <c>changing</c>, <c>closed</c> or <c>unknown</c>.</summary>
    public string PlaybackStatus { get; set; } = "unknown";

    public long? PositionMs { get; set; }

    public long? DurationMs { get; set; }
}

public sealed class SmtcSnapshot
{
    public bool Supported { get; set; }

    public SmtcSession? Current { get; set; }

    public IReadOnlyList<SmtcSession> Sessions { get; set; } = [];

    public string? Reason { get; set; }
}

public sealed class SteamState
{
    public bool Supported { get; set; }

    public bool SteamInstalled { get; set; }

    /// <summary><c>HKCU\Software\Valve\Steam\RunningAppID</c>; 0 when no game is running.</summary>
    public int RunningAppId { get; set; }

    public string? Reason { get; set; }
}

public sealed class GpuAdapter
{
    public string Name { get; set; } = "";

    public uint VendorId { get; set; }

    public uint DeviceId { get; set; }

    public ulong DedicatedVideoMemoryBytes { get; set; }

    public ulong SharedSystemMemoryBytes { get; set; }

    public bool Software { get; set; }

    public string? Luid { get; set; }
}

public sealed class DisplayOutput
{
    /// <summary>GDI device name, e.g. <c>\\.\DISPLAY1</c>.</summary>
    public string DeviceName { get; set; } = "";

    public string AdapterName { get; set; } = "";

    public string? MonitorName { get; set; }

    public bool Primary { get; set; }

    public bool AttachedToDesktop { get; set; }

    public int? Width { get; set; }

    public int? Height { get; set; }

    public int? RefreshHz { get; set; }

    public int? BitsPerPixel { get; set; }

    public int? PositionX { get; set; }

    public int? PositionY { get; set; }
}

/// <summary>Hardware decoder capability probe result (skeleton: <c>status</c> is <c>unknown</c> until probed).</summary>
public sealed class HardwareDecoderProbe
{
    /// <summary>e.g. <c>h264</c>, <c>hevc_main10</c>, <c>av1_main10</c>, <c>vp9_profile2</c>.</summary>
    public string Codec { get; set; } = "";

    /// <summary><c>supported</c>, <c>unsupported</c> or <c>unknown</c>.</summary>
    public string Status { get; set; } = "unknown";
}

public sealed class DisplayTopology
{
    public bool Supported { get; set; }

    public IReadOnlyList<GpuAdapter> Adapters { get; set; } = [];

    public IReadOnlyList<DisplayOutput> Displays { get; set; } = [];

    public IReadOnlyList<HardwareDecoderProbe> Decoders { get; set; } = [];

    public string? Reason { get; set; }
}

public sealed class SpawnRequest
{
    /// <summary>Absolute path to an existing <c>.exe</c>. Shell hosts (cmd, powershell, …) are rejected.</summary>
    public string? Executable { get; set; }

    /// <summary>Arguments; quoted per CommandLineToArgvW rules, never interpreted by a shell.</summary>
    public IReadOnlyList<string>? Args { get; set; }

    /// <summary>Optional absolute working directory.</summary>
    public string? Cwd { get; set; }
}

public sealed class SpawnResult
{
    public int Pid { get; set; }

    /// <summary><c>job</c> (killed when the helper's job closes) or <c>breakaway</c>.</summary>
    public string Mode { get; set; } = "job";
}

public sealed class ShutdownRequestedEvent
{
    public string Source { get; set; } = "";
}
