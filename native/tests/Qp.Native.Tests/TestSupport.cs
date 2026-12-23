using System.Security.Cryptography;
using System.Text;

namespace Qp.Native.Tests;

internal static class TestSupport
{
    /// <summary>The <c>native/</c> directory (contains <c>QouchPotato.Native.sln</c>).</summary>
    public static string NativeRoot { get; } = FindNativeRoot();

    public static MemoryStream Utf8Stream(string text) => new(Encoding.UTF8.GetBytes(text));

    public static List<string> ReadLines(MemoryStream output) =>
        Encoding.UTF8.GetString(output.ToArray())
            .Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .ToList();

    /// <summary>A random 64-hex digest built at runtime (no literal digests in the repo).</summary>
    public static string RandomSha256Hex() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    public static string Sha256Hex(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    private static string FindNativeRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "QouchPotato.Native.sln")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate native/QouchPotato.Native.sln from the test output directory.");
    }
}

/// <summary>Self-deleting temporary directory.</summary>
internal sealed class TempDir : IDisposable
{
    public TempDir()
    {
        Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "qp-native-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path);
    }

    public string Path { get; }

    public string Combine(params string[] parts) => System.IO.Path.Combine(new[] { Path }.Concat(parts).ToArray());

    public void Dispose()
    {
        try
        {
            Directory.Delete(Path, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
