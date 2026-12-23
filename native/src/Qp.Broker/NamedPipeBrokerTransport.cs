using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Qp.Broker;

/// <summary>
/// <c>\\.\pipe\QouchPotato.Broker</c> with an explicit, protected DACL:
/// <list type="bullet">
/// <item><c>LocalSystem</c> and <c>BUILTIN\Administrators</c>: full control (service host / installer)</item>
/// <item>the client SID (the appliance user running the daemon; default: the current user when run as a
/// console, <c>INTERACTIVE</c> when run as a service): read/write only – notably <b>not</b>
/// <c>CreateNewInstance</c>, so a client can never squat or impersonate the server end</item>
/// <item><c>NT AUTHORITY\NETWORK</c>: explicitly denied (no remote clients)</item>
/// </list>
/// The first instance is created with <c>FirstPipeInstance</c> so a pre-existing (squatted) pipe name makes the
/// broker fail instead of silently sharing it.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class NamedPipeBrokerTransport : IBrokerTransport
{
    private const int MaxInstances = 4;
    private readonly PipeSecurity _security;
    private bool _first = true;

    public NamedPipeBrokerTransport(SecurityIdentifier clientSid)
    {
        ArgumentNullException.ThrowIfNull(clientSid);
        _security = CreateSecurity(clientSid);
    }

    /// <summary>Client SID for console mode: the user running the broker.</summary>
    public static SecurityIdentifier CurrentUserSid()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User ?? throw new InvalidOperationException("Cannot determine the current user SID.");
    }

    public static SecurityIdentifier InteractiveSid() => new(WellKnownSidType.InteractiveSid, null);

    public async Task<IBrokerConnection> AcceptAsync(CancellationToken cancellationToken)
    {
        var options = PipeOptions.Asynchronous | PipeOptions.WriteThrough;
        if (_first)
        {
            options |= PipeOptions.FirstPipeInstance;
            _first = false;
        }

        var pipe = NamedPipeServerStreamAcl.Create(
            BrokerServer.PipeName,
            PipeDirection.InOut,
            MaxInstances,
            PipeTransmissionMode.Byte,
            options,
            inBufferSize: 0,
            outBufferSize: 0,
            _security);
        try
        {
            await pipe.WaitForConnectionAsync(cancellationToken).ConfigureAwait(false);
            return new PipeConnection(pipe);
        }
        catch
        {
            await pipe.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    public ValueTask DisposeAsync() => ValueTask.CompletedTask;

    private static PipeSecurity CreateSecurity(SecurityIdentifier clientSid)
    {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(clientSid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Deny));
        return security;
    }

    private sealed class PipeConnection(NamedPipeServerStream pipe) : IBrokerConnection
    {
        public Stream Input => pipe;

        public Stream Output => pipe;

        public async ValueTask DisposeAsync()
        {
            try
            {
                if (pipe.IsConnected)
                {
                    pipe.Disconnect();
                }
            }
            catch (IOException)
            {
                // Client already gone.
            }

            await pipe.DisposeAsync().ConfigureAwait(false);
        }
    }
}
