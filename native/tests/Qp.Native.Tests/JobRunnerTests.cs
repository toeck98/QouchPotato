using System.Diagnostics;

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
        // Two levels: the grandchild has to go as well.
        using var outer = Start(Helper, "--run-job", Path.Combine(System32, "PING.EXE"), "-n", "120", "127.0.0.1");
        Assert.True(await Until(() => Pings().Except(before).Any()), "the tool did not start");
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

    private static int[] Pings() => [.. Process.GetProcessesByName("PING").Select(p => p.Id)];

    private static async Task<bool> Until(Func<bool> condition)
    {
        for (var i = 0; i < 150; i++)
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
