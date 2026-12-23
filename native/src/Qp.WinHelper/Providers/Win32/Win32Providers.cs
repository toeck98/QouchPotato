using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32;
using Qp.Common.Helper;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.WinHelper.Providers.Win32;

/// <summary>Idle time via <c>GetLastInputInfo</c> (last keyboard/mouse/HID input of the session).</summary>
[SupportedOSPlatform("windows")]
public sealed unsafe class Win32IdleProvider : IIdleProvider
{
    public bool IsSupported => true;

    public IdleInfo GetIdle()
    {
        var info = new User32.LastInputInfo { CbSize = (uint)sizeof(User32.LastInputInfo) };
        if (User32.GetLastInputInfo(&info) == 0)
        {
            return new IdleInfo { Supported = true, Reason = $"GetLastInputInfo failed (error {Marshal.GetLastPInvokeError()})." };
        }

        // Both values are 32-bit tick counts; unsigned subtraction handles the 49.7-day wrap-around.
        var idle = unchecked((uint)Environment.TickCount - info.DwTime);
        return new IdleInfo { Supported = true, IdleMs = idle };
    }
}

/// <summary>
/// <c>SetThreadExecutionState</c> is per thread, so a dedicated long-lived thread owns the state (thread-pool
/// threads would silently drop it). <c>keepAwake: false</c> restores <c>ES_CONTINUOUS</c> (system default).
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class Win32ExecutionStateProvider : IExecutionStateProvider, IDisposable
{
    private readonly BlockingCollection<(uint Flags, TaskCompletionSource<uint> Done)> _queue = new();
    private readonly Thread _thread;

    public Win32ExecutionStateProvider()
    {
        _thread = new Thread(Run) { IsBackground = true, Name = "qp-execution-state" };
        _thread.Start();
    }

    public bool IsSupported => true;

    public ExecutionStateResult Set(ExecutionStateRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        var flags = Kernel32.EsContinuous;
        if (request.KeepAwake)
        {
            flags |= Kernel32.EsSystemRequired;
            if (request.KeepDisplayOn)
            {
                flags |= Kernel32.EsDisplayRequired;
            }
        }

        var done = new TaskCompletionSource<uint>(TaskCreationOptions.RunContinuationsAsynchronously);
        _queue.Add((flags, done));
        if (!done.Task.Wait(TimeSpan.FromSeconds(5)) || done.Task.Result == 0)
        {
            throw new RpcException(RpcErrorCodes.Failed, "SetThreadExecutionState failed.");
        }

        return new ExecutionStateResult
        {
            Supported = true,
            KeepAwake = request.KeepAwake,
            KeepDisplayOn = request.KeepAwake && request.KeepDisplayOn,
        };
    }

    private void Run()
    {
        foreach (var (flags, done) in _queue.GetConsumingEnumerable())
        {
            done.TrySetResult(Kernel32.SetThreadExecutionState(flags));
        }

        _ = Kernel32.SetThreadExecutionState(Kernel32.EsContinuous);
    }

    public void Dispose()
    {
        _queue.CompleteAdding();
        _thread.Join(TimeSpan.FromSeconds(2));
        _queue.Dispose();
    }
}

/// <summary>
/// Audio render endpoints enumerated via winmm (<c>waveOutGetDevCapsW</c>; names are truncated to 31 chars by
/// the API). Master volume/mute needs Core Audio (<c>IAudioEndpointVolume</c>, COM) – reported as unsupported
/// until a source-generated COM wrapper lands (follow-up), never guessed.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed unsafe class Win32AudioProvider : IAudioProvider
{
    public bool IsSupported => true;

    public bool IsVolumeSupported => false;

    public AudioEndpointsResult GetEndpoints()
    {
        var endpoints = new List<AudioEndpoint>();
        var count = WinMm.waveOutGetNumDevs();
        for (uint i = 0; i < count && i < 64; i++)
        {
            WinMm.WaveOutCaps caps;
            if (WinMm.waveOutGetDevCapsW(i, &caps, (uint)sizeof(WinMm.WaveOutCaps)) != 0)
            {
                continue;
            }

            endpoints.Add(new AudioEndpoint
            {
                Id = $"waveout:{i}",
                Name = NativeStrings.FromFixed(caps.ProductName, 32),
                Flow = "render",
            });
        }

        return new AudioEndpointsResult
        {
            Supported = true,
            Source = "winmm",
            VolumeSupported = false,
            Endpoints = endpoints,
            Reason = "Volume/mute require Core Audio (IAudioEndpointVolume); not implemented yet.",
        };
    }
}

