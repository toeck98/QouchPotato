using Qp.WinHelper.Providers;

namespace Qp.WinHelper;

/// <summary>
/// Entry point of <c>qp-winhelper</c>. Usage:
/// <code>
/// qp-winhelper              NDJSON-RPC on stdin/stdout (spawned by the daemon)
/// qp-winhelper --fallback   same, but with the cross-platform fallback providers (diagnostics)
/// qp-winhelper --version    print the version and exit
/// qp-winhelper --run-job …  run one tool in a job object, see <see cref="JobRunner"/>
/// </code>
/// </summary>
public static class HelperProgram
{
    public static async Task<int> RunAsync(string[] args)
    {
        ArgumentNullException.ThrowIfNull(args);
        if (args.Length > 0 && args[0] == JobRunner.Switch)
        {
            return JobRunner.Run(args.AsSpan(1));
        }

        var fallback = false;
        foreach (var arg in args)
        {
            switch (arg)
            {
                case "--version":
                    Console.Out.WriteLine(HelperRpcServer.Version);
                    return 0;
                case "--fallback":
                    fallback = true;
                    break;
                default:
                    Console.Error.WriteLine($"[qp-winhelper] unknown argument: {arg}");
                    return 2;
            }
        }

        // Grab the raw stdout stream for the protocol, then point Console.Out at stderr so a stray
        // Console.WriteLine anywhere can never corrupt the NDJSON stream.
        var stdout = Console.OpenStandardOutput();
        var stdin = Console.OpenStandardInput();
        Console.SetOut(Console.Error);

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        using var providers = fallback
            ? HelperProviders.CreateFallback(OperatingSystem.IsWindows() ? "win32-fallback" : "fallback")
            : HelperProviders.CreateForCurrentPlatform();
        using var server = new HelperRpcServer(providers, stdin, stdout, Console.Error);
        try
        {
            return await server.RunAsync(cts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            await Console.Error.WriteLineAsync($"[qp-winhelper] fatal: {ex}").ConfigureAwait(false);
            return 1;
        }
    }
}
