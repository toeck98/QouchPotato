using System.Reflection;
using Qp.Common.Helper;
using Qp.Common.Json;
using Qp.Common.Rpc;
using Qp.WinHelper.Providers;

namespace Qp.WinHelper;

/// <summary>
/// NDJSON-RPC loop over stdin/stdout. One JSON request per line in, one JSON response (or event) per line out.
/// <list type="bullet">
/// <item>Only protocol lines are ever written to <c>output</c>; diagnostics go to <c>log</c> (stderr).</item>
/// <item>EOF on <c>input</c> ends the loop gracefully (exit code 0).</item>
/// <item>Handler exceptions become structured <see cref="RpcError"/>s; the loop keeps running.</item>
/// </list>
/// </summary>
public sealed class HelperRpcServer : IDisposable
{
    private readonly HelperProviders _providers;
    private readonly NdjsonReader _reader;
    private readonly NdjsonWriter _writer;
    private readonly TextWriter _log;
    private readonly object _logLock = new();

    public HelperRpcServer(
        HelperProviders providers,
        Stream input,
        Stream output,
        TextWriter log,
        int maxLineBytes = NdjsonReader.DefaultMaxLineBytes)
    {
        ArgumentNullException.ThrowIfNull(providers);
        ArgumentNullException.ThrowIfNull(log);
        _providers = providers;
        _reader = new NdjsonReader(input, maxLineBytes);
        _writer = new NdjsonWriter(output, maxLineBytes);
        _log = log;
    }

    public static string Version { get; } =
        typeof(HelperRpcServer).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            .Split('+')[0]
        ?? "0.0.0";

    public async Task<int> RunAsync(CancellationToken cancellationToken = default)
    {
        _providers.Smtc.Changed += OnSmtcChanged;
        _providers.Shutdown.ShutdownRequested += OnShutdownRequested;
        try
        {
            _providers.Shutdown.Start();
        }
        catch (Exception ex)
        {
            Log($"shutdown listener unavailable: {ex.Message}");
        }

        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                var read = await _reader.ReadAsync(cancellationToken).ConfigureAwait(false);
                switch (read.Status)
                {
                    case NdjsonReadStatus.EndOfStream:
                        Log("stdin closed, exiting");
                        return 0;
                    case NdjsonReadStatus.TooLong:
                        await SendAsync(
                                RpcCodec.Failure(null, RpcErrorCodes.RequestTooLarge, $"Request exceeds {_reader.MaxLineBytes} bytes."),
                                cancellationToken)
                            .ConfigureAwait(false);
                        continue;
                    default:
                        var response = await HandleLineAsync(read.Line!).ConfigureAwait(false);
                        await SendAsync(response, cancellationToken).ConfigureAwait(false);
                        continue;
                }
            }

