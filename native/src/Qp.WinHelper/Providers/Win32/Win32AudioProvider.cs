using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Qp.Common.Helper;
using Qp.Common.Rpc;

namespace Qp.WinHelper.Providers.Win32;

/// <summary>
/// Audio outputs via Core Audio (MMDevice API, <c>IAudioEndpointVolume</c>), through raw vtable calls like DXGI.
/// Windows has no documented call that changes the default output; <c>IPolicyConfig</c> is what its own sound
/// settings use and has been stable since Windows 7. If it ever goes away, <see cref="Select"/> fails and the
/// output stays as the user set it.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed unsafe class Win32AudioProvider : IAudioProvider
{
    public bool IsSupported => true;

    public bool IsVolumeSupported => true;

    public AudioEndpointsResult GetEndpoints()
    {
        using var com = new CoreAudio.Apartment();
        void* enumerator = null;
        void* collection = null;
        try
        {
            var hr = CoreAudio.CreateEnumerator(&enumerator);
            if (hr >= 0)
            {
                hr = CoreAudio.EnumAudioEndpoints(enumerator, &collection);
            }

            if (hr < 0)
            {
                // Without the audio service there are no outputs.
                return new AudioEndpointsResult
                {
                    Supported = true,
                    Source = "coreaudio",
                    VolumeSupported = true,
                    Reason = $"Core Audio failed (0x{hr:X8}).",
                };
            }

            var defaultId = DefaultId(enumerator);
            var endpoints = new List<AudioEndpoint>();
            uint count = 0;
            _ = CoreAudio.GetCount(collection, &count);
            for (uint i = 0; i < count && i < 64; i++)
            {
                void* device = null;
                if (CoreAudio.Item(collection, i, &device) < 0)
                {
                    continue;
                }

                try
                {
                    if (Describe(device, defaultId) is { } endpoint)
                    {
                        endpoints.Add(endpoint);
                    }
                }
                finally
                {
                    Dxgi.Release(device);
                }
            }

            return new AudioEndpointsResult
            {
                Supported = true,
                Source = "coreaudio",
                VolumeSupported = true,
                Endpoints = endpoints,
            };
        }
        finally
        {
            Dxgi.Release(collection);
            Dxgi.Release(enumerator);
        }
    }

    public AudioSelectResult Select(AudioSelectRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        using var com = new CoreAudio.Apartment();
        void* enumerator = null;
        void* device = null;
        void* policy = null;
        try
        {
            Check(CoreAudio.CreateEnumerator(&enumerator), "MMDeviceEnumerator");
            fixed (char* id = request.Id)
            {
                if (CoreAudio.GetDevice(enumerator, id, &device) < 0)
                {
                    throw RpcException.InvalidParams("Unknown audio endpoint.");
                }

                if (DefaultId(enumerator) != request.Id)
                {
                    Check(CoreAudio.CreatePolicyConfig(&policy), "IPolicyConfig");
                    // Not the one for calls: a headset may keep it.
                    Check(CoreAudio.SetDefaultEndpoint(policy, id, CoreAudio.RoleConsole), "SetDefaultEndpoint");
                    Check(CoreAudio.SetDefaultEndpoint(policy, id, CoreAudio.RoleMultimedia), "SetDefaultEndpoint");
                }
            }

            if (request.Volume is { } volume)
            {
                SetVolume(device, (float)volume);
            }

            return new AudioSelectResult { Supported = true, Id = request.Id };
        }
        finally
        {
            Dxgi.Release(policy);
            Dxgi.Release(device);
            Dxgi.Release(enumerator);
        }
    }

    private static void SetVolume(void* device, float volume)
    {
        void* control = null;
        Check(CoreAudio.ActivateVolume(device, &control), "IAudioEndpointVolume");
        try
        {
            Check(CoreAudio.SetMasterVolume(control, volume), "SetMasterVolumeLevelScalar");
            Check(CoreAudio.SetMute(control, 0), "SetMute");
        }
        finally
        {
            Dxgi.Release(control);
        }
    }

    private static string? DefaultId(void* enumerator)
    {
        void* device = null;
        if (CoreAudio.GetDefaultAudioEndpoint(enumerator, &device) < 0)
        {
            return null;
        }

        try
        {
            return CoreAudio.IdOf(device);
        }
        finally
        {
            Dxgi.Release(device);
        }
    }

    private static AudioEndpoint? Describe(void* device, string? defaultId)
    {
        if (CoreAudio.IdOf(device) is not { } id)
        {
            return null;
        }

        var endpoint = new AudioEndpoint
        {
            Id = id,
            Name = CoreAudio.FriendlyName(device) ?? "",
            Flow = "render",
            IsDefault = id == defaultId,
        };
        void* control = null;
        if (CoreAudio.ActivateVolume(device, &control) >= 0)
        {
            float level = 0;
            var muted = 0;
            if (CoreAudio.GetMasterVolume(control, &level) >= 0 && float.IsFinite(level))
            {
                endpoint.Volume = Math.Round(level, 3);
            }

            if (CoreAudio.GetMute(control, &muted) >= 0)
            {
                endpoint.Muted = muted != 0;
            }

            Dxgi.Release(control);
        }

        return endpoint;
    }

    private static void Check(int hr, string what)
    {
        if (hr < 0)
        {
            throw new RpcException(RpcErrorCodes.Failed, $"{what} failed (0x{hr:X8}).");
        }
    }
}

