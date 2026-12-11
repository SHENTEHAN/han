using InvoiceEye.Core.Vision;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace InvoiceEye.Api;

/// <summary>
/// 管理影像引擎，依設定 Vision:Engine 決定：
///   "Auto"（預設）：用 Open eVision；載入失敗（例如沒插 dongle、授權沒讀到）時不用假資料，
///                   改由 AI 直接看照片，並每 <see cref="RetryInterval"/> 重試一次，恢復後自動切回。
///                   辨識途中出錯（例如中途拔掉 dongle）也一樣處理。
///   "OpenEVision"：一定要用 Open eVision，啟動時載入失敗就停止啟動。
///   "Mock"：示範模式，產生假的電子發票，只用來展示流程。
///   "Off"：不用影像辨識，照片全部由 AI 判讀。
/// 沒有編譯 Open eVision 的版本（例如在 Mac 上開發）沿用示範模式。
/// </summary>
public sealed class VisionEngineHost : BackgroundService
{
    public static readonly TimeSpan RetryInterval = TimeSpan.FromSeconds(30);

    private readonly Func<IVisionEngine>? _create; // null = 不能重試（示範模式、沒有編譯 Open eVision）
    private readonly ILogger _log;
    private volatile IVisionEngine? _engine;
    private readonly SemaphoreSlim _wake = new(0);

    /// <summary>目前可用的引擎；null 表示影像辨識暫時不能用。</summary>
    public IVisionEngine? Engine => _engine;
    public bool IsDemo => _engine is MockVisionEngine;
    /// <summary>影像辨識不能用的原因（給 App 顯示）。</summary>
    public string? Error { get; private set; }
    public DateTimeOffset? LastAttempt { get; private set; }

    public VisionEngineHost(IConfiguration config, ILogger<VisionEngineHost> log)
        : this(CreateFactory(config, log, out var demo), demo, config["Vision:Engine"], log) { }

    /// <param name="create">建立真正的引擎；丟例外表示目前不能用。</param>
    /// <param name="demo">不能重試時直接使用的引擎（示範模式）。</param>
    public VisionEngineHost(Func<IVisionEngine>? create, IVisionEngine? demo, string? mode, ILogger log)
    {
        _create = create;
        _log = log;
        if (create is null)
        {
            _engine = demo;
            return;
        }
        if (!TryCreate(firstTime: true) && string.Equals(mode, "OpenEVision", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"Vision:Engine 設為 OpenEVision，但載入失敗：{Error}");
    }

    private static Func<IVisionEngine>? CreateFactory(IConfiguration config, ILogger log, out IVisionEngine? demo)
    {
        demo = null;
        var mode = config["Vision:Engine"] ?? "Auto";
        if (mode.Equals("Mock", StringComparison.OrdinalIgnoreCase))
        {
            log.LogWarning("使用示範模式（MockVisionEngine），不會真的辨識照片");
            demo = new MockVisionEngine();
            return null;
        }
        if (mode.Equals("Off", StringComparison.OrdinalIgnoreCase))
        {
            // 不用影像辨識，照片全部交給 AI（也可用來測試 Open eVision 不能用時的畫面）
            log.LogWarning("Vision:Engine = Off，影像辨識關閉，照片全部由 AI 判讀");
            return () => throw new InvalidOperationException("設定中關閉了影像辨識（Vision:Engine = Off）");
        }
#if OPEN_EVISION
        var section = config.GetSection("Vision:OpenEVision");
        return () => new OpenEVisionEngine(section, log);
#else
        if (mode.Equals("OpenEVision", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException(
                "這個版本沒有編譯 Open eVision。請在 Windows 安裝 Open eVision 後，用 -p:OpenEVisionDll=<Open_eVision_NetApi.dll 路徑> 重新建置。");
        log.LogWarning("這個版本沒有編譯 Open eVision，使用示範模式（MockVisionEngine）");
        demo = new MockVisionEngine();
        return null;
#endif
    }

    private readonly object _lock = new();

    /// <summary>引擎不能用時立刻重試一次（背景每 30 秒也會自動呼叫）；回傳現在是否可用。</summary>
    public bool Retry() => _create is null ? _engine is not null : TryCreate();

    private bool TryCreate(bool firstTime = false)
    {
        lock (_lock)
        {
            if (_engine is not null) return true;
            LastAttempt = DateTimeOffset.Now;
            try
            {
                _engine = _create!();
                Error = null;
                _log.LogInformation(firstTime ? "已啟用 Open eVision 影像引擎" : "Open eVision 恢復可用，已切回影像辨識");
                return true;
            }
            catch (Exception ex)
            {
                var first = Error is null;
                Error = Describe(ex);
                if (first)
                    _log.LogError(ex, "Open eVision 不能用（{Reason}），照片改由 AI 判讀，每 {Sec} 秒重試一次", Error, RetryInterval.TotalSeconds);
                else
                    _log.LogDebug("Open eVision 仍然不能用：{Reason}", Error);
                return false;
            }
        }
    }

    /// <summary>辨識途中 Open eVision 出錯時呼叫：先停用，背景重試。</summary>
    public void ReportFailure(IVisionEngine failed, Exception ex)
    {
        if (_create is null) return;
        lock (_lock)
        {
            if (!ReferenceEquals(_engine, failed)) return; // 已經被換掉了
            _engine = null;
            Error = Describe(ex);
            _log.LogError(ex, "Open eVision 辨識時出錯（{Reason}），改由 AI 判讀，背景重試中", Error);
        }
        (failed as IDisposable)?.Dispose();
        _wake.Release();
    }

    private static bool IsLicense(Exception ex) => ex.Message.Contains("license", StringComparison.OrdinalIgnoreCase);
    private static bool IsMissingLibrary(Exception ex) =>
        ex is DllNotFoundException or TypeInitializationException or BadImageFormatException or EntryPointNotFoundException;

    /// <summary>
    /// 辨識時的例外是不是代表引擎本身壞了（授權不見、程式庫載不到）。
    /// 照片格式錯誤之類只跟這張照片有關的例外不算，不會因此停用引擎。
    /// </summary>
    public static bool IsEngineBroken(Exception ex) => IsLicense(ex) || IsMissingLibrary(ex);

    private static string Describe(Exception ex) =>
        IsLicense(ex) ? "Open eVision 授權沒讀到，請確認 USB dongle 有插好"
        : IsMissingLibrary(ex) || ex is FileNotFoundException ? "找不到 Open eVision 程式庫，請確認已安裝"
        : ex.Message;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (_create is null) return;
        while (!stoppingToken.IsCancellationRequested)
        {
            if (_engine is not null)
            {
                await _wake.WaitAsync(stoppingToken); // 正常運作中，等到出錯才醒來
                continue;
            }
            try { await Task.Delay(RetryInterval, stoppingToken); }
            catch (OperationCanceledException) { return; }
            TryCreate();
        }
    }
}
