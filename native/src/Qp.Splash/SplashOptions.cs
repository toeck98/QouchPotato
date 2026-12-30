using System.Globalization;

namespace Qp.Splash;

/// <summary>
/// <c>qp-splash [--daemon] [--timeout &lt;seconds&gt;] [--app-dir &lt;dir&gt;] [-- &lt;daemon arguments&gt;]</c>
/// </summary>
/// <param name="Daemon">
/// Run the daemon itself (scheduled task) and stay as its parent; without it, run <c>open</c> (shortcut).
/// </param>
/// <param name="Timeout">The window never stays longer than this, whatever happens.</param>
/// <param name="AppDir">Directory with <c>node.exe</c> and <c>packages\daemon</c>.</param>
/// <param name="DaemonArgs">Passed on to the daemon CLI.</param>
public sealed record SplashOptions(bool Daemon, TimeSpan Timeout, string AppDir, IReadOnlyList<string> DaemonArgs)
{
    public const int DefaultTimeoutSeconds = 20;
    public const int MaxTimeoutSeconds = 60;

    /// <summary>The app directory of an installed <c>&lt;app&gt;\bin\qp-splash.exe</c>.</summary>
    public static string AppDirOf(string exeDirectory) =>
        Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(exeDirectory)) ?? exeDirectory;

    /// <summary><c>null</c> for arguments that are not understood.</summary>
    public static SplashOptions? Parse(IReadOnlyList<string> args, string defaultAppDir)
    {
        var daemon = false;
        var seconds = DefaultTimeoutSeconds;
        var appDir = defaultAppDir;
        var rest = new List<string>();

        for (var i = 0; i < args.Count; i++)
        {
            switch (args[i])
            {
                case "--daemon":
                    daemon = true;
                    break;
                case "--timeout" when i + 1 < args.Count
                    && int.TryParse(args[i + 1], NumberStyles.None, CultureInfo.InvariantCulture, out var value)
                    && value is >= 1 and <= MaxTimeoutSeconds:
                    seconds = value;
                    i++;
                    break;
                case "--app-dir" when i + 1 < args.Count && args[i + 1].Length > 0:
                    appDir = args[++i];
                    break;
                case "--":
                    rest.AddRange(args.Skip(i + 1));
                    i = args.Count;
                    break;
                default:
                    return null;
            }
        }

        return new SplashOptions(daemon, TimeSpan.FromSeconds(seconds), appDir, rest);
    }
}
