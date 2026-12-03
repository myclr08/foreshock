namespace SmellSample;

public static class TextUtils
{
    public static string Slugify(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var chars = text.Trim().ToLowerInvariant()
            .Select(c => char.IsLetterOrDigit(c) ? c : '-')
            .ToArray();
        return string.Join('-', new string(chars).Split('-', StringSplitOptions.RemoveEmptyEntries));
    }
}
