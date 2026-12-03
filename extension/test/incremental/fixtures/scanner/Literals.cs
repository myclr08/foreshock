namespace Sample.Tests;

public class LiteralTests
{
    [Fact]
    public void Raw()
    {
        var json = """
            { "a": "}", "b": [ { } ] }
            """;
        Assert.NotNull(json);
    }

    [Fact]
    public void Interpolated()
    {
        var x = 1;
        var s = $"{{ {x} }} {(x > 0 ? "}" : "{")} {x,5:D3}";
        Assert.NotNull(s);
    }

    [Fact]
    public void Verbatim()
    {
        var path = @"C:\temp\{folder}\""quoted""";
        Assert.NotNull(path);
    }

    [Fact]
    public void Chars()
    {
        var chars = new[] { '{', '}', '\'', '"', '\u007B' };
        Assert.Equal(5, chars.Length);
    }

    [Fact]
    public void RawInterpolated()
    {
        var name = "n";
        var text = $$"""
            { "name": "{{name}}", "nested": { "x": {{name.Length}} } }
            """;
        Assert.NotNull(text);
    }
}
