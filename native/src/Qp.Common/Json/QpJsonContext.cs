using System.Text.Json.Serialization;
using Qp.Common.Broker;
using Qp.Common.Helper;
using Qp.Common.Rpc;
using Qp.Common.Updater;

namespace Qp.Common.Json;

/// <summary>
/// Source-generated serializer metadata for every DTO exchanged by the helper, broker and updater. All
/// (de)serialisation goes through this context – there is no reflection-based JSON anywhere (NativeAOT/trim safe).
/// Wire format: camelCase, <c>null</c> members omitted, strict (case-sensitive) property names and numbers.
/// </summary>
[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
// RPC envelope
[JsonSerializable(typeof(RpcRequest))]
[JsonSerializable(typeof(RpcResponse))]
[JsonSerializable(typeof(RpcEvent))]
[JsonSerializable(typeof(RpcError))]
// Helper
[JsonSerializable(typeof(PingResult))]
[JsonSerializable(typeof(HelperCapabilities))]
[JsonSerializable(typeof(IdleInfo))]
[JsonSerializable(typeof(ExecutionStateRequest))]
[JsonSerializable(typeof(ExecutionStateResult))]
[JsonSerializable(typeof(AudioEndpointsResult))]
[JsonSerializable(typeof(AudioSelectRequest))]
[JsonSerializable(typeof(AudioSelectResult))]
[JsonSerializable(typeof(SmtcSnapshot))]
[JsonSerializable(typeof(SteamState))]
[JsonSerializable(typeof(DisplayTopology))]
[JsonSerializable(typeof(SpawnRequest))]
[JsonSerializable(typeof(SpawnResult))]
[JsonSerializable(typeof(ShutdownRequestedEvent))]
// Broker
[JsonSerializable(typeof(BrokerRequest))]
[JsonSerializable(typeof(BrokerResponse))]
[JsonSerializable(typeof(BrokerServiceStatus))]
[JsonSerializable(typeof(BrokerUpdateApplyResult))]
[JsonSerializable(typeof(BrokerVpnStatus))]
[JsonSerializable(typeof(BrokerFirewallStatus))]
// Updater
[JsonSerializable(typeof(UpdateStatusReport))]
[JsonSerializable(typeof(UpdateStatusFile))]
[JsonSerializable(typeof(UpdateLastResultFile))]
[JsonSerializable(typeof(UpdateBlocklistFile))]
[JsonSerializable(typeof(InstallJsonDocument))]
public partial class QpJsonContext : JsonSerializerContext
{
}
