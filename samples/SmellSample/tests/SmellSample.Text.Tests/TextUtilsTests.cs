using SmellSample;

namespace SmellSample.Text.Tests;

public class TextUtilsTests
{
    [Theory]
    [InlineData("Hello World", "hello-world")]
    [InlineData("  Foo -- Bar!  ", "foo-bar")]
    public void Slugify_produces_slug(string input, string expected) =>
        Assert.Equal(expected, TextUtils.Slugify(input));

    [Fact]
    public void Slugify_rejects_null() =>
        Assert.Throws<ArgumentNullException>(() => TextUtils.Slugify(null!));
}
