using System.Runtime.InteropServices;
using System.Runtime.Versioning;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Qp.WinHelper.Providers.Win32;

// All declarations are blittable (integers, nint and raw pointers only), so the [LibraryImport] source generator
// emits direct calls without marshalling stubs – NativeAOT clean and free of SYSLIB10xx warnings.

[SupportedOSPlatform("windows")]
internal static unsafe partial class User32
{
    public const uint DisplayDeviceAttachedToDesktop = 0x00000001;
    public const uint DisplayDevicePrimaryDevice = 0x00000004;
    public const uint EnumCurrentSettings = unchecked((uint)-1);

    [LibraryImport("user32.dll", SetLastError = true)]
    public static partial int GetLastInputInfo(LastInputInfo* plii);

    [LibraryImport("user32.dll", EntryPoint = "EnumDisplayDevicesW")]
    public static partial int EnumDisplayDevices(char* lpDevice, uint iDevNum, DisplayDevice* lpDisplayDevice, uint dwFlags);

    [LibraryImport("user32.dll", EntryPoint = "EnumDisplaySettingsW")]
    public static partial int EnumDisplaySettings(char* lpszDeviceName, uint iModeNum, DevMode* lpDevMode);

    [StructLayout(LayoutKind.Sequential)]
    public struct LastInputInfo
    {
        public uint CbSize;
        public uint DwTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DisplayDevice
    {
        public uint Cb;
        public fixed char DeviceName[32];
        public fixed char DeviceString[128];
        public uint StateFlags;
        public fixed char DeviceId[128];
        public fixed char DeviceKey[128];
    }

    /// <summary>DEVMODEW (display variant of the unions), 220 bytes.</summary>
    [StructLayout(LayoutKind.Sequential)]
    public struct DevMode
    {
        public fixed char DeviceName[32];
        public ushort SpecVersion;
        public ushort DriverVersion;
        public ushort Size;
        public ushort DriverExtra;
        public uint Fields;
        public int PositionX;
        public int PositionY;
        public uint DisplayOrientation;
        public uint DisplayFixedOutput;
        public short Color;
        public short Duplex;
        public short YResolution;
        public short TTOption;
        public short Collate;
        public fixed char FormName[32];
        public ushort LogPixels;
        public uint BitsPerPel;
        public uint PelsWidth;
        public uint PelsHeight;
        public uint DisplayFlags;
        public uint DisplayFrequency;
        public uint IcmMethod;
        public uint IcmIntent;
        public uint MediaType;
        public uint DitherType;
        public uint Reserved1;
        public uint Reserved2;
        public uint PanningWidth;
        public uint PanningHeight;
    }
}

[SupportedOSPlatform("windows")]
internal static unsafe partial class Kernel32
{
    public const uint EsSystemRequired = 0x00000001;
    public const uint EsDisplayRequired = 0x00000002;
    public const uint EsContinuous = 0x80000000;

    public const uint CreateSuspended = 0x00000004;
    public const uint CreateUnicodeEnvironment = 0x00000400;
    public const uint CreateBreakawayFromJob = 0x01000000;

    public const int JobObjectExtendedLimitInformationClass = 9;
    public const uint JobObjectLimitBreakawayOk = 0x00000800;
    public const uint JobObjectLimitKillOnJobClose = 0x00002000;

    [LibraryImport("kernel32.dll")]
    public static partial uint SetThreadExecutionState(uint esFlags);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial nint CreateJobObjectW(nint lpJobAttributes, nint lpName);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial int SetInformationJobObject(nint hJob, int jobObjectInfoClass, void* lpJobObjectInfo, uint cbJobObjectInfoLength);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial int AssignProcessToJobObject(nint hJob, nint hProcess);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial int CreateProcessW(
        char* lpApplicationName,
        char* lpCommandLine,
        nint lpProcessAttributes,
        nint lpThreadAttributes,
        int bInheritHandles,
        uint dwCreationFlags,
        nint lpEnvironment,
        char* lpCurrentDirectory,
        StartupInfo* lpStartupInfo,
        ProcessInformation* lpProcessInformation);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial uint ResumeThread(nint hThread);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial int TerminateProcess(nint hProcess, uint uExitCode);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial int CloseHandle(nint hObject);

