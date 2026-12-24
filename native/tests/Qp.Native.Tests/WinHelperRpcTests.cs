using System.Text.Json;
using Qp.Common.Helper;
using Qp.Common.Rpc;
using Qp.WinHelper;
using Qp.WinHelper.Providers;

namespace Qp.Native.Tests;

public sealed class WinHelperRpcTests
{
    [Fact]
    public async Task Ping_capabilities_and_errors_over_the_ndjson_loop()
    {
        var input = TestSupport.Utf8Stream(
            "{\"id\":1,\"method\":\"helper.ping\"}\n" +
            "{\"id\":2,\"method\":\"helper.capabilities\"}\n" +
            "{\"id\":3,\"method\":\"does.not.exist\"}\n" +
            "this is not json\n" +
            "{\"id\":4,\"method\":\"idle.get\"}\n");
        using var output = new MemoryStream();
        using var log = new StringWriter();
        using var providers = HelperProviders.CreateFallback("test");
        using var server = new HelperRpcServer(providers, input, output, log);

        var exitCode = await server.RunAsync();

        Assert.Equal(0, exitCode);
        var lines = TestSupport.ReadLines(output);
        Assert.Equal(5, lines.Count);

        var ping = Parse(lines[0]);
        Assert.Equal(1, ping.GetProperty("id").GetInt64());
        Assert.True(ping.GetProperty("result").GetProperty("pong").GetBoolean());
        Assert.Equal("test", ping.GetProperty("result").GetProperty("platform").GetString());
        Assert.Equal(Environment.ProcessId, ping.GetProperty("result").GetProperty("pid").GetInt32());

        var caps = Parse(lines[1]).GetProperty("result");
        Assert.False(caps.GetProperty("idle").GetBoolean());
        Assert.False(caps.GetProperty("jobObjects").GetBoolean());
        Assert.Contains(caps.GetProperty("methods").EnumerateArray(), m => m.GetString() == HelperMethods.SpawnInJob);

        Assert.Equal(RpcErrorCodes.MethodNotFound, ErrorCode(lines[2]));
        Assert.Equal(RpcErrorCodes.ParseError, ErrorCode(lines[3]));
        Assert.False(Parse(lines[4]).GetProperty("result").GetProperty("supported").GetBoolean());

        // Diagnostics went to the log writer (stderr), never into the protocol stream.
        Assert.Contains("stdin closed", log.ToString(), StringComparison.Ordinal);
        Assert.All(lines, l => Assert.StartsWith("{", l, StringComparison.Ordinal));
    }

    [Fact]
    public async Task Oversized_request_line_gets_request_too_large_and_loop_continues()
    {
        var input = TestSupport.Utf8Stream(new string('x', 4096) + "\n{\"id\":2,\"method\":\"helper.ping\"}\n");
        using var output = new MemoryStream();
        using var providers = HelperProviders.CreateFallback("test");
        using var server = new HelperRpcServer(providers, input, output, TextWriter.Null, maxLineBytes: 1024);

        await server.RunAsync();

        var lines = TestSupport.ReadLines(output);
        Assert.Equal(2, lines.Count);
        Assert.Equal(RpcErrorCodes.RequestTooLarge, ErrorCode(lines[0]));
        Assert.Equal(2, Parse(lines[1]).GetProperty("id").GetInt64());
    }

    [Theory]
    [InlineData(HelperMethods.GetIdle)]
    [InlineData(HelperMethods.GetAudioEndpoints)]
    [InlineData(HelperMethods.GetSmtcState)]
    [InlineData(HelperMethods.GetSteamRunningAppId)]
    [InlineData(HelperMethods.GetDisplayTopology)]
    public async Task Fallback_queries_report_supported_false(string method)
    {
        using var providers = HelperProviders.CreateFallback("test");
        using var server = new HelperRpcServer(providers, Stream.Null, Stream.Null, TextWriter.Null);

        var response = await server.HandleLineAsync($"{{\"id\":7,\"method\":\"{method}\"}}");

        Assert.Null(response.Error);
        Assert.False(response.Result!.Value.GetProperty("supported").GetBoolean());
        Assert.False(string.IsNullOrEmpty(response.Result!.Value.GetProperty("reason").GetString()));
    }

