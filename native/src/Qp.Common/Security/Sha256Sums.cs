using System.Security.Cryptography;

namespace Qp.Common.Security;

/// <summary>One line of a <c>sha256sum</c> / <c>SHA256SUMS.txt</c> file.</summary>
public sealed record Sha256SumsEntry(string FileName, string Sha256Hex, bool BinaryMode);

/// <summary>
/// Strict parser for GNU <c>sha256sum</c> output: <c>&lt;64 hex&gt;␠␠&lt;name&gt;</c> (text mode) or
/// <c>&lt;64 hex&gt;␠*&lt;name&gt;</c> (binary mode). Rejects malformed lines, escaped (<c>\</c>-prefixed) lines,
/// duplicate or case-ambiguous file names and anything that is not a plain file name (no directories, no
/// <c>..</c>, no drive letters / alternate data streams, no control characters).
/// </summary>
public static class Sha256SumsParser
{
    /// <summary>Upper bound for a checksum file the updater accepts (64 KiB).</summary>
    public const int MaxContentBytes = 64 * 1024;

    public const int MaxEntries = 1024;

    private const int HexLength = 64;

    public static IReadOnlyList<Sha256SumsEntry> Parse(string content)
    {
        if (!TryParse(content, out var entries, out var error))
        {
            throw new FormatException(error);
        }

        return entries;
    }

    public static bool TryParse(string? content, out IReadOnlyList<Sha256SumsEntry> entries, out string? error)
    {
        entries = [];
        error = null;
        if (content is null)
        {
            error = "Checksum file is empty.";
            return false;
        }

        if (content.Length > MaxContentBytes)
        {
            error = "Checksum file is too large.";
            return false;
        }

        var result = new List<Sha256SumsEntry>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var lineNumber = 0;
        foreach (var rawLine in content.Split('\n'))
        {
            lineNumber++;
            var line = rawLine.EndsWith('\r') ? rawLine[..^1] : rawLine;
            if (line.Length == 0)
            {
                continue;
            }

            if (!TryParseLine(line, out var entry, out var lineError))
            {
                error = $"Line {lineNumber}: {lineError}";
                return false;
            }

            if (!seen.Add(entry.FileName))
            {
                error = $"Line {lineNumber}: duplicate entry for '{entry.FileName}'.";
                return false;
            }

            if (result.Count >= MaxEntries)
            {
                error = "Checksum file has too many entries.";
                return false;
            }

            result.Add(entry);
        }

        if (result.Count == 0)
        {
            error = "Checksum file contains no entries.";
            return false;
        }

        entries = result;
        return true;
    }

    /// <summary>Finds the entry for <paramref name="fileName"/> (exact, ordinal match).</summary>
    public static Sha256SumsEntry? Find(IReadOnlyList<Sha256SumsEntry> entries, string fileName)
    {
        ArgumentNullException.ThrowIfNull(entries);
        foreach (var entry in entries)
        {
            if (string.Equals(entry.FileName, fileName, StringComparison.Ordinal))
            {
                return entry;
            }
        }

        return null;
    }

    private static bool TryParseLine(string line, out Sha256SumsEntry entry, out string? error)
    {
        entry = null!;
        if (line.Length < HexLength + 3)
        {
            error = "line is too short.";
            return false;
        }

        if (!IsHex(line.AsSpan(0, HexLength)))
        {
            error = "expected 64 hexadecimal characters.";
            return false;
        }

        if (line[HexLength] != ' ' || (line[HexLength + 1] != ' ' && line[HexLength + 1] != '*'))
        {
            error = "expected '  <name>' or ' *<name>' after the hash.";
            return false;
        }

        var name = line[(HexLength + 2)..];
        if (!IsSafeFileName(name, out error))
        {
            return false;
        }

        entry = new Sha256SumsEntry(name, line[..HexLength].ToLowerInvariant(), line[HexLength + 1] == '*');
        return true;
    }

    /// <summary>A bare file name: no separators, no traversal, no drive/stream colon, no control characters.</summary>
    public static bool IsSafeFileName(string name, out string? error)
    {
        error = null;
        if (name.Length is 0 or > 255)
        {
            error = "file name is empty or too long.";
            return false;
        }

        if (name != name.Trim() || name.EndsWith('.'))
        {
            error = "file name has leading/trailing whitespace or a trailing dot.";
            return false;
        }

        if (name is "." or ".." || name.Contains("..", StringComparison.Ordinal))
        {
            error = "path traversal in file name.";
            return false;
        }

        foreach (var c in name)
        {
            if (c is '/' or '\\' or ':' or '*' or '?' or '"' or '<' or '>' or '|' || char.IsControl(c))
            {
                error = $"file name contains a forbidden character (U+{(int)c:X4}).";
                return false;
            }
        }

        return true;
    }

    public static bool IsSha256Hex(string? value) => value is { Length: HexLength } && IsHex(value);

    private static bool IsHex(ReadOnlySpan<char> value)
    {
        foreach (var c in value)
        {
            if (!char.IsAsciiHexDigit(c))
            {
                return false;
            }
        }

        return true;
    }
}

/// <summary>Streaming SHA-256 verification with a constant-time comparison.</summary>
public static class Sha256Verifier
{
    public static async Task<string> ComputeFileSha256Async(string path, CancellationToken cancellationToken = default)
    {
        await using var stream = OpenSequential(path);
        var hash = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    /// <summary>
    /// Hashes <paramref name="path"/> in a streaming fashion and compares it with <paramref name="expectedHex"/>
    /// in constant time. Throws <see cref="ArgumentException"/> if <paramref name="expectedHex"/> is not 64 hex chars.
    /// </summary>
    public static async Task<bool> VerifyFileSha256Async(
        string path,
        string expectedHex,
        CancellationToken cancellationToken = default)
    {
        if (!Sha256SumsParser.IsSha256Hex(expectedHex))
        {
            throw new ArgumentException("Expected hash must be 64 hexadecimal characters.", nameof(expectedHex));
        }

        var expected = Convert.FromHexString(expectedHex);
        await using var stream = OpenSequential(path);
        var actual = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
        return CryptographicOperations.FixedTimeEquals(actual, expected);
    }

    /// <summary>Constant-time comparison of two hex digests (case-insensitive); false for malformed input.</summary>
    public static bool HexDigestEquals(string? a, string? b)
    {
        if (!Sha256SumsParser.IsSha256Hex(a) || !Sha256SumsParser.IsSha256Hex(b))
        {
            return false;
        }

        return CryptographicOperations.FixedTimeEquals(Convert.FromHexString(a!), Convert.FromHexString(b!));
    }

    private static FileStream OpenSequential(string path) =>
        new(path, new FileStreamOptions
        {
            Mode = FileMode.Open,
            Access = FileAccess.Read,
            Share = FileShare.Read,
            Options = FileOptions.Asynchronous | FileOptions.SequentialScan,
            BufferSize = 64 * 1024,
        });
}
