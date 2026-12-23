using System.Text.RegularExpressions;

namespace Qp.Native.Tests;

/// <summary>
/// Repository guard: the native helpers must never force-kill a process tree with the Windows task-kill tool and
/// its tree switch. The tool name is assembled at runtime so this file never contains the forbidden literal
/// (the CI guard step in <c>.github/workflows/ci.yml</c> enforces the same rule for native/, packages/, deploy/ and
/// scripts/).
/// </summary>
public sealed class ProcessTreeKillGuardTests
{
    private static readonly string Tool = string.Concat("task", "kill");

    private static readonly Regex TreeSwitch = new(@"(^|[\s""'`(,])[/-]t\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly string[] ScannedExtensions =
        [".cs", ".csproj", ".props", ".targets", ".json", ".md", ".ps1", ".psm1", ".cmd", ".bat", ".yml", ".yaml", ".sln"];

    private static readonly string[] SkippedDirectories = ["bin", "obj", "out", "TestResults"];

    [Fact]
    public void Native_sources_never_reference_the_task_kill_tool()
    {
        var offenders = Scan(Path.Combine(TestSupport.NativeRoot, "src"))
            .Where(hit => hit.Line.Contains(Tool, StringComparison.OrdinalIgnoreCase))
            .Select(hit => $"{hit.File}:{hit.LineNumber}")
            .ToList();

        Assert.Empty(offenders);
    }

    [Fact]
    public void Native_tree_has_no_task_kill_with_tree_switch()
    {
        var offenders = Scan(TestSupport.NativeRoot)
            .Where(hit => IsForbidden(hit.Line))
            .Select(hit => $"{hit.File}:{hit.LineNumber}")
            .ToList();

        Assert.Empty(offenders);
    }

    [Theory]
    [InlineData("{0} /F /T /PID 42", true)]
    [InlineData("{0}.exe /t /im node.exe", true)]
    [InlineData("Start-Process {0} -ArgumentList '/T','/PID',$pid", true)]
    [InlineData("\"{0}\", \"/PID\", pid, \"/T\"", true)]
    [InlineData("{0} /PID 42", false)]
    [InlineData("copy /T file", false)]
    [InlineData("{0} /PID 42 /TIMEOUT", false)]
    public void Detector_recognises_the_forbidden_pattern(string template, bool expected)
    {
        var line = string.Format(System.Globalization.CultureInfo.InvariantCulture, template, Tool.ToUpperInvariant());

        Assert.Equal(expected, IsForbidden(line));
    }

    private static bool IsForbidden(string line) =>
        line.Contains(Tool, StringComparison.OrdinalIgnoreCase) && TreeSwitch.IsMatch(line);

    private static IEnumerable<(string File, int LineNumber, string Line)> Scan(string root)
    {
        var options = new EnumerationOptions { RecurseSubdirectories = false, AttributesToSkip = FileAttributes.ReparsePoint };
        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.Count > 0)
        {
            var dir = pending.Pop();
            foreach (var sub in Directory.EnumerateDirectories(dir, "*", options))
            {
                if (!SkippedDirectories.Contains(Path.GetFileName(sub), StringComparer.OrdinalIgnoreCase))
                {
                    pending.Push(sub);
                }
            }

            foreach (var file in Directory.EnumerateFiles(dir, "*", options))
            {
                if (!ScannedExtensions.Contains(Path.GetExtension(file), StringComparer.OrdinalIgnoreCase))
                {
                    continue;
                }

                var lineNumber = 0;
                foreach (var line in File.ReadLines(file))
                {
                    lineNumber++;
                    yield return (Path.GetRelativePath(TestSupport.NativeRoot, file), lineNumber, line);
                }
            }
        }
    }
}
