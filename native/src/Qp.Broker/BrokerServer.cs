using Qp.Common.Broker;
using Qp.Common.Json;
using Qp.Common.Rpc;

namespace Qp.Broker;

/// <summary>One accepted client connection (a named pipe instance in production, in-memory streams in tests).</summary>
public interface IBrokerConnection : IAsyncDisposable
{
    Stream Input { get; }

    Stream Output { get; }
}

/// <summary>Accepts client connections. Abstracted so the dispatcher/server logic is testable on Linux.</summary>
public interface IBrokerTransport : IAsyncDisposable
{
    Task<IBrokerConnection> AcceptAsync(CancellationToken cancellationToken);
}

/// <summary>Accept loop + per-connection NDJSON request/response handling.</summary>
public sealed class BrokerServer
{
    public const string ServiceName = "QouchPotatoBroker";

    /// <summary>Full pipe path: <c>\\.\pipe\QouchPotato.Broker</c>.</summary>
    public const string PipeName = "QouchPotato.Broker";

    /// <summary>Requests processed per connection before it is closed (bounds a misbehaving client).</summary>
    public const int MaxRequestsPerConnection = 1024;

    private readonly IBrokerTransport _transport;
    private readonly BrokerCommandDispatcher _dispatcher;
    private readonly TextWriter _log;

    public BrokerServer(IBrokerTransport transport, BrokerCommandDispatcher dispatcher, TextWriter? log = null)
    {
        ArgumentNullException.ThrowIfNull(transport);
        ArgumentNullException.ThrowIfNull(dispatcher);
        _transport = transport;
        _dispatcher = dispatcher;
        _log = log ?? TextWriter.Null;
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        var connections = new List<Task>();
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                IBrokerConnection connection;
                try
                {
                    connection = await _transport.AcceptAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    break;
                }
                catch (IOException ex)
                {
                    // e.g. all pipe instances busy – back off instead of tearing the broker down.
                    _log.WriteLine($"[qp-broker] accept failed: {ex.Message}");
                    try
                    {
                        await Task.Delay(TimeSpan.FromMilliseconds(250), cancellationToken).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }

                    continue;
                }

                connections.RemoveAll(t => t.IsCompleted);
                connections.Add(ServeAsync(connection, cancellationToken));
            }
        }
        finally
        {
            try
            {
                await Task.WhenAll(connections).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is OperationCanceledException or IOException)
            {
                // Connections are torn down on shutdown.
            }
        }
    }

    private async Task ServeAsync(IBrokerConnection connection, CancellationToken cancellationToken)
    {
        await using (connection.ConfigureAwait(false))
        {
            try
            {
                await HandleConnectionAsync(connection.Input, connection.Output, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _log.WriteLine($"[qp-broker] connection failed: {ex.Message}");
            }
        }
    }

    /// <summary>Serves one connection until EOF, an I/O error or <see cref="MaxRequestsPerConnection"/>.</summary>
    public async Task HandleConnectionAsync(Stream input, Stream output, CancellationToken cancellationToken)
    {
        var reader = new NdjsonReader(input, BrokerRequestValidator.MaxRequestBytes);
        using var writer = new NdjsonWriter(output);
        for (var handled = 0; handled < MaxRequestsPerConnection; handled++)
        {
            var read = await reader.ReadAsync(cancellationToken).ConfigureAwait(false);
            BrokerResponse response;
            switch (read.Status)
            {
                case NdjsonReadStatus.EndOfStream:
                    return;
                case NdjsonReadStatus.TooLong:
                    response = new BrokerResponse
                    {
                        Ok = false,
                        Error = new RpcError
                        {
                            Code = RpcErrorCodes.RequestTooLarge,
                            Message = $"Request exceeds {BrokerRequestValidator.MaxRequestBytes} bytes.",
                        },
                    };
                    break;
                default:
                    response = await _dispatcher.DispatchLineAsync(read.Line!, cancellationToken).ConfigureAwait(false);
                    break;
            }

            await writer.WriteAsync(response, QpJsonContext.Default.BrokerResponse, cancellationToken).ConfigureAwait(false);
        }
    }
}
