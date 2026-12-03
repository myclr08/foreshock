namespace SmellSample;

public enum Region { Domestic, Europe, World }

/// <summary>New code with a deliberately over-complex method (S3776) and partial test coverage.</summary>
public static class ShippingRules
{
    public static decimal Cost(Region region, decimal weightKg, bool express, bool fragile, int items)
    {
        decimal cost = 0m;
        if (region == Region.Domestic)
        {
            if (weightKg <= 1m)
            {
                cost = express ? 9m : 4m;
            }
            else if (weightKg <= 5m)
            {
                cost = express ? 14m : 7m;
            }
            else
            {
                cost = express ? 25m : 12m;
            }
        }
        else if (region == Region.Europe)
        {
            if (weightKg <= 1m)
            {
                cost = express ? 19m : 11m;
            }
            else
            {
                for (var i = 0; i < items; i++)
                {
                    if (fragile && i % 2 == 0)
                    {
                        cost += express ? 6m : 3m;
                    }
                    else if (fragile || express)
                    {
                        cost += 2m;
                    }
                }

                cost += weightKg > 10m ? 30m : 18m;
            }
        }
        else
        {
            if (express && fragile)
            {
                cost = 80m;
            }
            else if (express || (fragile && weightKg > 2m))
            {
                cost = 55m;
            }
            else
            {
                cost = 35m;
            }
        }

        return cost;
    }

    public static bool IsFreeShipping(decimal orderTotal, Region region) =>
        region == Region.Domestic && orderTotal >= 50m;

    public static string Describe(Region region) => region switch
    {
        Region.Domestic => "Domestic delivery",
        Region.Europe => "European delivery",
        _ => "International delivery",
    };
}
