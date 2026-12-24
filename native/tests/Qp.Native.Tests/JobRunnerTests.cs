using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Qp.Native.Tests;

/// <summary>Real processes and job objects: only meaningful on Windows, where CI runs them.</summary>
public sealed class JobRunnerTests
{
    private static readonly string Helper = Path.Combine(AppContext.BaseDirectory, "qp-winhelper.exe");
    private static readonly string System32 = Environment.GetFolderPath(Environment.SpecialFolder.System);

    [Fact]
    public void Refuses_to_run_without_a_command_or_job_objects()
    {
        Assert.NotEqual(0, Qp.WinHelper.JobRunner.Run([]));
        if (!OperatingSystem.IsWindows())
        {
            Assert.NotEqual(0, Qp.WinHelper.JobRunner.Run(["/bin/true"]));
        }
    }

    [Fact]
    public async Task Passes_on_output_and_exit_code()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        using var ok = Start(Path.Combine(System32, "hostname.exe"));
        var output = await ok.StandardOutput.ReadToEndAsync();
        await ok.WaitForExitAsync();
        Assert.Equal(0, ok.ExitCode);
        Assert.Contains(Environment.MachineName, output, StringComparison.OrdinalIgnoreCase);

        using var failing = Start(Path.Combine(System32, "PING.EXE"), "-n", "1", "host.invalid");
        await failing.WaitForExitAsync();
        Assert.Equal(1, failing.ExitCode);

        using var shell = Start(Path.Combine(System32, "cmd.exe"), "/c", "exit 0");
        await shell.WaitForExitAsync();
        Assert.Equal(125, shell.ExitCode);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Ends_everything_when_it_is_killed_or_the_parent_closes_the_pipe(bool kill)
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        var before = Pings();
        // A real tree: dotnet starts cmd, cmd starts ping. The grandchild has to go as well.
        var project = Path.Combine(Path.GetTempPath(), $"qp-job-{Guid.NewGuid():N}.proj");
        await File.WriteAllTextAsync(
            project,
            """<Project><Target Name="Run"><Exec Command="ping -n 120 127.0.0.1" /></Target></Project>""");
        using var outer = Start(DotnetHost(), "msbuild", project, "-t:Run", "-nodeReuse:false", "-noLogo");
        // Nobody reads the output otherwise, and a full pipe would block the tool.
        var output = outer.StandardOutput.ReadToEndAsync();
        var started = await Until(() => Pings().Except(before).Any());
        File.Delete(project);
        Assert.True(started, $"the tool did not start: {(outer.HasExited ? await output : "still running")}");
        var ping = Pings().Except(before).ToArray();

        if (kill)
        {
            outer.Kill();
        }
        else
        {
            outer.StandardInput.Close();
        }

        Assert.True(await Until(() => !Pings().Intersect(ping).Any()), "the tool survived");
    }

    private static Process Start(string executable, params string[] args)
    {
        var start = new ProcessStartInfo(Helper)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
        };
        start.ArgumentList.Add("--run-job");
        start.ArgumentList.Add(executable);
        foreach (var arg in args)
        {
            start.ArgumentList.Add(arg);
        }

        return Process.Start(start)!;
    }

    /// <summary>The dotnet.exe this test runs on: <c>&lt;root&gt;\shared\Microsoft.NETCore.App\&lt;version&gt;</c>.</summary>
    private static string DotnetHost() =>
        Path.GetFullPath(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "..", "..", "..", "dotnet.exe"));

    private static int[] Pings() => [.. Process.GetProcessesByName("PING").Select(p => p.Id)];

    private static async Task<bool> Until(Func<bool> condition)
    {
        for (var i = 0; i < 600; i++)
        {
            if (condition())
            {
                return true;
            }

            await Task.Delay(100);
        }

        return false;
    }
}
