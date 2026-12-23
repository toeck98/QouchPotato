using System.Text;

namespace Qp.Common.Launch;

/// <summary>
/// Builds a Windows command line whose <c>CommandLineToArgvW</c> parse yields exactly the given argv (same rules
/// as <c>Qp.WinHelper.WindowsCommandLine</c>). Used for <c>CreateProcessW</c>; never a shell string.
/// </summary>
public static class CommandLineBuilder
{
    public static string Build(string executable, IEnumerable<string> args)
    {
        ArgumentNullException.ThrowIfNull(executable);
        ArgumentNullException.ThrowIfNull(args);
        var sb = new StringBuilder();
        sb.Append(Quote(executable));
        foreach (var arg in args)
        {
            sb.Append(' ').Append(Quote(arg));
        }

        return sb.ToString();
    }

    public static string Quote(string arg)
    {
        ArgumentNullException.ThrowIfNull(arg);
        if (arg.Length > 0 && arg.AsSpan().IndexOfAny(" \t\n\v\"") < 0)
        {
            return arg;
        }

        var sb = new StringBuilder(arg.Length + 2);
        sb.Append('"');
        for (var i = 0; i < arg.Length; i++)
        {
            var backslashes = 0;
            while (i < arg.Length && arg[i] == '\\')
            {
                backslashes++;
                i++;
            }

            if (i == arg.Length)
            {
                // Backslashes before the closing quote must be doubled.
                sb.Append('\\', backslashes * 2);
                break;
            }

            if (arg[i] == '"')
            {
                sb.Append('\\', (backslashes * 2) + 1).Append('"');
            }
            else
            {
                sb.Append('\\', backslashes).Append(arg[i]);
            }
        }

        sb.Append('"');
        return sb.ToString();
    }
}
