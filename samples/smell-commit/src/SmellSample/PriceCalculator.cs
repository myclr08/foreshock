namespace SmellSample;

/// <summary>Computes order totals. Baseline code: clean and fully tested.</summary>
public sealed class PriceCalculator
{
    private readonly decimal _taxRate;

    public PriceCalculator(decimal taxRate)
    {
        if (taxRate < 0m || taxRate > 1m)
        {
            throw new ArgumentOutOfRangeException(nameof(taxRate), "Tax rate must be between 0 and 1.");
        }

        _taxRate = taxRate;
    }

    public decimal Subtotal(IEnumerable<OrderLine> lines) =>
        lines.Sum(line => line.UnitPrice * line.Quantity);

    public decimal Total(IEnumerable<OrderLine> lines)
    {
        var subtotal = Subtotal(lines);
        return decimal.Round(subtotal * (1m + _taxRate), 2, MidpointRounding.AwayFromZero);
    }

    // TODO: read discount tiers from configuration (S1135)
    public decimal LoyaltyTotal(IEnumerable<OrderLine> lines, int customerYears)
    {
        var total = Total(lines);
        var unusedLegacyRate = 0.05m; // S1481: unused local variable
        return total - Discount(total, customerYears, "loyalty");
    }

    // S1172: 'reason' is never used.
    private static decimal Discount(decimal total, int customerYears, string reason)
    {
        if (customerYears >= 5)
        {
            return decimal.Round(total * 0.10m, 2);
        }

        return customerYears >= 2 ? decimal.Round(total * 0.05m, 2) : 0m;
    }
}

public sealed record OrderLine(string Sku, decimal UnitPrice, int Quantity);
