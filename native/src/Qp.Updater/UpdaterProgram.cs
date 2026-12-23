using System.Globalization;
using System.Reflection;
using System.Text.Json;
using Qp.Common.Json;
using Qp.Common.Security;

namespace Qp.Updater;

/// <summary>
/// Entry point of <c>qp-updater</c>. Running it without arguments only prints the usage – it never downloads or
/// changes anything. There is no URL, repository or signature-policy override on the command line.
/// <code>
/// qp-updater --version
/// qp-updater check --current 0.2.4
/// qp-updater apply --current 0.2.4 --install-dir "C:\Program Files\QouchPotato\app" --pid 4242 [--exit-timeout 60]
/// </code>
/// The result is written to stdout as one JSON object (<c>UpdateStatusReport</c>); logs go to stderr.
/// </summary>
public static class UpdaterProgram
{
    private const string Usage = """
        qp-updater – QouchPotato release updater

          qp-updater --version
          qp-updater check --current <version>
          qp-updater apply --current <version> --install-dir <dir> --pid <daemon-pid> [--exit-timeout <seconds>]

        Releases are resolved from https://github.com/toeck98/QouchPotato only (fixed, HTTPS, allowlisted hosts),
        verified against SHA256SUMS.txt and Authenticode, and applied only after the daemon exited gracefully.
        """;

    public static string Version { get; } =
        typeof(UpdaterProgram).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion.Split('+')[0]
        ?? "0.0.0";

    public static async Task<int> RunAsync(string[] args)
    {
        ArgumentNullException.ThrowIfNull(args);
        if (args.Length == 0 || args[0] is "--help" or "-h")
        {
            Console.Out.WriteLine(Usage);
            return 0;
        }

        if (args[0] == "--version")
        {
            Console.Out.WriteLine(Version);
            return 0;
        }

        if (!TryParseOptions(args.AsSpan(1), out var parsed, out var error))
        {
            await Console.Error.WriteLineAsync($"[qp-updater] {error}").ConfigureAwait(false);
            return 2;
        }

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        using var transport = new HttpClientUpdateTransport(Version);
        var pipeline = new UpdatePipeline(
            transport,
            new PlatformAuthenticodeVerifier(),
            CreateShutdownSignaler(),
            new ProcessExitWaiter(),
            new DirectorySwapper(),
            new ZipPackageStager(),
            Console.Error);
        pipeline.StateChanged += state => Console.Error.WriteLine($"[qp-updater] state: {state}");

        UpdateOutcome outcome;
        var command = args[0];
        if (command == "check" && parsed.Current is { } checkVersion)
        {
            outcome = await pipeline.CheckAsync(checkVersion, cts.Token).ConfigureAwait(false);
        }
        else if (command == "apply" && parsed.Current is { } current && parsed.InstallDir is { } installDir && parsed.Pid is { } pid)
        {
            outcome = await pipeline.ApplyAsync(
                    new UpdatePipelineOptions
                    {
                        CurrentVersion = current,
                        InstallDirectory = installDir,
                        TargetPid = pid,
                        ExitTimeout = TimeSpan.FromSeconds(parsed.ExitTimeoutSeconds ?? 60),
                    },
                    cts.Token)
                .ConfigureAwait(false);
        }
        else
        {
            await Console.Error.WriteLineAsync(Usage).ConfigureAwait(false);
            return 2;
        }

        Console.Out.WriteLine(JsonSerializer.Serialize(outcome.ToReport(parsed.Current), QpJsonContext.Default.UpdateStatusReport));
        return outcome.Succeeded ? 0 : 1;
    }

    private static IShutdownSignaler CreateShutdownSignaler()
    {
        if (OperatingSystem.IsWindows())
        {
            return new NamedEventShutdownSignaler();
        }

        return new NullShutdownSignaler();
    }

    private sealed class ParsedOptions
    {
        public string? Current { get; set; }

        public string? InstallDir { get; set; }

        public int? Pid { get; set; }

        public int? ExitTimeoutSeconds { get; set; }
    }

    private static bool TryParseOptions(ReadOnlySpan<string> args, out ParsedOptions parsed, out string? error)
    {
        parsed = new ParsedOptions();
        error = null;
        for (var i = 0; i < args.Length; i++)
        {
            var name = args[i];
            if (i + 1 >= args.Length)
            {
                error = $"Missing value for {name}.";
                return false;
            }

            var value = args[++i];
            switch (name)
            {
                case "--current":
                    parsed.Current = value;
                    break;
                case "--install-dir":
                    parsed.InstallDir = value;
                    break;
                case "--pid" when int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var pid):
                    parsed.Pid = pid;
                    break;
                case "--exit-timeout" when int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var seconds)
                    && seconds is > 0 and <= 1800:
                    parsed.ExitTimeoutSeconds = seconds;
                    break;
                default:
                    error = $"Unknown or invalid option {name} {value}.";
                    return false;
            }
        }

        return true;
    }
}
