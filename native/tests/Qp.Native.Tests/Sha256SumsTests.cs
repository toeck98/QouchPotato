using System.Text;
using Qp.Common.Security;

namespace Qp.Native.Tests;

public sealed class Sha256SumsTests
{
    [Fact]
    public void Parses_text_and_binary_mode_lines()
    {
        var a = TestSupport.RandomSha256Hex();
        var b = TestSupport.RandomSha256Hex().ToUpperInvariant();

        var entries = Sha256SumsParser.Parse($"{a}  qouchpotato-v1.2.3.zip\r\n{b} *qp-winhelper.exe\n\n");

        Assert.Equal(2, entries.Count);
        Assert.Equal(new Sha256SumsEntry("qouchpotato-v1.2.3.zip", a, false), entries[0]);
        Assert.Equal(new Sha256SumsEntry("qp-winhelper.exe", b.ToLowerInvariant(), true), entries[1]);
        Assert.Same(entries[1], Sha256SumsParser.Find(entries, "qp-winhelper.exe"));
        Assert.Null(Sha256SumsParser.Find(entries, "QP-WINHELPER.EXE"));
    }

    [Theory]
    [InlineData("{0}")]
    [InlineData("{0} file.zip")]
    [InlineData("{0}\tfile.zip")]
    [InlineData("{0}  ")]
    [InlineData("{0}x  file.zip")]
    [InlineData("zz{1}  file.zip")]
    [InlineData("\\{0}  file\\nname.zip")]
    [InlineData("# comment")]
    [InlineData("{0}  file.zip ")]
    public void Rejects_malformed_lines(string template)
    {
        var hex = TestSupport.RandomSha256Hex();
        var line = string.Format(System.Globalization.CultureInfo.InvariantCulture, template, hex, hex[2..]);

        Assert.False(Sha256SumsParser.TryParse(line, out var entries, out var error));
        Assert.Empty(entries);
        Assert.False(string.IsNullOrEmpty(error));
        Assert.Throws<FormatException>(() => Sha256SumsParser.Parse(line));
    }

    [Theory]
    [InlineData("../evil.zip")]
    [InlineData("..\\evil.zip")]
    [InlineData("sub/file.zip")]
    [InlineData("C:\\Windows\\evil.exe")]
    [InlineData("C:evil.exe")]
    [InlineData("file.zip:stream")]
    [InlineData("..")]
    [InlineData("a..b.zip")]
    [InlineData("/etc/passwd")]
    public void Rejects_path_traversal_and_non_plain_file_names(string name)
    {
        var content = $"{TestSupport.RandomSha256Hex()}  {name}\n";

        Assert.False(Sha256SumsParser.TryParse(content, out _, out var error));
        Assert.NotNull(error);
    }

    [Fact]
    public void Rejects_duplicate_and_case_ambiguous_entries()
    {
        var dup = $"{TestSupport.RandomSha256Hex()}  file.zip\n{TestSupport.RandomSha256Hex()}  file.zip\n";
        var caseDup = $"{TestSupport.RandomSha256Hex()}  File.zip\n{TestSupport.RandomSha256Hex()} *file.ZIP\n";

        Assert.False(Sha256SumsParser.TryParse(dup, out _, out var dupError));
        Assert.Contains("duplicate", dupError, StringComparison.Ordinal);
        Assert.False(Sha256SumsParser.TryParse(caseDup, out _, out _));
    }

    [Fact]
    public void Rejects_empty_and_oversized_content()
    {
        Assert.False(Sha256SumsParser.TryParse("", out _, out _));
        Assert.False(Sha256SumsParser.TryParse("\n\n", out _, out _));
        Assert.False(Sha256SumsParser.TryParse(null, out _, out _));
        Assert.False(Sha256SumsParser.TryParse(new string('a', Sha256SumsParser.MaxContentBytes + 1), out _, out _));
    }

    [Fact]
    public async Task Verifies_files_with_streaming_sha256()
    {
        using var dir = new TempDir();
        var data = Encoding.UTF8.GetBytes(string.Concat(Enumerable.Repeat("QouchPotato release payload ", 20_000)));
        var path = dir.Combine("payload.zip");
        await File.WriteAllBytesAsync(path, data);
        var expected = TestSupport.Sha256Hex(data);

        Assert.True(await Sha256Verifier.VerifyFileSha256Async(path, expected));
        Assert.True(await Sha256Verifier.VerifyFileSha256Async(path, expected.ToUpperInvariant()));
        Assert.Equal(expected, await Sha256Verifier.ComputeFileSha256Async(path));
    }

    [Fact]
    public async Task Detects_mismatch_and_rejects_malformed_expected_hash()
    {
        using var dir = new TempDir();
        var path = dir.Combine("payload.zip");
        await File.WriteAllBytesAsync(path, Encoding.UTF8.GetBytes("payload"));

        Assert.False(await Sha256Verifier.VerifyFileSha256Async(path, TestSupport.RandomSha256Hex()));
        await Assert.ThrowsAsync<ArgumentException>(() => Sha256Verifier.VerifyFileSha256Async(path, "abc"));
        await Assert.ThrowsAsync<ArgumentException>(() => Sha256Verifier.VerifyFileSha256Async(path, new string('g', 64)));
    }

    [Fact]
    public void Hex_digest_comparison_is_case_insensitive_and_rejects_malformed_input()
    {
        var hex = TestSupport.RandomSha256Hex();

        Assert.True(Sha256Verifier.HexDigestEquals(hex, hex.ToUpperInvariant()));
        Assert.False(Sha256Verifier.HexDigestEquals(hex, TestSupport.RandomSha256Hex()));
        Assert.False(Sha256Verifier.HexDigestEquals(hex, hex[..63]));
        Assert.False(Sha256Verifier.HexDigestEquals(null, hex));
    }
}
