using System.Text.Json;
using System.Text.Json.Serialization;

namespace Qp.Common.Rpc;

/// <summary>
/// One NDJSON-RPC request line: <c>{"id":1,"method":"helper.ping","params":{...}}</c>.
/// </summary>
public sealed class RpcRequest
{
    public long? Id { get; set; }

    public string? Method { get; set; }

    public JsonElement? Params { get; set; }

    /// <summary>True when <see cref="Params"/> carries a value other than JSON <c>null</c>.</summary>
    [JsonIgnore]
    public bool HasParams => Params is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) };
}

/// <summary>
/// One NDJSON-RPC response line: exactly one of <see cref="Result"/> / <see cref="Error"/> is set.
/// <see cref="Id"/> is <c>null</c> only when the request id could not be read (parse error, oversized line).
/// </summary>
public sealed class RpcResponse
{
    public long? Id { get; set; }

    public JsonElement? Result { get; set; }

    public RpcError? Error { get; set; }
}

/// <summary>Unsolicited notification from the helper: <c>{"event":"smtc.changed","data":{...}}</c>.</summary>
public sealed class RpcEvent
{
    public string Event { get; set; } = "";

    public JsonElement? Data { get; set; }
}

/// <summary>Structured error with a stable machine-readable <see cref="Code"/> (see <see cref="RpcErrorCodes"/>).</summary>
public sealed class RpcError
{
    public string Code { get; set; } = RpcErrorCodes.InternalError;

    public string Message { get; set; } = "";
}

/// <summary>Stable error codes shared with the TypeScript bridge (<c>win-helper-client.ts</c>).</summary>
public static class RpcErrorCodes
{
    public const string ParseError = "parse_error";
    public const string InvalidRequest = "invalid_request";
    public const string RequestTooLarge = "request_too_large";
    public const string MethodNotFound = "method_not_found";
    public const string InvalidParams = "invalid_params";
    public const string NotSupported = "not_supported";
    public const string Forbidden = "forbidden";
    public const string Failed = "failed";
    public const string InternalError = "internal_error";
}

/// <summary>Throw from a handler to return a structured <see cref="RpcError"/> instead of <c>internal_error</c>.</summary>
public sealed class RpcException : Exception
{
    public RpcException(string code, string message)
        : base(message)
    {
        Code = code;
    }

    public string Code { get; }

    public RpcError ToError() => new() { Code = Code, Message = Message };

    public static RpcException NotSupported(string message) => new(RpcErrorCodes.NotSupported, message);

    public static RpcException InvalidParams(string message) => new(RpcErrorCodes.InvalidParams, message);
}
