using System.Text.Json;
using Qp.Broker;
using Qp.Common.Broker;
using Qp.Common.Rpc;

namespace Qp.Native.Tests;

public sealed class BrokerDispatcherTests : IDisposable
{
    private readonly TempDir _staging = new();
    private readonly RecordingHandler _handler = new();
    private readonly BrokerCommandDispatcher _dispatcher;

    public BrokerDispatcherTests()
    {
        _dispatcher = new BrokerCommandDispatcher(_handler, new BrokerValidationOptions { UpdateStagingRoot = _staging.Path });
    }

    public void Dispose() => _staging.Dispose();

    [Theory]
    [InlineData("{\"id\":1,\"command\":\"vpn_status\"}", BrokerCommandKind.VpnStatus)]
    [InlineData("{\"id\":2,\"command\":\"vpn_disconnect\"}", BrokerCommandKind.VpnDisconnect)]
    [InlineData("{\"id\":3,\"command\":\"firewall_status\"}", BrokerCommandKind.FirewallStatus)]
    [InlineData("{\"id\":4,\"command\":\"service_status\"}", BrokerCommandKind.ServiceStatus)]
    [InlineData("{\"id\":5,\"command\":\"vpn_connect\",\"profile\":\"nordlynx-de_123\"}", BrokerCommandKind.VpnConnect)]
    public async Task Accepts_whitelisted_commands(string line, BrokerCommandKind expected)
    {
        var response = await _dispatcher.DispatchLineAsync(line);

        Assert.True(response.Ok, response.Error?.Message);
        var command = Assert.Single(_handler.Commands);
        Assert.Equal(expected, command.Kind);
        Assert.Equal(response.Id, command.Id);
    }

    [Fact]
    public async Task Accepts_update_apply_inside_the_staging_root()
    {
        var package = Path.Combine(_staging.Path, "qouchpotato-v1.0.0.zip");
        var sha = TestSupport.RandomSha256Hex().ToUpperInvariant();
        var line = JsonLine(9, "update_apply", ("packagePath", package), ("sha256", sha));

        var response = await _dispatcher.DispatchLineAsync(line);

        Assert.True(response.Ok, response.Error?.Message);
        var command = Assert.Single(_handler.Commands);
        Assert.Equal(BrokerCommandKind.UpdateApply, command.Kind);
        Assert.Equal(package, command.PackagePath);
        Assert.Equal(sha.ToLowerInvariant(), command.Sha256);
    }

    [Theory]
    [InlineData("{\"id\":1,\"command\":\"run\"}")]
    [InlineData("{\"id\":1,\"command\":\"VPN_STATUS\"}")]
    [InlineData("{\"id\":1,\"command\":\"vpn_status \"}")]
    [InlineData("{\"id\":1,\"command\":\"cmd.exe /c whoami\"}")]
    [InlineData("{\"id\":1,\"command\":\"powershell\"}")]
    [InlineData("{\"id\":1}")]
    [InlineData("{\"id\":1,\"command\":0}")]
    public async Task Rejects_unknown_commands(string line)
    {
        var response = await _dispatcher.DispatchLineAsync(line);

        Assert.False(response.Ok);
        Assert.NotNull(response.Error);
        Assert.Contains(response.Error.Code, new[] { RpcErrorCodes.MethodNotFound, RpcErrorCodes.ParseError });
        Assert.Empty(_handler.Commands);
    }

    [Theory]
    [InlineData("de; calc.exe")]
    [InlineData("de && whoami")]
    [InlineData("de | net user")]
    [InlineData("$(whoami)")]
    [InlineData("`whoami`")]
    [InlineData("de\nwhoami")]
    [InlineData("de\r")]
    [InlineData("de\n")]
    [InlineData("..\\..\\Windows\\System32\\cmd")]
    [InlineData("../../etc/passwd")]
    [InlineData("\"de\"")]
    [InlineData("de>out.txt")]
    [InlineData("%COMSPEC%")]
    [InlineData("-de")]
    [InlineData("")]
    [InlineData("United States")]
    public async Task Rejects_shell_metacharacters_in_vpn_profile(string profile)
    {
        var response = await _dispatcher.DispatchLineAsync(JsonLine(3, "vpn_connect", ("profile", profile)));

        Assert.False(response.Ok);
        Assert.Equal(RpcErrorCodes.InvalidParams, response.Error?.Code);
        Assert.Empty(_handler.Commands);
    }

    [Fact]
    public async Task Rejects_overlong_profile_names()
    {
        Assert.True(BrokerRequestValidator.IsValidProfileName(new string('a', 64)));
        var response = await _dispatcher.DispatchLineAsync(JsonLine(3, "vpn_connect", ("profile", new string('a', 65))));

        Assert.Equal(RpcErrorCodes.InvalidParams, response.Error?.Code);
    }

    [Fact]
    public async Task Rejects_unknown_fields_and_fields_of_other_commands()
    {
        var unknownField = await _dispatcher.DispatchLineAsync("{\"id\":1,\"command\":\"vpn_status\",\"exec\":\"cmd.exe\"}");
        var foreignField = await _dispatcher.DispatchLineAsync("{\"id\":2,\"command\":\"vpn_status\",\"profile\":\"de\"}");

        Assert.Equal(RpcErrorCodes.ParseError, unknownField.Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidParams, foreignField.Error?.Code);
        Assert.Empty(_handler.Commands);
    }

