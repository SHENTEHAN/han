using InvoiceEye.Api;
using InvoiceEye.Core.Vision;
using Microsoft.Extensions.Logging.Abstractions;

namespace InvoiceEye.Tests;

public class VisionEngineHostTests
{
    private static readonly Exception NoLicense = new("The license for this library is not granted - Launch License Manager");

    private static VisionEngineHost Host(Func<IVisionEngine> create, string? mode = null) =>
        new(create, null, mode, NullLogger.Instance);

    [Fact]
    public void Missing_license_leaves_engine_unavailable_instead_of_fake_data()
    {
        var host = Host(() => throw NoLicense);

        Assert.Null(host.Engine);
        Assert.False(host.IsDemo);
        Assert.Contains("dongle", host.Error);
    }

    [Fact]
    public void Retry_switches_back_once_the_license_is_available()
    {
        var licensed = false;
        var host = Host(() => licensed ? new MockVisionEngine() : throw NoLicense);
        Assert.False(host.Retry());

        licensed = true;
        Assert.True(host.Retry());
        Assert.NotNull(host.Engine);
        Assert.Null(host.Error);
    }

    [Fact]
    public void Failure_during_recognition_disables_engine_until_retry()
    {
        var host = Host(() => new MockVisionEngine());
        var engine = host.Engine!;

        host.ReportFailure(engine, NoLicense);
        Assert.Null(host.Engine);

        Assert.True(host.Retry());
        Assert.NotSame(engine, host.Engine);
    }

    [Fact]
    public void Photo_specific_errors_do_not_count_as_a_broken_engine()
    {
        Assert.True(VisionEngineHost.IsEngineBroken(NoLicense));
        Assert.True(VisionEngineHost.IsEngineBroken(new DllNotFoundException()));
        Assert.False(VisionEngineHost.IsEngineBroken(new InvalidDataException("不是圖片")));
    }

    [Fact]
    public void Forced_open_evision_mode_refuses_to_start_without_it()
    {
        Assert.Throws<InvalidOperationException>(() => Host(() => throw NoLicense, "OpenEVision"));
    }

    [Fact]
    public void Demo_mode_keeps_mock_engine()
    {
        var host = new VisionEngineHost(null, new MockVisionEngine(), "Mock", NullLogger.Instance);
        Assert.True(host.IsDemo);
        host.ReportFailure(host.Engine!, NoLicense); // 示範模式不會被停用
        Assert.True(host.IsDemo);
    }
}
