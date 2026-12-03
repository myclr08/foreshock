using SmellSample;

namespace SmellSample.Tests;

// Intentionally partial: Europe/World branches of Cost and Describe stay uncovered.
public class ShippingRulesTests
{
    [Theory]
    [InlineData(0.5, false, 4)]
    [InlineData(3, true, 14)]
    public void Domestic_cost(double weight, bool express, int expected) =>
        Assert.Equal(expected, ShippingRules.Cost(Region.Domestic, (decimal)weight, express, false, 1));

    [Fact]
    public void Free_shipping_over_threshold() =>
        Assert.True(ShippingRules.IsFreeShipping(60m, Region.Domestic));
}