    [Fact]
    public async Task Rejects_invalid_update_paths()
    {
        var sha = TestSupport.RandomSha256Hex();
        var outside = Path.Combine(Path.GetTempPath(), "elsewhere", "pkg.zip");
        var traversal = _staging.Path + Path.DirectorySeparatorChar + ".." + Path.DirectorySeparatorChar + "pkg.zip";
        var notZip = Path.Combine(_staging.Path, "payload.exe");
        string[] invalid =
        [
            outside,
            traversal,
            notZip,
            "relative/pkg.zip",
            @"\\server\share\pkg.zip",
            "//server/share/pkg.zip",
            Path.Combine(_staging.Path, "pkg.zip:evil"),
            Path.Combine(_staging.Path, "pkg\n.zip"),
        ];

        foreach (var path in invalid)
        {
            var response = await _dispatcher.DispatchLineAsync(JsonLine(4, "update_apply", ("packagePath", path), ("sha256", sha)));
            Assert.Equal(RpcErrorCodes.InvalidParams, response.Error?.Code);
        }

        var badSha = await _dispatcher.DispatchLineAsync(
            JsonLine(5, "update_apply", ("packagePath", Path.Combine(_staging.Path, "pkg.zip")), ("sha256", "abc")));
        Assert.Equal(RpcErrorCodes.InvalidParams, badSha.Error?.Code);
        Assert.Empty(_handler.Commands);
    }

    [Fact]
    public async Task Rejects_oversized_payloads_and_invalid_ids()
    {
        var huge = "{\"id\":1,\"command\":\"vpn_status\",\"pad\":\"" + new string('x', BrokerRequestValidator.MaxRequestBytes) + "\"}";

        Assert.Equal(RpcErrorCodes.RequestTooLarge, (await _dispatcher.DispatchLineAsync(huge)).Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidRequest, (await _dispatcher.DispatchLineAsync("{\"command\":\"vpn_status\"}")).Error?.Code);
        Assert.Equal(RpcErrorCodes.InvalidRequest, (await _dispatcher.DispatchLineAsync("{\"id\":-1,\"command\":\"vpn_status\"}")).Error?.Code);
        Assert.Equal(RpcErrorCodes.ParseError, (await _dispatcher.DispatchLineAsync("not json")).Error?.Code);
        Assert.Empty(_handler.Commands);
    }

    [Fact]
    public async Task Default_handler_reports_status_and_refuses_unimplemented_privileged_commands()
    {
        var dispatcher = new BrokerCommandDispatcher(
            new DefaultBrokerCommandHandler("test"),
            new BrokerValidationOptions { UpdateStagingRoot = _staging.Path });

        var status = await dispatcher.DispatchLineAsync("{\"id\":1,\"command\":\"service_status\"}");
        var vpn = await dispatcher.DispatchLineAsync("{\"id\":2,\"command\":\"vpn_connect\",\"profile\":\"de\"}");

        Assert.True(status.Ok);
        Assert.Equal(BrokerServer.ServiceName, status.Result!.Value.GetProperty("service").GetString());
        Assert.Equal("test", status.Result!.Value.GetProperty("mode").GetString());
        Assert.False(vpn.Ok);
        Assert.Equal(RpcErrorCodes.NotSupported, vpn.Error?.Code);
    }

    [Fact]
    public async Task Server_handles_a_connection_over_in_memory_streams()
    {
        var server = new BrokerServer(new NoTransport(), _dispatcher);
        var input = TestSupport.Utf8Stream(
            "{\"id\":1,\"command\":\"vpn_status\"}\n" +
            "{\"id\":2,\"command\":\"format_c\"}\n" +
            new string('x', BrokerRequestValidator.MaxRequestBytes + 10) + "\n" +
            "{\"id\":3,\"command\":\"service_status\"}\n");
        using var output = new MemoryStream();

        await server.HandleConnectionAsync(input, output, CancellationToken.None);

        var lines = TestSupport.ReadLines(output);
        Assert.Equal(4, lines.Count);
        Assert.True(Parse(lines[0]).GetProperty("ok").GetBoolean());
        Assert.Equal(RpcErrorCodes.MethodNotFound, Parse(lines[1]).GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(RpcErrorCodes.RequestTooLarge, Parse(lines[2]).GetProperty("error").GetProperty("code").GetString());
        Assert.Equal(3, Parse(lines[3]).GetProperty("id").GetInt64());
        Assert.Equal(2, _handler.Commands.Count);
    }

    [Fact]
    public void Broker_protocol_has_no_free_form_command_fields()
    {
        var properties = typeof(BrokerRequest).GetProperties().Select(p => p.Name).Order(StringComparer.Ordinal).ToArray();

        Assert.Equal(new[] { "Command", "Id", "PackagePath", "Profile", "Sha256" }, properties);
        Assert.Equal(6, BrokerCommands.All.Count);
        Assert.Equal(6, Enum.GetValues<BrokerCommandKind>().Length);
    }

    private static JsonElement Parse(string line)
    {
        using var doc = JsonDocument.Parse(line);
        return doc.RootElement.Clone();
    }

    private static string JsonLine(long id, string command, params (string Key, string Value)[] fields)
    {
        using var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("id", id);
            writer.WriteString("command", command);
            foreach (var (key, value) in fields)
            {
                writer.WriteString(key, value);
            }

            writer.WriteEndObject();
        }

        return System.Text.Encoding.UTF8.GetString(buffer.ToArray());
    }

    private sealed class RecordingHandler : IBrokerCommandHandler
    {
        public List<ValidatedBrokerCommand> Commands { get; } = [];

        public Task<JsonElement> HandleAsync(ValidatedBrokerCommand command, CancellationToken cancellationToken)
        {
            Commands.Add(command);
            using var doc = JsonDocument.Parse("{\"handled\":true}");
            return Task.FromResult(doc.RootElement.Clone());
        }
    }

    private sealed class NoTransport : IBrokerTransport
    {
        public Task<IBrokerConnection> AcceptAsync(CancellationToken cancellationToken) =>
            Task.FromException<IBrokerConnection>(new OperationCanceledException(cancellationToken));

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }
}
