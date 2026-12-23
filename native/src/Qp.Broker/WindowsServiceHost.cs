using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Qp.Broker;

/// <summary>
/// Minimal Windows service host on top of <c>advapi32</c> (<c>StartServiceCtrlDispatcherW</c>,
/// <c>RegisterServiceCtrlHandlerExW</c>, <c>SetServiceStatus</c>) using <c>[UnmanagedCallersOnly]</c> callbacks –
/// NativeAOT friendly and without the Microsoft.Extensions.Hosting.WindowsServices dependency tree.
/// Accepts STOP and SHUTDOWN; both cancel the token passed to the service body.
/// </summary>
[SupportedOSPlatform("windows")]
internal static unsafe partial class WindowsServiceHost
{
    private const uint ServiceWin32OwnProcess = 0x00000010;
    private const uint ServiceStopped = 0x00000001;
    private const uint ServiceStartPending = 0x00000002;
    private const uint ServiceStopPending = 0x00000003;
    private const uint ServiceRunning = 0x00000004;
    private const uint ServiceAcceptStop = 0x00000001;
    private const uint ServiceAcceptShutdown = 0x00000004;
    private const uint ServiceControlStop = 0x00000001;
    private const uint ServiceControlInterrogate = 0x00000004;
    private const uint ServiceControlShutdown = 0x00000005;
    private const uint NoError = 0;
    private const uint ErrorCallNotImplemented = 120;

    /// <summary>Returned by StartServiceCtrlDispatcherW when the process was not started by the SCM.</summary>
    public const int ErrorFailedServiceControllerConnect = 1063;

    private static readonly CancellationTokenSource Stop = new();
    private static Func<CancellationToken, Task>? s_body;
    private static nint s_serviceName;
    private static nint s_statusHandle;
    private static uint s_checkPoint;
    private static int s_exitCode;

    /// <summary>Runs <paramref name="body"/> as the service; returns a Win32 error code (0 on clean stop).</summary>
    public static int Run(string serviceName, Func<CancellationToken, Task> body)
    {
        ArgumentException.ThrowIfNullOrEmpty(serviceName);
        ArgumentNullException.ThrowIfNull(body);
        s_body = body;
        s_serviceName = Marshal.StringToHGlobalUni(serviceName);
        try
        {
            var table = stackalloc ServiceTableEntry[2];
            table[0].ServiceName = (char*)s_serviceName;
            table[0].ServiceProc = &ServiceMain;
            table[1] = default;
            if (StartServiceCtrlDispatcherW(table) == 0)
            {
                return Marshal.GetLastPInvokeError();
            }

            return s_exitCode;
        }
        finally
        {
            Marshal.FreeHGlobal(s_serviceName);
            s_serviceName = 0;
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvStdcall) })]
    private static void ServiceMain(uint argc, char** argv)
    {
        try
        {
            delegate* unmanaged[Stdcall]<uint, uint, void*, void*, uint> handler = &HandlerEx;
            s_statusHandle = RegisterServiceCtrlHandlerExW((char*)s_serviceName, (void*)handler, 0);
            if (s_statusHandle == 0)
            {
                s_exitCode = Marshal.GetLastPInvokeError();
                return;
            }

            Report(ServiceStartPending, 0, 5000);
            Report(ServiceRunning, 0, 0);
            try
            {
                s_body!(Stop.Token).GetAwaiter().GetResult();
                s_exitCode = 0;
            }
            catch (OperationCanceledException)
            {
                s_exitCode = 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[qp-broker] service body failed: {ex}");
                s_exitCode = 1;
            }

            Report(ServiceStopped, (uint)s_exitCode, 0);
        }
        catch (Exception ex)
        {
            // Never let an exception cross the native boundary.
            Console.Error.WriteLine($"[qp-broker] ServiceMain failed: {ex}");
        }
    }

    [UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvStdcall) })]
    private static uint HandlerEx(uint control, uint eventType, void* eventData, void* context)
    {
        try
        {
            switch (control)
            {
                case ServiceControlStop:
                case ServiceControlShutdown:
                    Report(ServiceStopPending, 0, 15000);
                    Stop.Cancel();
                    return NoError;
                case ServiceControlInterrogate:
                    return NoError;
                default:
                    return ErrorCallNotImplemented;
            }
        }
        catch (Exception)
        {
            return NoError;
        }
    }

    private static void Report(uint state, uint exitCode, uint waitHint)
    {
        var status = new ServiceStatus
        {
            ServiceType = ServiceWin32OwnProcess,
            CurrentState = state,
            ControlsAccepted = state == ServiceStartPending ? 0u : ServiceAcceptStop | ServiceAcceptShutdown,
            Win32ExitCode = exitCode,
            WaitHint = waitHint,
            CheckPoint = (state is ServiceRunning or ServiceStopped) ? 0u : ++s_checkPoint,
        };
        _ = SetServiceStatus(s_statusHandle, &status);
    }

    [LibraryImport("advapi32.dll", SetLastError = true)]
    private static partial int StartServiceCtrlDispatcherW(ServiceTableEntry* serviceStartTable);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    private static partial nint RegisterServiceCtrlHandlerExW(
        char* serviceName,
        void* handler,
        nint context);

    [LibraryImport("advapi32.dll", SetLastError = true)]
    private static partial int SetServiceStatus(nint statusHandle, ServiceStatus* status);

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceTableEntry
    {
        public char* ServiceName;
        public delegate* unmanaged[Stdcall]<uint, char**, void> ServiceProc;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
    }
}
