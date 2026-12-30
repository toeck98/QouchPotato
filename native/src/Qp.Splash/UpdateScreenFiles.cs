using System.Globalization;
using System.Text.Json;

namespace Qp.Splash;

/// <summary><c>screen.json</c> of the daemon (<c>packages/daemon/src/core/update-screen.ts</c>).</summary>
/// <param name="State"><c>running</c>, <c>failed</c> or <c>closed</c>.</param>
/// <param name="UpdatedAt">Rewritten while the daemon lives.</param>
public sealed record ScreenFile(string State, string? Message, DateTimeOffset? StartedAt, DateTimeOffset? UpdatedAt);

/// <summary><c>status.json</c> of <c>qp-updater</c>.</summary>
public sealed record UpdaterStatus(string State, string? TargetVersion, DateTimeOffset UpdatedAt);

/// <summary>Both files may be missing or caught half written; that reads as <c>null</c>.</summary>
public static class UpdateScreenFiles
{
    public const string ScreenFileName = "screen.json";
    public const string ReadyFileName = "ready";

    private const int MaxBytes = 64 * 1024;

    public static ScreenFile? ReadScreen(string file) => ParseScreen(Read(file));

    public static UpdaterStatus? ReadStatus(string file) => ParseStatus(Read(file));

    public static ScreenFile? ParseScreen(string? json) => Parse(json, root =>
        Text(root, "state") is { } state
            ? new ScreenFile(state, Text(root, "message"), Time(root, "started_at"), Time(root, "updated_at"))
            : null);

    public static UpdaterStatus? ParseStatus(string? json) => Parse(json, root =>
        Text(root, "state") is { } state && Time(root, "updated_at") is { } updated
            ? new UpdaterStatus(state, Text(root, "target_version"), updated)
            : null);

    private static T? Parse<T>(string? json, Func<JsonElement, T?> map)
        where T : class
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(json.TrimStart('\uFEFF'));
            return document.RootElement.ValueKind == JsonValueKind.Object ? map(document.RootElement) : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string? Text(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static DateTimeOffset? Time(JsonElement root, string name) =>
        DateTimeOffset.TryParse(
            Text(root, name), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var time)
            ? time
            : null;

    private static string? Read(string file)
    {
        try
        {
            // The updater replaces its file while we read it: never stand in its way.
            using var stream = new FileStream(
                file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > MaxBytes)
            {
                return null;
            }

            using var reader = new StreamReader(stream);
            return reader.ReadToEnd();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