    [Fact]
    public async Task Fallback_actions_return_structured_not_supported()
    {
        using var dir = new TempDir();
        var exe = dir.Combine("game.exe");
        await File.WriteAllTextAsync(exe, "MZ");
        using var providers = HelperProviders.CreateFallback("test");
        using var server = new HelperRpcServer(providers, Stream.Null, Stream.Null, TextWriter.Null);
        var exeJson = "\"" + JsonEncodedText.Encode(exe) + "\"";

        var keepAwake = await server.HandleLineAsync("{\"id\":1,\"method\":\"power.setExecutionState\",\"params\":{\"keepAwake\":true}}");
        var spawn = await server.HandleLineAsync($"{{\"id\":2,\"method\":\"process.spawnInJob\",\"params\":{{\"executable\":{exeJson},\"args\":[\"--fullscreen\"]}}}}");
        var breakaway = await server.HandleLineAsync($"{{\"id\":3,\"method\":\"process.launchBreakaway\",\"params\":{{\"executable\":{exeJson}}}}}");

        Assert.Equal(RpcErrorCodes.NotSupported, keepAwake.Error?.Code);
        Assert.Equal(RpcErrorCodes.NotSupported, spawn.Error?.Code);
        Assert.Equal(RpcErrorCodes.NotSupported, breakaway.Error?.Code);
        Assert.Equal((long?)2, spawn.Id);
    }

    [Fact]
    public async Task Invalid_params_are_reported_before_platform_checks()
    {
        using var providers = HelperProviders.CreateFallback("test");
        using var server = new HelperRpcServer(providers, Stream.Null, Stream.Null, TextWriter.Null);

        var missing = await server.HandleLineAsync("{\"id\":1,\"method\":\"process.spawnInJob\"}");
        var wrongType = await server.HandleLineAsync("{\"id\":2,\"method\":\"process.spawnInJob\",\"params\":{\"executable\":42}}");
        var noEndpoint = await server.HandleLineAsync("{\"id\":4,\"method\":\"audio.selectEndpoint\",\"params\":{\"id\":\"\"}}");
        var tooLoud = await server.HandleLineAsync("{\"id\":5,\"method\":\"audio.selectEndpoint\",\"params\":{\"id\":\"x\",\"volume\":1.5}}");
        var noState = await server.HandleLineAsync("{\"id\":3,\"method\":\"power.setExecutionState\"}");

        Assert.Equal(RpcErrorCodes.InvalidParams, missing.Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidParams, wrongType.Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidParams, noState.Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidParams, noEndpoint.Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidParams, tooLoud.Error?.Code);
    }