/// <summary>
/// SMTC adapter. <c>Windows.Media.Control</c> is a WinRT API (needs a Windows TFM + CsWinRT projection), which is
/// not part of this AOT build yet – the adapter reports <c>supported: false</c> and never raises
/// <see cref="Changed"/>. The interface/event shape is final so the WinRT implementation can drop in.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class Win32SmtcProvider : ISmtcProvider
{
    public bool IsSupported => false;

    public event Action<SmtcSnapshot>? Changed
    {
        add { }
        remove { }
    }

    public SmtcSnapshot GetSnapshot() => new()
    {
        Supported = false,
        Reason = "SMTC requires the WinRT projection (Windows.Media.Control); not included in this build.",
    };
}

/// <summary>Steam's <c>HKCU\Software\Valve\Steam\RunningAppID</c> (0 = no game running).</summary>
[SupportedOSPlatform("windows")]
public sealed class Win32SteamStateProvider : ISteamStateProvider
{
    public bool IsSupported => true;

    public SteamState GetState()
    {
        using var key = Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam", writable: false);
        if (key is null)
        {
            return new SteamState { Supported = true, SteamInstalled = false, RunningAppId = 0 };
        }

        var value = key.GetValue("RunningAppID");
        return new SteamState
        {
            Supported = true,
            SteamInstalled = true,
            RunningAppId = value is int appId && appId > 0 ? appId : 0,
        };
    }
}

/// <summary>
/// GPU adapters via DXGI (<c>IDXGIFactory1::EnumAdapters1</c> through raw vtable calls – no COM interop
/// runtime needed) and the active display topology via <c>EnumDisplayDevicesW</c>/<c>EnumDisplaySettingsW</c>.
/// Hardware decoder probing (D3D11 video decoder profiles) is a skeleton: codecs are listed as <c>unknown</c>.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed unsafe class Win32DisplayTopologyProvider : IDisplayTopologyProvider
{
    private static readonly string[] ProbedCodecs = ["h264", "hevc_main", "hevc_main10", "vp9_profile2", "av1_main10"];

    public bool IsSupported => true;

    public DisplayTopology GetTopology()
    {
        var reasons = new List<string>();
        List<GpuAdapter> adapters;
        try
        {
            adapters = EnumerateAdapters();
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException)
        {
            adapters = [];
            reasons.Add($"DXGI unavailable: {ex.Message}");
        }

        return new DisplayTopology
        {
            Supported = true,
            Adapters = adapters,
            Displays = EnumerateDisplays(),
            Decoders = ProbedCodecs.Select(c => new HardwareDecoderProbe { Codec = c, Status = "unknown" }).ToArray(),
            Reason = reasons.Count > 0 ? string.Join("; ", reasons) : null,
        };
    }

    private static List<GpuAdapter> EnumerateAdapters()
    {
        var result = new List<GpuAdapter>();
        void* factory = null;
        var iid = Dxgi.IidFactory1;
        if (Dxgi.CreateDXGIFactory1(&iid, &factory) < 0 || factory == null)
        {
            return result;
        }

        try
        {
            var factoryVtbl = *(void***)factory;
            var enumAdapters1 = (delegate* unmanaged[Stdcall]<void*, uint, void**, int>)factoryVtbl[Dxgi.SlotFactoryEnumAdapters1];
            for (uint index = 0; index < 16; index++)
            {
                void* adapter = null;
                var hr = enumAdapters1(factory, index, &adapter);
                if (hr == Dxgi.ErrorNotFound || hr < 0 || adapter == null)
                {
                    break;
                }

                try
                {
                    var adapterVtbl = *(void***)adapter;
                    var getDesc1 = (delegate* unmanaged[Stdcall]<void*, Dxgi.AdapterDesc1*, int>)adapterVtbl[Dxgi.SlotAdapterGetDesc1];
                    Dxgi.AdapterDesc1 desc;
                    if (getDesc1(adapter, &desc) < 0)
                    {
                        continue;
                    }

                    result.Add(new GpuAdapter
                    {
                        Name = NativeStrings.FromFixed(desc.Description, 128),
                        VendorId = desc.VendorId,
                        DeviceId = desc.DeviceId,
                        DedicatedVideoMemoryBytes = desc.DedicatedVideoMemory,
                        SharedSystemMemoryBytes = desc.SharedSystemMemory,
                        Software = (desc.Flags & Dxgi.AdapterFlagSoftware) != 0,
                        Luid = $"{desc.AdapterLuidHighPart:X8}:{desc.AdapterLuidLowPart:X8}",
                    });
                }
                finally
                {
                    Dxgi.Release(adapter);
                }
            }
        }
        finally
        {
            Dxgi.Release(factory);
        }

        return result;
    }

    private static List<DisplayOutput> EnumerateDisplays()
    {
        var result = new List<DisplayOutput>();
        for (uint index = 0; index < 32; index++)
        {
            var adapter = new User32.DisplayDevice { Cb = (uint)sizeof(User32.DisplayDevice) };
            if (User32.EnumDisplayDevices(null, index, &adapter, 0) == 0)
            {
                break;
            }

            if ((adapter.StateFlags & User32.DisplayDeviceAttachedToDesktop) == 0)
            {
                continue;
            }

            var output = new DisplayOutput
            {
                DeviceName = NativeStrings.FromFixed(adapter.DeviceName, 32),
                AdapterName = NativeStrings.FromFixed(adapter.DeviceString, 128),
                Primary = (adapter.StateFlags & User32.DisplayDevicePrimaryDevice) != 0,
                AttachedToDesktop = true,
            };

            var monitor = new User32.DisplayDevice { Cb = (uint)sizeof(User32.DisplayDevice) };
            if (User32.EnumDisplayDevices(adapter.DeviceName, 0, &monitor, 0) != 0)
            {
                output.MonitorName = NativeStrings.FromFixed(monitor.DeviceString, 128);
            }

            var mode = new User32.DevMode { Size = (ushort)sizeof(User32.DevMode) };
            if (User32.EnumDisplaySettings(adapter.DeviceName, User32.EnumCurrentSettings, &mode) != 0)
            {
                output.Width = (int)mode.PelsWidth;
                output.Height = (int)mode.PelsHeight;
                output.RefreshHz = (int)mode.DisplayFrequency;
                output.BitsPerPixel = (int)mode.BitsPerPel;
                output.PositionX = mode.PositionX;
                output.PositionY = mode.PositionY;
            }

            result.Add(output);
        }

        return result;
    }
}

