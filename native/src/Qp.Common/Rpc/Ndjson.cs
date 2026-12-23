using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Qp.Common.Json;

namespace Qp.Common.Rpc;

public enum NdjsonReadStatus
{
    /// <summary>A complete, non-empty line was read (<see cref="NdjsonReadResult.Line"/>).</summary>
    Line,

    /// <summary>A line exceeded the limit; it was discarded up to (and including) its terminating newline.</summary>
    TooLong,

    /// <summary>The stream ended.</summary>
    EndOfStream,
}

public readonly record struct NdjsonReadResult(NdjsonReadStatus Status, string? Line);

/// <summary>
/// Reads newline-delimited UTF-8 lines from a stream with a hard per-line size limit. Oversized lines are never
/// buffered completely: the reader switches to discard mode and resynchronises on the next <c>\n</c>.
/// Blank lines are skipped and a trailing <c>\r</c> is removed (CRLF tolerant).
/// </summary>
public sealed class NdjsonReader
{
    /// <summary>Default limit for one line (1 MiB).</summary>
    public const int DefaultMaxLineBytes = 1024 * 1024;

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private readonly Stream _stream;
    private readonly int _maxLineBytes;
    private readonly byte[] _buffer = new byte[16 * 1024];
    private int _start;
    private int _end;

    public NdjsonReader(Stream stream, int maxLineBytes = DefaultMaxLineBytes)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxLineBytes, 1);
        _stream = stream;
        _maxLineBytes = maxLineBytes;
    }

    public int MaxLineBytes => _maxLineBytes;

    public async ValueTask<NdjsonReadResult> ReadAsync(CancellationToken cancellationToken = default)
    {
        var line = new ArrayBufferWriter<byte>(256);
        var discarding = false;
        while (true)
        {
            if (_start == _end)
            {
                _start = 0;
                _end = await _stream.ReadAsync(_buffer.AsMemory(), cancellationToken).ConfigureAwait(false);
                if (_end == 0)
                {
                    if (discarding)
                    {
                        return new NdjsonReadResult(NdjsonReadStatus.TooLong, null);
                    }

                    var tail = Decode(line.WrittenSpan);
                    return tail is null
                        ? new NdjsonReadResult(NdjsonReadStatus.EndOfStream, null)
                        : new NdjsonReadResult(NdjsonReadStatus.Line, tail);
                }
            }

            var available = _buffer.AsSpan(_start, _end - _start);
            var newline = available.IndexOf((byte)'\n');
            var chunk = newline >= 0 ? available[..newline] : available;
            if (!discarding)
            {
                if (line.WrittenCount + chunk.Length > _maxLineBytes)
                {
                    discarding = true;
                    line.Clear();
                }
                else
                {
                    line.Write(chunk);
                }
            }

            if (newline < 0)
            {
                _start = _end;
                continue;
            }

            _start += newline + 1;
            if (discarding)
            {
                return new NdjsonReadResult(NdjsonReadStatus.TooLong, null);
            }

            var text = Decode(line.WrittenSpan);
            line.Clear();
            if (text is not null)
            {
                return new NdjsonReadResult(NdjsonReadStatus.Line, text);
            }
        }
    }

    /// <summary>Decodes one line; returns <c>null</c> for blank lines.</summary>
    private static string? Decode(ReadOnlySpan<byte> bytes)
    {
        if (!bytes.IsEmpty && bytes[^1] == (byte)'\r')
        {
            bytes = bytes[..^1];
        }

        if (bytes.IsEmpty)
        {
            return null;
        }

        var text = Utf8NoBom.GetString(bytes);
        return string.IsNullOrWhiteSpace(text) ? null : text;
    }
}

/// <summary>
/// Writes one JSON document per line. Serialisation uses source-generated <see cref="JsonTypeInfo{T}"/> only
/// (NativeAOT safe); the JSON writer escapes control characters, so a document can never span multiple lines.
/// Writes are serialised with a lock so responses and events never interleave.
/// </summary>
public sealed class NdjsonWriter : IDisposable
{
    private static readonly byte[] Newline = [(byte)'\n'];

    private readonly Stream _stream;
    private readonly int _maxLineBytes;
    private readonly SemaphoreSlim _lock = new(1, 1);

    public NdjsonWriter(Stream stream, int maxLineBytes = NdjsonReader.DefaultMaxLineBytes)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxLineBytes, 1);
        _stream = stream;
        _maxLineBytes = maxLineBytes;
    }

    public async Task WriteAsync<T>(T value, JsonTypeInfo<T> typeInfo, CancellationToken cancellationToken = default)
    {
        var payload = JsonSerializer.SerializeToUtf8Bytes(value, typeInfo);
        if (payload.Length > _maxLineBytes)
        {
            throw new InvalidOperationException(
                $"Serialised NDJSON line ({payload.Length} bytes) exceeds the limit of {_maxLineBytes} bytes.");
        }

        await _lock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _stream.WriteAsync(payload, cancellationToken).ConfigureAwait(false);
            await _stream.WriteAsync(Newline, cancellationToken).ConfigureAwait(false);
            await _stream.FlushAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lock.Release();
        }
    }

    public void Dispose() => _lock.Dispose();
}

/// <summary>Parsing and response helpers shared by the helper RPC server and the broker.</summary>
public static class RpcCodec
{
    /// <summary>Parses a request line. On failure <paramref name="error"/> is a ready-to-send response.</summary>
    public static bool TryParseRequest(string line, out RpcRequest request, out RpcResponse error)
    {
        request = new RpcRequest();
        error = new RpcResponse();
        RpcRequest? parsed;
        try
        {
            parsed = JsonSerializer.Deserialize(line, QpJsonContext.Default.RpcRequest);
        }
        catch (JsonException ex)
        {
            error = Failure(null, RpcErrorCodes.ParseError, $"Invalid JSON: {ex.Message}");
            return false;
        }

        if (parsed is null)
        {
            error = Failure(null, RpcErrorCodes.InvalidRequest, "Request must be a JSON object.");
            return false;
        }

        if (parsed.Id is null)
        {
            error = Failure(null, RpcErrorCodes.InvalidRequest, "Request is missing a numeric \"id\".");
            return false;
        }

        if (string.IsNullOrWhiteSpace(parsed.Method))
        {
            error = Failure(parsed.Id, RpcErrorCodes.InvalidRequest, "Request is missing \"method\".");
            return false;
        }

        request = parsed;
        return true;
    }

    public static RpcResponse Success<T>(long? id, T result, JsonTypeInfo<T> typeInfo) =>
        new() { Id = id, Result = JsonSerializer.SerializeToElement(result, typeInfo) };

    public static RpcResponse Failure(long? id, string code, string message) =>
        new() { Id = id, Error = new RpcError { Code = code, Message = message } };

    /// <summary>Deserialises request params with a source-generated type; missing params yield <c>null</c>.</summary>
    public static T? ReadParams<T>(RpcRequest request, JsonTypeInfo<T> typeInfo)
        where T : class
    {
        if (!request.HasParams)
        {
            return null;
        }

        try
        {
            return request.Params!.Value.Deserialize(typeInfo);
        }
        catch (JsonException ex)
        {
            throw RpcException.InvalidParams($"Invalid params for {request.Method}: {ex.Message}");
        }
    }
}
