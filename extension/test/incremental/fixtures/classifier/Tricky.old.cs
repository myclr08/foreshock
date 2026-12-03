using Xunit;

namespace Sample.Tests;

// A class with braces in every kind of literal.
public class TrickyTests
{
    [Fact]
    public void Raw()
    {
        var text = """
            } { "}" {{ }}
            """;
        Assert.NotNull(text);
    }

#if NET8_0_OR_GREATER
    [Fact]
    public void Modern() => Assert.True(true);
#endif

    [Fact]
    public void Interpolated()
    {
        var v = 3;
        Assert.Equal("{3}", $"{{{v}}}");
        Assert.Equal('}', '}');
        Assert.Equal(@"}""{", "}\"{");
    }
}
