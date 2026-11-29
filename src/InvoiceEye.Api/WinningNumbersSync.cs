using InvoiceEye.Core.Lottery;
using InvoiceEye.Core.Services;

namespace InvoiceEye.Api;

/// <summary>
/// 自動從財政部抓中獎號碼，只在開獎日抓：
/// - 單數月 25 日 14:00（台灣時間）之後抓一次；財政部還沒公布或連不上，每小時再試，直到拿到這一期。
/// - 伺服器開獎日沒開著的話，下次啟動時補抓（最近一期還沒有號碼才抓）。
/// - 平常日子不會連線。
/// 存號碼時會重新對獎、把中獎金額記成收入；使用者手動補的增開六獎會保留。
/// </summary>
public sealed class WinningNumbersSync : BackgroundService
{
    private static readonly TimeSpan RetryDelay = TimeSpan.FromHours(1);
    // 長時間等待時分段睡，醒來重新計算，避免電腦睡眠或改時間後錯過
    private static readonly TimeSpan MaxSleep = TimeSpan.FromHours(6);

    private readonly LedgerService _ledger;
    private readonly ILogger<WinningNumbersSync> _log;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(30) };
    private readonly SemaphoreSlim _lock = new(1, 1);
    private readonly TimeZoneInfo _taipei = FindTaipei();

    public WinningNumbersSync(LedgerService ledger, ILogger<WinningNumbersSync> log)
    {
        _ledger = ledger;
        _log = log;
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("InvoiceEye/1.0");
    }

    /// <summary>最近一次成功抓取的時間（UTC），還沒成功過是 null。</summary>
    public DateTimeOffset? LastSuccess { get; private set; }

    /// <summary>最近一次失敗的原因；成功後清空。</summary>
    public string? LastError { get; private set; }

    /// <summary>下一次預定自動抓取的時間（台灣時間）。</summary>
    public DateTime? NextCheck { get; private set; }

    public sealed record SyncResult(IReadOnlyList<string> UpdatedPeriods, string? Error);

    private DateTime NowTaipei => TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, _taipei).DateTime;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var now = NowTaipei;
            var latest = WinningNumbersFeed.LatestPublished(now);
            DateTime wakeAt;

            if (_ledger.GetWinningNumbers(latest.Key) is null)
            {
                // 最近一期已開獎但還沒有號碼：今天是開獎日，或開獎日伺服器沒開
                await SyncAsync(stoppingToken);
                wakeAt = _ledger.GetWinningNumbers(latest.Key) is null
                    ? now + RetryDelay                       // 財政部還沒公布或連不上，一小時後再試
                    : WinningNumbersFeed.NextPublish(now);   // 拿到了，等下一次開獎日
            }
            else
            {
                wakeAt = WinningNumbersFeed.NextPublish(now);
            }

            NextCheck = wakeAt;
            var wait = wakeAt - NowTaipei;
            if (wait > MaxSleep) wait = MaxSleep;
            if (wait < TimeSpan.FromSeconds(1)) wait = TimeSpan.FromSeconds(1);
            try { await Task.Delay(wait, stoppingToken); }
            catch (OperationCanceledException) { break; }
        }
    }

    public async Task<SyncResult> SyncAsync(CancellationToken ct = default)
    {
        await _lock.WaitAsync(ct);
        try
        {
            string xml;
            try
            {
                xml = await _http.GetStringAsync(WinningNumbersFeed.Url, ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
            {
                LastError = $"連不到財政部網站：{ex.Message}";
                _log.LogWarning("自動抓中獎號碼失敗：{Error}", LastError);
                return new SyncResult([], LastError);
            }

            var feed = WinningNumbersFeed.Parse(xml);
            if (feed.Count == 0)
            {
                LastError = "財政部網站的格式看不懂（可能在維護或改版），請先手動輸入";
                _log.LogWarning("自動抓中獎號碼失敗：{Error}", LastError);
                return new SyncResult([], LastError);
            }

            var updated = new List<string>();
            foreach (var w in feed)
            {
                var existing = _ledger.GetWinningNumbers(w.Period.Key);
                if (existing is not null && existing.Special == w.Special && existing.Grand == w.Grand &&
                    existing.First.SequenceEqual(w.First)) continue;

                var errors = _ledger.SaveWinningNumbers(w with { AdditionalSixth = existing?.AdditionalSixth });
                if (errors.Count == 0) updated.Add(w.Period.Key);
                else _log.LogWarning("中獎號碼 {Period} 沒有存入：{Errors}", w.Period.Key, string.Join("、", errors));
            }

            LastSuccess = DateTimeOffset.UtcNow;
            LastError = null;
            if (updated.Count > 0)
                _log.LogInformation("已從財政部取得中獎號碼：{Periods}", string.Join("、", updated));
            return new SyncResult(updated, null);
        }
        finally
        {
            _lock.Release();
        }
    }

    private static TimeZoneInfo FindTaipei()
    {
        foreach (var id in new[] { "Asia/Taipei", "Taipei Standard Time" })
        {
            try { return TimeZoneInfo.FindSystemTimeZoneById(id); }
            catch (TimeZoneNotFoundException) { }
            catch (InvalidTimeZoneException) { }
        }
        return TimeZoneInfo.CreateCustomTimeZone("Taipei", TimeSpan.FromHours(8), "台灣時間", "台灣時間"); // 台灣沒有日光節約時間
    }

    public override void Dispose()
    {
        _http.Dispose();
        base.Dispose();
    }
}
