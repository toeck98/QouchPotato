using System.Globalization;

namespace Qp.Splash;

/// <summary>The update screen (<c>--update</c>): no child process, only the window following two status files.</summary>
/// <param name="StatusFile"><c>&lt;dataDir&gt;\updates\status.json</c> of <c>qp-updater</c>.</param>
/// <param name="HandoverDir">Shared with the daemon: <c>screen.json</c> and <c>ready</c>.</param>
/// <param name="TargetVersion">Status records of another version are from an earlier run.</param>
public sealed record UpdateScreenArgs(string StatusFile, string HandoverDir, string TargetVersion);

/// <summary>
/// <c>qp-splash [--daemon] [--timeout &lt;seconds&gt;] [--app-dir &lt;dir&gt;] [-- &lt;daemon arguments&gt;]</c><br/>
/// <c>qp-splash --update --status-file &lt;file&gt; --handover &lt;dir&gt; --target &lt;version&gt; [--timeout &lt;seconds&gt;]</c>
/// </summary>
/// <param name="Daemon">
/// Run the daemon itself (scheduled task) and stay as its parent; without it, run <c>open</c> (shortcut).
/// </param>
/// <param name="Timeout">
/// The launch screen never stays longer than this, whatever happens. The update screen closes after this long
/// without any progress.
/// </param>
/// <param name="AppDir">Directory with <c>node.exe</c> and <c>packages\daemon</c>.</param>
/// <param name="DaemonArgs">Passed on to the daemon CLI.</param>
/// <param name="Update">Set for the update screen.</param>
public sealed record SplashOptions(
    bool Daemon, TimeSpan Timeout, string AppDir, IReadOnlyList<string> DaemonArgs, UpdateScreenArgs? Update = null)
{
    /// <summary>A cold Windows start (virus scanner, Edge for the first time) takes a while.</summary>
    public const int DefaultTimeoutSeconds = 45;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultUpdateTimeoutSeconds = 180;
    public const int MaxUpdateTimeoutSeconds = 600;

    /// <summary>The app directory of an installed <c>&lt;app&gt;\bin\qp-splash.exe</c>.</summary>
    public static string AppDirOf(string exeDirectory) =>
        Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(exeDirectory)) ?? exeDirectory;

    /// <summary><c>null</c> for arguments that are not understood.</summary>
    public static SplashOptions? Parse(IReadOnlyList<string> args, string defaultAppDir)
    {
        var daemon = false;
        var update = false;
        int? seconds = null;
        var appDir = defaultAppDir;
        string? statusFile = null;
        string? handover = null;
        string? target = null;
        var rest = new List<string>();

        for (var i = 0; i < args.Count; i++)
        {
            var value = i + 1 < args.Count && args[i + 1].Length > 0 ? args[i + 1] : null;
            switch (args[i])
            {
                case "--daemon":
                    daemon = true;
                    break;
                case "--update":
                    update = true;
                    break;
                case "--timeout" when int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var number)
                    && number >= 1:
                    seconds = number;
                    i++;
                    break;
                case "--app-dir" when value is not null:
                    appDir = value;
                    i++;
                    break;
                case "--status-file" when value is not null:
                    statusFile = value;
                    i++;
                    break;
                case "--handover" when value is not null:
                    handover = value;
                    i++;
                    break;
                case "--target" when value is not null:
                    target = value;
                    i++;
                    break;
                case "--":
                    rest.AddRange(args.Skip(i + 1));
                    i = args.Count;
                    break;
                default:
                    return null;
            }
        }

        var max = update ? MaxUpdateTimeoutSeconds : MaxTimeoutSeconds;
        var timeout = seconds ?? (update ? DefaultUpdateTimeoutSeconds : DefaultTimeoutSeconds);
        if (timeout > max)
        {
            return null;
        }

        UpdateScreenArgs? screen = null;
        if (update)
        {
            if (daemon || rest.Count > 0 || statusFile is null || handover is null || target is null)
            {
                return null;
            }

            screen = new UpdateScreenArgs(statusFile, handover, target);
        }
        else if (statusFile is not null || handover is not null || target is not null)
        {
            return null;
        }

        return new SplashOptions(daemon, TimeSpan.FromSeconds(timeout), appDir, rest, screen);
    }
}
