namespace Outer.Inner
{
    public class Container
    {
        public class Nested
        {
            public class Deeper
            {
                [Fact] public void Deep() { }
            }
        }
    }

    public abstract class Generic<TKey, TValue> where TKey : notnull
    {
        public class InGeneric { }
    }
}

namespace Other
{
    public readonly record struct Point(int X, int Y);
    public record class Shape { public int Sides { get; init; } }
    public enum Color { Red = 1, Green, Blue }
    public delegate void Handler<in T>(T value);
}
