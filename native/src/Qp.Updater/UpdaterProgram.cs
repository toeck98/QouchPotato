using System.Globalization;
using System.Reflection;
using System.Text.Json;
using Qp.Common.Json;
using Qp.Common.Security;
using Qp.Common.Updater;

namespace Qp.Updater;

/// <summary>
/// Entry point of <c>qp-updater</c>. Running it without arguments only prints the usage – it never downloads or
/// changes anything. There is no URL, repository or signature-policy override on the command line.
/// <code>
/// qp-updater --version
/// qp-updater check --current 0.2.4
/// qp-updater apply --current 0.2.4 --install-dir "C:\Program Files\QouchPotato\app" --pid 4242 [--exit-timeout 60]
/// qp-updater install --install-dir "C:\Program Files\QouchPotato" --target 0.3.0 --pid 4242 [--exit-timeout 60]
/// </code>
/// <c>install</c> is started by the broker (system mode) or the Windows helper (user mode) from a private copy in
/// <c>&lt;dataDir&gt;\updates\run\&lt;id&gt;\</c>; the install mode and data directory are read from
/// <c>&lt;install-dir&gt;\install.json</c> only. The result is written to stdout as one JSON object
/// (<c>UpdateStatusReport</c>); logs go to stderr.
/// </summary>
public static class UpdaterProgram
{
    private const string Usage = """
        qp-updater – QouchPotato release updater

          qp-updater --version
          qp-updater check --current <version>
          qp-updater apply --current <version> --install-dir <dir> --pid <daemon-pid> [--exit-timeout <seconds>]
          qp-updater install --install-dir <app-dir> --target <X.Y.Z> --pid <daemon-pid> [--exit-timeout <seconds>]

        Releases are resolved from https://github.com/toeck98/QouchPotato only (fixed, HTTPS, allowlisted hosts),
        and applied only after the daemon exited gracefully. "install" requires a valid ECDSA P-256 signature
        (SHA256SUMS.sig) over SHA256SUMS.txt; "apply" additionally requires Authenticode on the package binaries.
        Do not run "install" by hand from the app directory: QouchPotato starts it from a private copy.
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
        if (args[0] == "install")
        {
            if (parsed.InstallDir is not { } appDir || parsed.Target is not { } target || parsed.Pid is not { } daemonPid
                || parsed.Current is not null)
            {
                await Console.Error.WriteLineAsync(Usage).ConfigureAwait(false);
                return 2;
            }

            var installer = new InstallerUpdatePipeline(
                transport,
                ReleaseSignatureVerifier.Embedded(),
                new PlatformAuthenticodeVerifier(),
                CreateShutdownSignaler(),
                new ProcessExitWaiter(),
                new ProcessInstallerRunner(Console.Error),
                CreateDaemonStarter(),
                log: Console.Error);
            installer.StateChanged += state => Console.Error.WriteLine($"[qp-updater] state: {state}");
            var result = await installer.ApplyAsync(
                    new InstallerUpdateOptions
                    {
                        InstallDirectory = appDir,
                        TargetVersion = target,
                        TargetPid = daemonPid,
                        ExitTimeout = TimeSpan.FromSeconds(parsed.ExitTimeoutSeconds ?? 60),
                    },
                    cts.Token)
                .ConfigureAwait(false);
            Console.Out.WriteLine(JsonSerializer.Serialize(result.ToReport(result.FromVersion), QpJsonContext.Default.UpdateStatusReport));
            return result.Succeeded ? 0 : 1;
        }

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

    private static IDaemonStarter CreateDaemonStarter()
    {
        if (OperatingSystem.IsWindows())
        {
            return new ScheduledTaskDaemonStarter(Console.Error);
        }

        return new NullDaemonStarter();
    }

    private sealed class ParsedOptions
    {
        public string? Current { get; set; }

        public string? InstallDir { get; set; }

        public int? Pid { get; set; }

        public int? ExitTimeoutSeconds { get; set; }

        public string? Target { get; set; }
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
                case "--target" when UpdateVersionFormat.IsValid(value):
                    parsed.Target = value;
                    break;
                case "--pid" when int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var pid) && pid > 0:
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