    [StructLayout(LayoutKind.Sequential)]
    public struct StartupInfo
    {
        public uint Cb;
        public nint Reserved;
        public nint Desktop;
        public nint Title;
        public uint X;
        public uint Y;
        public uint XSize;
        public uint YSize;
        public uint XCountChars;
        public uint YCountChars;
        public uint FillAttribute;
        public uint Flags;
        public ushort ShowWindow;
        public ushort CbReserved2;
        public nint Reserved2;
        public nint StdInput;
        public nint StdOutput;
        public nint StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessInformation
    {
        public nint Process;
        public nint Thread;
        public uint ProcessId;
        public uint ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JobObjectBasicLimitInformation
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public nuint MinimumWorkingSetSize;
        public nuint MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JobObjectExtendedLimitInformation
    {
        public JobObjectBasicLimitInformation BasicLimitInformation;
        public IoCounters IoInfo;
        public nuint ProcessMemoryLimit;
        public nuint JobMemoryLimit;
        public nuint PeakProcessMemoryUsed;
        public nuint PeakJobMemoryUsed;
    }
}

[SupportedOSPlatform("windows")]
internal static unsafe partial class WinMm
{
    [LibraryImport("winmm.dll")]
    public static partial uint waveOutGetNumDevs();

    [LibraryImport("winmm.dll")]
    public static partial uint waveOutGetDevCapsW(nuint uDeviceId, WaveOutCaps* pwoc, uint cbwoc);

    [StructLayout(LayoutKind.Sequential)]
    public struct WaveOutCaps
    {
        public ushort Mid;
        public ushort Pid;
        public uint DriverVersion;
        public fixed char ProductName[32];
        public uint Formats;
        public ushort Channels;
        public ushort Reserved1;
        public uint Support;
    }
}

[SupportedOSPlatform("windows")]
internal static unsafe partial class Dxgi
{
    public const int ErrorNotFound = unchecked((int)0x887A0002);
    public const uint AdapterFlagSoftware = 2;

    /// <summary>IID_IDXGIFactory1 {770aae78-f26f-4dba-a829-253c83d1b387}.</summary>
    public static readonly Guid IidFactory1 = new("770aae78-f26f-4dba-a829-253c83d1b387");

    // COM vtable slots: IUnknown(0-2) → IDXGIObject(3-6) → IDXGIFactory(7-11) → IDXGIFactory1(12-13)
    //                   IUnknown(0-2) → IDXGIObject(3-6) → IDXGIAdapter(7-9)  → IDXGIAdapter1(10)
    public const int SlotRelease = 2;
    public const int SlotFactoryEnumAdapters1 = 12;
    public const int SlotAdapterGetDesc1 = 10;

    [LibraryImport("dxgi.dll")]
    public static partial int CreateDXGIFactory1(Guid* riid, void** ppFactory);

    [StructLayout(LayoutKind.Sequential)]
    public struct AdapterDesc1
    {
        public fixed char Description[128];
        public uint VendorId;
        public uint DeviceId;
        public uint SubSysId;
        public uint Revision;
        public nuint DedicatedVideoMemory;
        public nuint DedicatedSystemMemory;
        public nuint SharedSystemMemory;
        public uint AdapterLuidLowPart;
        public int AdapterLuidHighPart;
        public uint Flags;
    }

    public static void Release(void* unknown)
    {
        if (unknown == null)
        {
            return;
        }

        var vtbl = *(void***)unknown;
        _ = ((delegate* unmanaged[Stdcall]<void*, uint>)vtbl[SlotRelease])(unknown);
    }
}

internal static unsafe class NativeStrings
{
    /// <summary>Reads a NUL-terminated UTF-16 string from a fixed-size buffer.</summary>
    public static string FromFixed(char* buffer, int capacity)
    {
        var span = new ReadOnlySpan<char>(buffer, capacity);
        var end = span.IndexOf('\0');
        return (end >= 0 ? span[..end] : span).ToString().Trim();
    }
}
