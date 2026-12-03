namespace Sample.Tests;

public class ConditionalTests
{
    [Fact] public void Always() { }
#if NET8_0_OR_GREATER
    [Fact] public void OnlyNet8() { }
#else
    [Fact] public void OnlyOld() { }
#endif
    #region Helpers
    private static void Helper() { }
    #endregion
}
