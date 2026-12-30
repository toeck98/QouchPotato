using System.Diagnostics;
using System.Runtime.Versioning;
using Qp.Splash.Win32;

namespace Qp.Splash;

public static class SplashProgram
{
    public static int Run(string[] args)
    {
        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("[qp-splash] only runs on Windows");
            return 1;
        }

        var options = SplashOptions.Parse(args, SplashOptions.AppDirOf(AppContext.BaseDirectory));
        if (options is null)
        {
            return 2;
        }

        try
        {
            var host = new WindowsSplashHost(withStatus: options.Update is not null);
            return options.Update is null
                ? SplashRunner.Run(options, host, TimeProvider.System)
                : UpdateScreenRunner.Run(options, host, TimeProvider.System);
        }
        catch (Exception)
        {
            // There is no console to write to; the exit code is what the Task Scheduler records.
            return 1;
        }
    }
}

[SupportedOSPlatform("windows")]
internal sealed class WindowsSplashHost(bool withStatus) : ISplashHost
{
    private const long MaxTraceBytes = 64 * 1024;

    public void Trace(string message)
    {
        try
        {
            var file = new FileInfo(Path.Combine(Path.GetTempPath(), "qp-splash.log"));
            var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff} [{Environment.ProcessId}] {message}{Environment.NewLine}";
            if (file.Exists && file.Length > MaxTraceBytes)
            {
                File.WriteAllText(file.FullName, line);
            }
            else
            {
                File.AppendAllText(file.FullName, line);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Diagnostics only.
        }
    }

    public IDisposable? TryAcquireScreen()
    {
        // Only the existence of the name matters: a cold start through the shortcut also starts the task.
        var mutex = new Mutex(initiallyOwned: false, @"Local\QouchPotato.Splash", out var created);
        if (created)
        {
            return mutex;
        }

        mutex.Dispose();
        return null;
    }

    public ISplashWindow OpenWindow() => Win32SplashWindow.Open(withStatus);

    public string NewSignalFile() =>
        Path.Combine(Path.GetTempPath(), $"qp-splash-{Guid.NewGuid():N}.ready");

    public IChildProcess Start(ChildCommand command)
    {
        var info = new ProcessStartInfo(command.FileName)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = command.WorkingDirectory,
        };
        foreach (var argument in command.Arguments)
        {
            info.ArgumentList.Add(argument);
        }

        if (command.SignalFile is null)
        {
            info.Environment.Remove(ChildCommand.SignalVariable);
        }
        else
        {
            info.Environment[ChildCommand.SignalVariable] = command.SignalFile;
        }

        var process = Process.Start(info) ?? throw new InvalidOperationException("node.exe did not start");
        if (command.EndWithParent)
        {
            KillOnExitJob.Assign(process.Handle);
        }

        // This process was started by the user's click, so it may pass the right to take the foreground on.
        Native.AllowSetForegroundWindow(Native.AsfwAny);
        return new ChildProcess(process);
    }

    private sealed class ChildProcess(Process process) : IChildProcess
    {
        public bool HasExited => process.HasExited;

        public int ExitCode => process.ExitCode;

        public void WaitForExit() => process.WaitForExit();

        public void Dispose() => process.Dispose();
    }
}
