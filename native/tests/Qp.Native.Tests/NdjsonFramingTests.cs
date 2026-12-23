using System.Text.Json;
using Qp.Common.Helper;
using Qp.Common.Json;
using Qp.Common.Rpc;

namespace Qp.Native.Tests;

public sealed class NdjsonFramingTests
{
    [Fact]
    public async Task Reads_lines_skips_blank_lines_and_tolerates_crlf()
    {
        var reader = new NdjsonReader(TestSupport.Utf8Stream("{\"id\":1}\r\n\n   \n{\"id\":2}\n{\"id\":3}"));

        var first = await reader.ReadAsync();
        var second = await reader.ReadAsync();
        var third = await reader.ReadAsync();
        var end = await reader.ReadAsync();

        Assert.Equal(new NdjsonReadResult(NdjsonReadStatus.Line, "{\"id\":1}"), first);
        Assert.Equal("{\"id\":2}", second.Line);
        Assert.Equal("{\"id\":3}", third.Line);
        Assert.Equal(NdjsonReadStatus.EndOfStream, end.Status);
    }

    [Fact]
    public async Task Oversized_line_is_rejected_and_reader_resynchronises()
    {
        var big = new string('x', 5000);
        var reader = new NdjsonReader(TestSupport.Utf8Stream($"{big}\n{{\"id\":7}}\n"), maxLineBytes: 1024);

        var tooLong = await reader.ReadAsync();
        var next = await reader.ReadAsync();

        Assert.Equal(NdjsonReadStatus.TooLong, tooLong.Status);
        Assert.Null(tooLong.Line);
        Assert.Equal("{\"id\":7}", next.Line);
    }

    [Fact]
    public async Task Line_split_across_reads_is_reassembled()
    {
        var payload = "{\"id\":42,\"method\":\"" + new string('m', 40_000) + "\"}\n";
        var reader = new NdjsonReader(TestSupport.Utf8Stream(payload));

        var result = await reader.ReadAsync();

        Assert.Equal(NdjsonReadStatus.Line, result.Status);
        Assert.Equal(payload.TrimEnd('\n'), result.Line);
    }

    [Fact]
    public void Valid_request_is_parsed()
    {
        var ok = RpcCodec.TryParseRequest("{\"id\":5,\"method\":\"helper.ping\",\"params\":{\"a\":1}}", out var request, out _);

        Assert.True(ok);
        Assert.Equal((long?)5, request.Id);
        Assert.Equal("helper.ping", request.Method);
        Assert.True(request.HasParams);
    }

    [Theory]
    [InlineData("{not json", RpcErrorCodes.ParseError)]
    [InlineData("[1,2,3]", RpcErrorCodes.ParseError)]
    [InlineData("null", RpcErrorCodes.InvalidRequest)]
    [InlineData("{\"method\":\"helper.ping\"}", RpcErrorCodes.InvalidRequest)]
    [InlineData("{\"id\":1}", RpcErrorCodes.InvalidRequest)]
    [InlineData("{\"id\":\"1\",\"method\":\"x\"}", RpcErrorCodes.ParseError)]
    public void Invalid_requests_produce_structured_errors(string line, string expectedCode)
    {
        var ok = RpcCodec.TryParseRequest(line, out _, out var error);

        Assert.False(ok);
        Assert.NotNull(error.Error);
        Assert.Equal(expectedCode, error.Error.Code);
        Assert.Null(error.Result);
    }

    [Fact]
    public async Task Writer_emits_one_compact_line_per_document_and_escapes_newlines()
    {
        using var output = new MemoryStream();
        using var writer = new NdjsonWriter(output);

        await writer.WriteAsync(RpcCodec.Failure(9, RpcErrorCodes.Failed, "line1\nline2"), QpJsonContext.Default.RpcResponse);
        await writer.WriteAsync(
            RpcCodec.Success(10, new PingResult { Version = "1.0.0", Pid = 1, Platform = "test" }, QpJsonContext.Default.PingResult),
            QpJsonContext.Default.RpcResponse);

        var lines = TestSupport.ReadLines(output);
        Assert.Equal(2, lines.Count);
        using var error = JsonDocument.Parse(lines[0]);
        Assert.Equal(9, error.RootElement.GetProperty("id").GetInt64());
        Assert.Equal("failed", error.RootElement.GetProperty("error").GetProperty("code").GetString());
        Assert.Equal("line1\nline2", error.RootElement.GetProperty("error").GetProperty("message").GetString());
        Assert.False(error.RootElement.TryGetProperty("result", out _));

        using var success = JsonDocument.Parse(lines[1]);
        Assert.True(success.RootElement.GetProperty("result").GetProperty("pong").GetBoolean());
    }

    [Fact]
    public async Task Writer_refuses_documents_above_the_line_limit()
    {
        using var output = new MemoryStream();
        using var writer = new NdjsonWriter(output, maxLineBytes: 64);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            writer.WriteAsync(RpcCodec.Failure(1, RpcErrorCodes.Failed, new string('x', 200)), QpJsonContext.Default.RpcResponse));
        Assert.Equal(0, output.Length);
    }
}
