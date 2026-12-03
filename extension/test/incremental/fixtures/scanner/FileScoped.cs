using Xunit;

namespace Sample.Tests;

/// <summary>Tests { with braces } in doc comments.</summary>
public class CalculatorTests
{
    private readonly Calculator _calc = new() { Precision = 2 };

    public CalculatorTests()
    {
        _calc.Reset();
    }

    [Fact]
    public void Adds()
    {
        Assert.Equal(3, _calc.Add(1, 2)); // }
    }

    [Theory]
    [InlineData(4, 2, 2)]
    [InlineData(9, 3, 3)]
    public void Divides(int a, int b, int expected) => Assert.Equal(expected, _calc.Divide(a, b));

    public static IEnumerable<object[]> Cases => new[] { new object[] { 1 } };

    private static int Helper(string s) => s.Length;
}