[SupportedOSPlatform("windows")]
internal static unsafe partial class CoreAudio
{
    public const uint RoleConsole = 0;
    public const uint RoleMultimedia = 1;

    private const uint ClsCtxAll = 0x17;
    private const uint FlowRender = 0;
    private const uint StateActive = 1;
    private const ushort VtLpwstr = 31;

    private static readonly Guid ClsidEnumerator = new("bcde0395-e52f-467c-8e3d-c4579291692e");
    private static readonly Guid IidEnumerator = new("a95664d2-9614-4f35-a746-de8db63617e6");
    private static readonly Guid IidEndpointVolume = new("5cdf2c82-841e-4546-9722-0cf74078229a");
    private static readonly Guid ClsidPolicyConfig = new("870af99c-171d-4f9e-af0d-e63df40c2bc9");
    private static readonly Guid IidPolicyConfig = new("f8679f50-850a-41cf-9c72-430f290290c8");
    private static readonly PropertyKey FriendlyNameKey = new()
    {
        FormatId = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"),
        PropertyId = 14,
    };

    [LibraryImport("ole32.dll")]
    private static partial int CoInitializeEx(void* reserved, uint coInit);

    [LibraryImport("ole32.dll")]
    private static partial void CoUninitialize();

    [LibraryImport("ole32.dll")]
    private static partial int CoCreateInstance(Guid* clsid, void* outer, uint context, Guid* iid, void** result);

    [LibraryImport("ole32.dll")]
    private static partial void CoTaskMemFree(void* memory);