            return 0;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return 0;
        }
        finally
        {
            _providers.Smtc.Changed -= OnSmtcChanged;
            _providers.Shutdown.ShutdownRequested -= OnShutdownRequested;
        }
    }

    /// <summary>Processes one request line and returns the response (never throws).</summary>
    public Task<RpcResponse> HandleLineAsync(string line)
    {
        if (!RpcCodec.TryParseRequest(line, out var request, out var parseError))
        {
            return Task.FromResult(parseError);
        }

        try
        {
            return Task.FromResult(Dispatch(request));
        }
        catch (RpcException ex)
        {
            return Task.FromResult(RpcCodec.Failure(request.Id, ex.Code, ex.Message));
        }
        catch (Exception ex)
        {
            Log($"unhandled error in {request.Method}: {ex}");
            return Task.FromResult(
                RpcCodec.Failure(request.Id, RpcErrorCodes.InternalError, $"{ex.GetType().Name}: {ex.Message}"));
        }
    }

    private RpcResponse Dispatch(RpcRequest request)
    {
        var id = request.Id;
        var ctx = QpJsonContext.Default;
        switch (request.Method)
        {
            case HelperMethods.Ping:
                return RpcCodec.Success(
                    id,
                    new PingResult { Version = Version, Pid = Environment.ProcessId, Platform = _providers.Platform },
                    ctx.PingResult);

            case HelperMethods.Capabilities:
                return RpcCodec.Success(id, BuildCapabilities(), ctx.HelperCapabilities);

            case HelperMethods.GetIdle:
                return RpcCodec.Success(id, _providers.Idle.GetIdle(), ctx.IdleInfo);

            case HelperMethods.SetExecutionState:
                var state = RpcCodec.ReadParams(request, ctx.ExecutionStateRequest)
                    ?? throw RpcException.InvalidParams("params {keepAwake, keepDisplayOn} are required.");
                return RpcCodec.Success(id, _providers.ExecutionState.Set(state), ctx.ExecutionStateResult);

            case HelperMethods.GetAudioEndpoints:
                return RpcCodec.Success(id, _providers.Audio.GetEndpoints(), ctx.AudioEndpointsResult);

            case HelperMethods.SelectAudioEndpoint:
                var select = RpcCodec.ReadParams(request, ctx.AudioSelectRequest);
                if (string.IsNullOrEmpty(select?.Id) || select.Volume is < 0 or > 1 or double.NaN)
                {
                    throw RpcException.InvalidParams("params {id, volume 0..1} are required.");
                }

                return RpcCodec.Success(id, _providers.Audio.Select(select), ctx.AudioSelectResult);

            case HelperMethods.GetSmtcState:
                return RpcCodec.Success(id, _providers.Smtc.GetSnapshot(), ctx.SmtcSnapshot);

            case HelperMethods.GetSteamRunningAppId:
                return RpcCodec.Success(id, _providers.Steam.GetState(), ctx.SteamState);

            case HelperMethods.GetDisplayTopology:
                return RpcCodec.Success(id, _providers.Display.GetTopology(), ctx.DisplayTopology);

            case HelperMethods.SpawnInJob:
                return RpcCodec.Success(
                    id,
                    _providers.Processes.SpawnInJob(RpcCodec.ReadParams(request, ctx.SpawnRequest) ?? new SpawnRequest()),
                    ctx.SpawnResult);

            case HelperMethods.LaunchBreakaway:
                return RpcCodec.Success(
                    id,
                    _providers.Processes.LaunchBreakaway(RpcCodec.ReadParams(request, ctx.SpawnRequest) ?? new SpawnRequest()),
                    ctx.SpawnResult);

            default:
                throw new RpcException(RpcErrorCodes.MethodNotFound, $"Unknown method '{request.Method}'.");
        }
    }

    private HelperCapabilities BuildCapabilities() => new()
    {
        Platform = _providers.Platform,
        Version = Version,
        Idle = _providers.Idle.IsSupported,
        ExecutionState = _providers.ExecutionState.IsSupported,
        AudioEndpoints = _providers.Audio.IsSupported,
        AudioVolume = _providers.Audio.IsVolumeSupported,
        Smtc = _providers.Smtc.IsSupported,
        Steam = _providers.Steam.IsSupported,
        DisplayTopology = _providers.Display.IsSupported,
        JobObjects = _providers.Processes.IsSupported,
        ShutdownEvent = _providers.Shutdown.IsSupported,
        Methods = HelperMethods.All,
    };

    private Task SendAsync(RpcResponse response, CancellationToken cancellationToken) =>
        _writer.WriteAsync(response, QpJsonContext.Default.RpcResponse, cancellationToken);

    private void OnSmtcChanged(SmtcSnapshot snapshot) =>
        EmitEvent(HelperEvents.SmtcChanged, System.Text.Json.JsonSerializer.SerializeToElement(snapshot, QpJsonContext.Default.SmtcSnapshot));

    private void OnShutdownRequested() =>
        EmitEvent(
            HelperEvents.ShutdownRequested,
            System.Text.Json.JsonSerializer.SerializeToElement(
                new ShutdownRequestedEvent { Source = "named_event" },
                QpJsonContext.Default.ShutdownRequestedEvent));

    private void EmitEvent(string name, System.Text.Json.JsonElement data)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                await _writer.WriteAsync(new RpcEvent { Event = name, Data = data }, QpJsonContext.Default.RpcEvent)
                    .ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Log($"failed to emit {name}: {ex.Message}");
            }
        });
    }

    private void Log(string message)
    {
        lock (_logLock)
        {
            _log.WriteLine($"[qp-winhelper] {message}");
            _log.Flush();
        }
    }

    public void Dispose() => _writer.Dispose();
}