    [Fact]
    public async Task Unhandled_provider_exceptions_become_internal_error()
    {
        var fallback = HelperProviders.CreateFallback("test");
        using var providers = new HelperProviders
        {
            Platform = "test",
            Idle = new ThrowingIdleProvider(),
            ExecutionState = fallback.ExecutionState,
            Audio = fallback.Audio,
            Smtc = fallback.Smtc,
            Steam = fallback.Steam,
            Display = fallback.Display,
            Processes = fallback.Processes,
            Shutdown = fallback.Shutdown,
        };
        using var log = new StringWriter();
        using var server = new HelperRpcServer(providers, Stream.Null, Stream.Null, log);

        var response = await server.HandleLineAsync("{\"id\":11,\"method\":\"idle.get\"}");

        Assert.Equal((long?)11, response.Id);
        Assert.Equal(RpcErrorCodes.InternalError, response.Error?.Code);
        Assert.Contains("boom", response.Error?.Message, StringComparison.Ordinal);
        Assert.Contains("boom", log.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Current_platform_providers_match_the_os()
    {
        using var providers = HelperProviders.CreateForCurrentPlatform();

        if (OperatingSystem.IsWindows())
        {
            Assert.Equal("win32", providers.Platform);
            Assert.True(providers.Idle.IsSupported);
            Assert.True(providers.Processes.IsSupported);
        }
        else
        {
            Assert.False(providers.Idle.IsSupported);
            Assert.False(providers.Processes.IsSupported);
            Assert.False(providers.Idle.GetIdle().Supported);
        }
    }

    /// <summary>Reads only: a test must not change the sound of the computer it runs on.</summary>
    [Fact]
    public void Audio_endpoints_are_read_from_windows()
    {
        using var providers = HelperProviders.CreateForCurrentPlatform();
        var result = providers.Audio.GetEndpoints();

        Assert.Equal(OperatingSystem.IsWindows(), result.Supported);
        if (OperatingSystem.IsWindows())
        {
            Assert.Equal("coreaudio", result.Source);
            Assert.All(result.Endpoints, e => Assert.False(string.IsNullOrEmpty(e.Id)));
            Assert.True(result.Endpoints.Count(e => e.IsDefault == true) <= 1);
            var unknown = Assert.Throws<RpcException>(() => providers.Audio.Select(new AudioSelectRequest { Id = "none" }));
            Assert.NotEqual(RpcErrorCodes.InternalError, unknown.Code);
        }
    }

    [Fact]
    public void Launch_validator_accepts_existing_absolute_exe_and_builds_safe_command_line()
    {
        using var dir = new TempDir();
        var exe = dir.Combine("My Game.exe");
        File.WriteAllText(exe, "MZ");

        var launch = ProcessLaunchValidator.Validate(new SpawnRequest
        {
            Executable = exe,
            Args = ["-windowed", "a b", "say \"hi\"", "C:\\path with space\\", ""],
            Cwd = dir.Path,
        });

        Assert.Equal(Path.GetFullPath(exe), launch.Executable);
        Assert.Equal(
            $"\"{exe}\" -windowed \"a b\" \"say \\\"hi\\\"\" \"C:\\path with space\\\\\" \"\"",
            launch.CommandLine);
        Assert.Equal(Path.GetFullPath(dir.Path), launch.WorkingDirectory);
    }

    [Fact]
    public void Launch_validator_rejects_shells_scripts_relative_and_missing_paths()
    {
        using var dir = new TempDir();
        foreach (var name in new[] { "cmd.exe", "PowerShell.exe", "pwsh.exe", "wscript.exe" })
        {
            File.WriteAllText(dir.Combine(name), "MZ");
            var ex = Assert.Throws<RpcException>(() => ProcessLaunchValidator.Validate(new SpawnRequest { Executable = dir.Combine(name) }));
            Assert.Equal(RpcErrorCodes.Forbidden, ex.Code);
        }

        File.WriteAllText(dir.Combine("run.bat"), "@echo off");
        string?[] invalid =
        [
            null,
            "",
            "game.exe",
            "..\\game.exe",
            dir.Combine("run.bat"),
            dir.Combine("missing.exe"),
            dir.Combine("bad\"name.exe"),
            @"\\server\share\game.exe",
        ];
        foreach (var path in invalid)
        {
            var ex = Assert.Throws<RpcException>(() => ProcessLaunchValidator.Validate(new SpawnRequest { Executable = path }));
            Assert.Equal(RpcErrorCodes.InvalidParams, ex.Code);
        }

        File.WriteAllText(dir.Combine("ok.exe"), "MZ");
        var nulArg = Assert.Throws<RpcException>(() =>
            ProcessLaunchValidator.Validate(new SpawnRequest { Executable = dir.Combine("ok.exe"), Args = ["a\0b"] }));
        Assert.Equal(RpcErrorCodes.InvalidParams, nulArg.Code);
        var badCwd = Assert.Throws<RpcException>(() =>
            ProcessLaunchValidator.Validate(new SpawnRequest { Executable = dir.Combine("ok.exe"), Cwd = "relative" }));
        Assert.Equal(RpcErrorCodes.InvalidParams, badCwd.Code);
    }

    [Theory]
    [InlineData("simple", "simple")]
    [InlineData("", "\"\"")]
    [InlineData("two words", "\"two words\"")]
    [InlineData("quote\"inside", "\"quote\\\"inside\"")]
    [InlineData("trailing\\", "trailing\\")]
    [InlineData("trailing space\\", "\"trailing space\\\\\"")]
    [InlineData("back\\\\\"slash", "\"back\\\\\\\\\\\"slash\"")]
    [InlineData("a&b|c>d", "a&b|c>d")]
    public void Command_line_quoting_follows_CommandLineToArgvW_rules(string arg, string expected)
    {
        Assert.Equal(expected, WindowsCommandLine.Quote(arg));
    }

    private static JsonElement Parse(string line)
    {
        using var doc = JsonDocument.Parse(line);
        return doc.RootElement.Clone();
    }

    private static string? ErrorCode(string line) => Parse(line).GetProperty("error").GetProperty("code").GetString();

    private sealed class ThrowingIdleProvider : IIdleProvider
    {
        public bool IsSupported => true;

        public IdleInfo GetIdle() => throw new InvalidOperationException("boom");
    }
}
