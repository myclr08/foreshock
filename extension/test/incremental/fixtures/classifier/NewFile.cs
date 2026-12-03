using Xunit;

namespace Sample.Tests.Extra
{
    public class ExtraTests
    {
        [Fact] public void One() { }

        public class Inner
        {
            [Fact] public void Two() { }
        }
    }

    public class GenericFixture<T>
    {
        [Test] public void Three() { }
    }

    namespace Deep
    {
        public class DerivedTests : ExtraTests { }
    }
}