/// <summary>
/// Process launcher on top of <c>CreateProcessW</c> (never a shell: <c>lpApplicationName</c> is the validated
/// absolute .exe path and the command line is built by <see cref="WindowsCommandLine"/>; handles are not
/// inherited). <see cref="SpawnInJob"/> creates the child suspended, assigns it to the helper's job object
/// (<c>KILL_ON_JOB_CLOSE</c>: children die with the helper – no forced process-tree kill is ever needed) and
/// resumes it, so it cannot escape before the assignment.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed unsafe class Win32ProcessLauncher : IProcessLauncher, IDisposable
{
    private readonly object _gate = new();
    private nint _job;

    public bool IsSupported => true;

    public SpawnResult SpawnInJob(SpawnRequest request)
    {
        var launch = ProcessLaunchValidator.Validate(request);
        var job = EnsureJob();
        var pi = Create(launch, Kernel32.CreateSuspended);
        try
        {
            if (Kernel32.AssignProcessToJobObject(job, pi.Process) == 0)
            {
                var error = Marshal.GetLastPInvokeError();
                _ = Kernel32.TerminateProcess(pi.Process, 1); // never started running (suspended)
                throw new RpcException(RpcErrorCodes.Failed, $"AssignProcessToJobObject failed (error {error}).");
            }

            if (Kernel32.ResumeThread(pi.Thread) == uint.MaxValue)
            {
                var error = Marshal.GetLastPInvokeError();
                _ = Kernel32.TerminateProcess(pi.Process, 1);
                throw new RpcException(RpcErrorCodes.Failed, $"ResumeThread failed (error {error}).");
            }

            return new SpawnResult { Pid = (int)pi.ProcessId, Mode = "job" };
        }
        finally
        {
            _ = Kernel32.CloseHandle(pi.Thread);
            _ = Kernel32.CloseHandle(pi.Process);
        }
    }

    public SpawnResult LaunchBreakaway(SpawnRequest request)
    {
        var launch = ProcessLaunchValidator.Validate(request);
        var pi = Create(launch, Kernel32.CreateBreakawayFromJob);
        _ = Kernel32.CloseHandle(pi.Thread);
        _ = Kernel32.CloseHandle(pi.Process);
        return new SpawnResult { Pid = (int)pi.ProcessId, Mode = "breakaway" };
    }

    private static Kernel32.ProcessInformation Create(ValidatedLaunch launch, uint flags)
    {
        var si = new Kernel32.StartupInfo { Cb = (uint)sizeof(Kernel32.StartupInfo) };
        Kernel32.ProcessInformation pi;
        // CreateProcessW may modify lpCommandLine in place, so it gets its own writable, NUL-terminated buffer.
        var commandLine = new char[launch.CommandLine.Length + 1];
        launch.CommandLine.CopyTo(commandLine);
        int ok;
        fixed (char* app = launch.Executable)
        fixed (char* cmd = commandLine)
        fixed (char* cwdBuffer = launch.WorkingDirectory ?? string.Empty)
        {
            var cwd = launch.WorkingDirectory is null ? null : cwdBuffer;
            ok = Kernel32.CreateProcessW(app, cmd, 0, 0, 0, flags | Kernel32.CreateUnicodeEnvironment, 0, cwd, &si, &pi);
        }

        if (ok == 0)
        {
            var error = Marshal.GetLastPInvokeError();
            throw new RpcException(RpcErrorCodes.Failed, $"CreateProcessW failed (error {error}).");
        }

        return pi;
    }

    private nint EnsureJob()
    {
        lock (_gate)
        {
            if (_job != 0)
            {
                return _job;
            }

            var job = Kernel32.CreateJobObjectW(0, 0);
            if (job == 0)
            {
                throw new RpcException(RpcErrorCodes.Failed, $"CreateJobObjectW failed (error {Marshal.GetLastPInvokeError()}).");
            }

            var info = new Kernel32.JobObjectExtendedLimitInformation();
            info.BasicLimitInformation.LimitFlags = Kernel32.JobObjectLimitKillOnJobClose | Kernel32.JobObjectLimitBreakawayOk;
            if (Kernel32.SetInformationJobObject(
                    job,
                    Kernel32.JobObjectExtendedLimitInformationClass,
                    &info,
                    (uint)sizeof(Kernel32.JobObjectExtendedLimitInformation)) == 0)
            {
                var error = Marshal.GetLastPInvokeError();
                _ = Kernel32.CloseHandle(job);
                throw new RpcException(RpcErrorCodes.Failed, $"SetInformationJobObject failed (error {error}).");
            }

            _job = job;
            return job;
        }
    }

    /// <summary>Closing the last job handle terminates every process in the job (KILL_ON_JOB_CLOSE).</summary>
    public void Dispose()
    {
        lock (_gate)
        {
            if (_job != 0)
            {
                _ = Kernel32.CloseHandle(_job);
                _job = 0;
            }
        }
    }
}

/// <summary>
/// Opens (or creates) the manual-reset event <c>Global\QouchPotato.Shutdown</c> and raises
/// <see cref="ShutdownRequested"/> once the updater sets it, so the daemon can shut down gracefully.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class Win32ShutdownListener : IShutdownListener
{
    private readonly CancellationTokenSource _stop = new();
    private EventWaitHandle? _event;
    private RegisteredWaitHandle? _registration;

    public bool IsSupported => true;

    public event Action? ShutdownRequested;

    public void Start()
    {
        if (_event is not null)
        {
            return;
        }

        _event = new EventWaitHandle(false, EventResetMode.ManualReset, UpdateEndpoints.ShutdownEventName, out _);
        _registration = ThreadPool.RegisterWaitForSingleObject(
            _event,
            (_, timedOut) =>
            {
                if (!timedOut && !_stop.IsCancellationRequested)
                {
                    ShutdownRequested?.Invoke();
                }
            },
            null,
            Timeout.Infinite,
            executeOnlyOnce: true);
    }

    public void Dispose()
    {
        _stop.Cancel();
        _registration?.Unregister(null);
        _event?.Dispose();
        _stop.Dispose();
    }
}
