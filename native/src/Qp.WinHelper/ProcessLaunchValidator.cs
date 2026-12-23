using System.Text;
using Qp.Common.Helper;
using Qp.Common.Rpc;

namespace Qp.WinHelper;

/// <summary>A launch request that passed <see cref="ProcessLaunchValidator"/>.</summary>
public sealed record ValidatedLaunch(string Executable, string CommandLine, string? WorkingDirectory);

/// <summary>
/// Validates <see cref="SpawnRequest"/>s before anything is started:
/// <list type="bullet">
/// <item>the executable is an absolute, local path to an existing <c>.exe</c> file</item>
/// <item>shell / script hosts (<c>cmd.exe</c>, <c>powershell.exe</c>, <c>pwsh.exe</c>, <c>wscript.exe</c>, …) are refused</item>
/// <item>arguments are quoted per <c>CommandLineToArgvW</c> rules (<see cref="WindowsCommandLine"/>) – never a shell string</item>
/// </list>
/// </summary>
public static class ProcessLaunchValidator
{
    public const int MaxPathLength = 1024;
    public const int MaxArgs = 256;
    public const int MaxArgLength = 8192;

    /// <summary>CreateProcessW limit for lpCommandLine (including the terminating NUL).</summary>
    public const int MaxCommandLineLength = 32766;

    private static readonly HashSet<string> ForbiddenHosts = new(StringComparer.OrdinalIgnoreCase)
    {
        "cmd.exe",
        "powershell.exe",
        "powershell_ise.exe",
        "pwsh.exe",
        "wscript.exe",
        "cscript.exe",
        "mshta.exe",
        "bash.exe",
        "wsl.exe",
        "conhost.exe",
        "rundll32.exe",
        "regsvr32.exe",
        "msiexec.exe",
        "forfiles.exe",
        "schtasks.exe",
        "sc.exe",
        "reg.exe",
    };

    public static IReadOnlyCollection<string> ForbiddenExecutables => ForbiddenHosts;

    public static ValidatedLaunch Validate(SpawnRequest? request)
    {
        if (request is null)
        {
            throw RpcException.InvalidParams("params with \"executable\" are required.");
        }

        var exe = ValidateExecutable(request.Executable);
        var args = request.Args ?? [];
        if (args.Count > MaxArgs)
        {
            throw RpcException.InvalidParams($"Too many arguments (max {MaxArgs}).");
        }

        foreach (var arg in args)
        {
            if (arg is null || arg.Length > MaxArgLength || arg.Contains('\0', StringComparison.Ordinal))
            {
                throw RpcException.InvalidParams("Arguments must be strings without NUL characters.");
            }
        }

        var commandLine = WindowsCommandLine.Build(exe, args);
        if (commandLine.Length > MaxCommandLineLength)
        {
            throw RpcException.InvalidParams("Command line is too long.");
        }

        string? cwd = null;
        if (request.Cwd is not null)
        {
            if (!IsSafeAbsolutePath(request.Cwd) || !Directory.Exists(request.Cwd))
            {
                throw RpcException.InvalidParams("cwd must be an existing absolute local directory.");
            }

            cwd = Path.GetFullPath(request.Cwd);
        }

        return new ValidatedLaunch(exe, commandLine, cwd);
    }

    private static string ValidateExecutable(string? executable)
    {
        if (string.IsNullOrEmpty(executable) || !IsSafeAbsolutePath(executable))
        {
            throw RpcException.InvalidParams("executable must be an absolute local path.");
        }

        if (!string.Equals(Path.GetExtension(executable), ".exe", StringComparison.OrdinalIgnoreCase))
        {
            throw RpcException.InvalidParams("executable must be an .exe file (scripts and shortcuts are not allowed).");
        }

        if (ForbiddenHosts.Contains(Path.GetFileName(executable)))
        {
            throw new RpcException(RpcErrorCodes.Forbidden, "Shell and script hosts cannot be launched by the helper.");
        }

        var full = Path.GetFullPath(executable);
        if (!File.Exists(full))
        {
            throw RpcException.InvalidParams("executable does not exist.");
        }

        return full;
    }

    private static bool IsSafeAbsolutePath(string path)
    {
        if (path.Length > MaxPathLength || !Path.IsPathFullyQualified(path))
        {
            return false;
        }

        // No UNC/device paths, no quotes/wildcards/redirection characters, no control characters.
        if (path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal))
        {
            return false;
        }

        foreach (var c in path)
        {
            if (char.IsControl(c) || c is '"' or '*' or '?' or '<' or '>' or '|')
            {
                return false;
            }
        }

        return true;
    }
}

/// <summary>Builds a Windows command line whose <c>CommandLineToArgvW</c> parse yields exactly the given argv.</summary>
public static class WindowsCommandLine
{
    public static string Build(string executable, IEnumerable<string> args)
    {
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