    [LibraryImport("ole32.dll")]
    private static partial int PropVariantClear(PropVariant* value);

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey
    {
        public Guid FormatId;
        public uint PropertyId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropVariant
    {
        public ushort Type;
        public ushort Reserved1;
        public ushort Reserved2;
        public ushort Reserved3;
        public void* Pointer;
        public void* Pointer2;
    }

    /// <summary>COM for the current thread, as long as it is not disposed.</summary>
    public readonly struct Apartment : IDisposable
    {
        private readonly bool _owned;

        // Fails only if the thread already has COM of the other kind, which is just as good.
        public Apartment() => _owned = CoInitializeEx(null, 0) >= 0;

        public void Dispose()
        {
            if (_owned)
            {
                CoUninitialize();
            }
        }
    }

    public static int CreateEnumerator(void** result) => Create(ClsidEnumerator, IidEnumerator, result);

    public static int CreatePolicyConfig(void** result) => Create(ClsidPolicyConfig, IidPolicyConfig, result);

    private static int Create(Guid clsid, Guid iid, void** result) =>
        CoCreateInstance(&clsid, null, ClsCtxAll, &iid, result);

    private static void* Slot(void* self, int index) => (*(void***)self)[index];

    // IMMDeviceEnumerator: EnumAudioEndpoints(3), GetDefaultAudioEndpoint(4), GetDevice(5)
    public static int EnumAudioEndpoints(void* self, void** collection) =>
        ((delegate* unmanaged[Stdcall]<void*, uint, uint, void**, int>)Slot(self, 3))(self, FlowRender, StateActive, collection);

    public static int GetDefaultAudioEndpoint(void* self, void** device) =>
        ((delegate* unmanaged[Stdcall]<void*, uint, uint, void**, int>)Slot(self, 4))(self, FlowRender, RoleMultimedia, device);

    public static int GetDevice(void* self, char* id, void** device) =>
        ((delegate* unmanaged[Stdcall]<void*, char*, void**, int>)Slot(self, 5))(self, id, device);

    // IMMDeviceCollection: GetCount(3), Item(4)
    public static int GetCount(void* self, uint* count) =>
        ((delegate* unmanaged[Stdcall]<void*, uint*, int>)Slot(self, 3))(self, count);

    public static int Item(void* self, uint index, void** device) =>
        ((delegate* unmanaged[Stdcall]<void*, uint, void**, int>)Slot(self, 4))(self, index, device);

    // IMMDevice: Activate(3), OpenPropertyStore(4), GetId(5)
    public static int ActivateVolume(void* device, void** control)
    {
        var iid = IidEndpointVolume;
        return ((delegate* unmanaged[Stdcall]<void*, Guid*, uint, void*, void**, int>)Slot(device, 3))(
            device, &iid, ClsCtxAll, null, control);
    }

    public static string? IdOf(void* device)
    {
        char* id = null;
        if (((delegate* unmanaged[Stdcall]<void*, char**, int>)Slot(device, 5))(device, &id) < 0 || id == null)
        {
            return null;
        }

        var text = new string(id);
        CoTaskMemFree(id);
        return text;
    }

    public static string? FriendlyName(void* device)
    {
        void* store = null;
        if (((delegate* unmanaged[Stdcall]<void*, uint, void**, int>)Slot(device, 4))(device, 0, &store) < 0)
        {
            return null;
        }

        // IPropertyStore: GetValue(5)
        var key = FriendlyNameKey;
        PropVariant value = default;
        string? name = null;
        if (((delegate* unmanaged[Stdcall]<void*, PropertyKey*, PropVariant*, int>)Slot(store, 5))(store, &key, &value) >= 0)
        {
            if (value.Type == VtLpwstr && value.Pointer != null)
            {
                name = new string((char*)value.Pointer).Trim();
            }

            _ = PropVariantClear(&value);
        }

        Dxgi.Release(store);
        return name;
    }

    // IAudioEndpointVolume: SetMasterVolumeLevelScalar(7), GetMasterVolumeLevelScalar(9), SetMute(14), GetMute(15)
    public static int SetMasterVolume(void* self, float level) =>
        ((delegate* unmanaged[Stdcall]<void*, float, Guid*, int>)Slot(self, 7))(self, level, null);

    public static int GetMasterVolume(void* self, float* level) =>
        ((delegate* unmanaged[Stdcall]<void*, float*, int>)Slot(self, 9))(self, level);

    public static int SetMute(void* self, int muted) =>
        ((delegate* unmanaged[Stdcall]<void*, int, Guid*, int>)Slot(self, 14))(self, muted, null);

    public static int GetMute(void* self, int* muted) =>
        ((delegate* unmanaged[Stdcall]<void*, int*, int>)Slot(self, 15))(self, muted);

    // IPolicyConfig: SetDefaultEndpoint(13)
    public static int SetDefaultEndpoint(void* self, char* id, uint role) =>
        ((delegate* unmanaged[Stdcall]<void*, char*, uint, int>)Slot(self, 13))(self, id, role);
}
