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
}

public sealed record OrderLine(string Sku, decimal UnitPrice, int Quantity);
