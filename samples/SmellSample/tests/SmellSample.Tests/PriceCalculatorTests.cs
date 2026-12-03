using SmellSample;

namespace SmellSample.Tests;

public class PriceCalculatorTests
{
    private static readonly OrderLine[] Lines =
    [
        new("A", 10.00m, 2),
        new("B", 2.50m, 4),
    ];

    [Fact]
    public void Subtotal_sums_lines() =>
        Assert.Equal(30.00m, new PriceCalculator(0.2m).Subtotal(Lines));

    [Fact]
    public void Total_adds_tax_and_rounds() =>
        Assert.Equal(36.00m, new PriceCalculator(0.2m).Total(Lines));

    [Theory]
    [InlineData(-0.1)]
    [InlineData(1.1)]
    public void Rejects_invalid_tax_rate(double rate) =>
        Assert.Throws<ArgumentOutOfRangeException>(() => new PriceCalculator((decimal)rate));
}
