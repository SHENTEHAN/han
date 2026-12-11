using InvoiceEye.Core.Classification;
using InvoiceEye.Core.Lottery;
using InvoiceEye.Core.Models;
using InvoiceEye.Core.Services;
using InvoiceEye.Core.Vision;

namespace InvoiceEye.Api;

/// <summary>辨識一張照片，並附上分類建議、重複檢查和對獎結果，給 App 的確認畫面使用。</summary>
public sealed class RecognitionService
{
    private const string WholeInvoice = "整張發票";

    private readonly VisionEngineHost _vision;
    private readonly LedgerService _ledger;
    private readonly LlmAssistant _llm;
    // Open eVision 的工具物件不保證可同時多執行緒使用，一次只辨識一張
    private readonly SemaphoreSlim _gate = new(1, 1);

    public RecognitionService(VisionEngineHost vision, LedgerService ledger, LlmAssistant llm)
    {
        _vision = vision;
        _ledger = ledger;
        _llm = llm;
    }

    /// <param name="useAi">
    /// false = 快速檢查：只用影像辨識，完全不呼叫 AI。即時掃描每秒送一張畫面時用，
    /// 讀到發票後 App 會關掉鏡頭，再用同一張畫面以 useAi = true 完整辨識（AI 讀照片＋分類）。
    /// </param>
    public async Task<object> RecognizeAsync(Stream photo, bool useAi = true)
    {
        using var buffer = new MemoryStream();
        await photo.CopyToAsync(buffer);
        var bytes = buffer.ToArray();

        // 0. 影像辨識（Open eVision）。不能用時不給假資料，整張交給 AI 看
        var engine = _vision.Engine;
        InvoiceData? data = null;
        if (engine is not null)
        {
            await _gate.WaitAsync();
            try
            {
                data = await Task.Run(() => new RecognitionPipeline(engine).Recognize(new MemoryStream(bytes)));
            }
            catch (Exception ex) when (VisionEngineHost.IsEngineBroken(ex))
            {
                _vision.ReportFailure(engine, ex); // 例如中途拔掉 dongle：這張改由 AI 看，背景重試
            }
            finally
            {
                _gate.Release();
            }
        }
        var visionDown = data is null;
        var ai = useAi && _llm.Enabled;
        if (data is null)
        {
            data = new InvoiceData { Type = InvoiceType.Unknown };
            if (useAi)
                data.Warnings.Add(ai
                    ? $"影像辨識暫時不能用（{_vision.Error}），這張由 AI 看照片判讀"
                    : $"影像辨識暫時不能用（{_vision.Error}），AI 也沒有啟用，請手動輸入號碼和金額");
        }

        if (data.SellerTaxId is { } tax) data.StoreName ??= _ledger.StoreNameOf(tax);
        var capture = visionDown
            ? new Capture("manual", 0, "影像辨識暫停，對準發票後按「拍下這張」")
            : CaptureState(data); // 在 AI 補資料之前判斷，代表影像本身拍得夠不夠好

        var categories = _ledger.GetCategories().Where(c => !c.IsIncome).Select(c => c.Name).ToList();

        // 1. 影像辨識沒讀到的（沒有 QR Code、手寫字），請 AI 看照片補上
        LlmReading? reading = null;
        var aiFields = new List<string>();
        if (ai && NeedsReading(data))
        {
            reading = await _llm.ReadInvoiceAsync(bytes, categories);
            if (reading is not null) aiFields = Merge(data, reading);
            else
            {
                data.Warnings.RemoveAll(w => w.EndsWith("這張由 AI 看照片判讀"));
                data.Warnings.Insert(0, "AI 這次沒有回應（可能是服務忙碌或額度用完），請稍後再拍一次，或手動輸入號碼和金額");
            }
        }

        // 2. 依規則分類；規則判斷不出來的，請 AI 依店家、統編、品名推測
        var lines = new CategoryClassifier(_ledger, _ledger).Classify(data).Lines.ToList();
        var reasons = new string?[lines.Count];
        if (ai && lines.Any(l => l.Category is null))
        {
            if (lines is [{ Name: WholeInvoice, Category: null }] && reading?.Category is { } readCat)
            {
                lines[0] = lines[0] with { Category = readCat, Source = ClassificationSource.Llm };
                reasons[0] = reading.Reason;
            }
            else
            {
                var open = lines.Select((l, i) => (Line: l, Index: i)).Where(x => x.Line.Category is null).ToList();
                var guesses = await _llm.ClassifyAsync(data.StoreName, data.SellerTaxId, open.Select(x => x.Line.Name).ToList(), categories);
                foreach (var g in guesses ?? [])
                {
                    var i = open[g.Index].Index;
                    lines[i] = lines[i] with { Category = g.Category, Source = ClassificationSource.Llm };
                    reasons[i] = g.Reason;
                }
            }
        }

        var duplicate = data.HasValidNumber && _ledger.InvoiceExists(data.Number!, data.Period?.Key);
        var fixedMatch = data.TotalAmount is { } total ? _ledger.FindMatchingFixed(data.Date ?? _ledger.Today, total) : null;
        var lottery = LotteryChecker.Check(data, _ledger.GetWinningNumbers(data.Period?.Key), _ledger.Today);

        return new
        {
            engine = engine is null || visionDown ? "ai-only" : engine.Name,
            found = data.HasValidNumber || data.TotalAmount is not null,
            invoice = Dto.Invoice(data, data.StoreName),
            capture,
            vision = new { available = !visionDown, error = visionDown ? _vision.Error : null },
            aiFields,
            lines = lines.Select((l, i) => new { l.Name, l.Amount, l.Category, source = l.Source.ToString(), reason = reasons[i] }),
            needsUserChoice = lines.Any(l => l.Category is null),
            duplicate,
            fixedMatch,
            lottery = new { status = lottery.Status.ToString(), lottery.Message, prize = LotteryChecker.PrizeName(lottery.Prize), lottery.PrizeAmount },
        };
    }

    /// <summary>即時掃描用：這一格畫面能不能拍下。</summary>
    /// <param name="State">
    /// complete = 電子發票 QR Code 完整讀到，馬上拍下；
    /// partial = 讀到電子發票但不完整（只有左邊 QR Code 或只有條碼），再等一下，等不到就用讀最多的那張；
    /// candidate = 傳統／手開發票整張在畫面裡、找得到紅色號碼，再確認清晰、拿穩就拍下；
    /// none = 還不能拍。
    /// </param>
    /// <param name="Score">資料多寡，用來挑「讀最多的那張」。</param>
    public sealed record Capture(string State, int Score, string Hint);

    /// <summary>傳統發票的紙張至少要佔畫面這個比例，才算夠近、字夠大。</summary>
    private const double MinPaperCoverage = 0.15;

    private static Capture CaptureState(InvoiceData d)
    {
        if (d.NumberSource == DataSource.QrCode && d.HasValidNumber)
            return d.TotalAmount is not null && !d.ItemsIncomplete
                ? new Capture("complete", 3, "讀到完整的電子發票")
                : new Capture("partial", 2, "讀到電子發票，正在等右邊的 QR Code…");
        if (d.NumberSource == DataSource.Barcode && d.HasValidNumber)
            return new Capture("partial", 1, "讀到條碼，正在等 QR Code…");

        if (d.Type is InvoiceType.CashRegister or InvoiceType.Handwritten)
        {
            if (d.PaperCoverage is null) return new Capture("none", 0, "把整張發票放進框內");
            if (d.PaperTouchesEdge) return new Capture("none", 0, "發票有一部分在畫面外，請拿遠一點");
            if (d.PaperCoverage < MinPaperCoverage) return new Capture("none", 0, "發票太小了，請靠近一點");
            if (!d.RedInkFound) return new Capture("none", 0, "找不到紅色的發票號碼，請讓號碼在畫面裡");
            return new Capture("candidate", 1, "找到發票，請拿穩…");
        }
        return new Capture("none", 0, "把發票放進框內");
    }

    /// <summary>QR Code 完整讀到的電子發票不需要 AI；其他（傳統發票、只讀到條碼、缺號碼或金額）都請 AI 看一次。</summary>
    private static bool NeedsReading(InvoiceData d) =>
        d.Type != InvoiceType.EInvoice || !d.HasValidNumber || d.TotalAmount is null;

    /// <summary>只補影像辨識缺的欄位，不覆蓋 QR Code 讀到的資料；回傳由 AI 補上的欄位名稱。</summary>
    private static List<string> Merge(InvoiceData d, LlmReading r)
    {
        var filled = new List<string>();

        if (InvoiceNumber.Normalize(r.Number) is { } num && InvoiceNumber.IsValid(num))
        {
            if (!d.HasValidNumber)
            {
                d.Number = num;
                d.NumberSource = DataSource.Llm;
                filled.Add("號碼");
                d.Warnings.RemoveAll(w => w.Contains("號碼"));
            }
            else if (d.Number != num)
                d.Warnings.Add($"AI 從照片讀到的號碼是 {InvoiceNumber.Format(num)}，和辨識結果不同，請確認");
        }

        if (d.Date is null && r.Date is { } date)
        {
            d.Date = date;
            filled.Add("日期");
        }
        if (d.Period is null && d.Date is { } pd)
        {
            d.Period = InvoicePeriod.FromDate(pd);
            d.Warnings.RemoveAll(w => w.Contains("期別"));
        }

        if (d.TotalAmount is null && r.Total is > 0 and < 10_000_000)
        {
            d.TotalAmount = decimal.Round(r.Total.Value);
            d.AmountSource = DataSource.Llm;
            filled.Add("金額");
            d.Warnings.RemoveAll(w => w.Contains("金額"));
        }

        if (d.StoreName is null && r.StoreName is { } name)
        {
            d.StoreName = name;
            filled.Add("店名");
        }
        if (d.SellerTaxId is null && r.SellerTaxId is { Length: 8 } tax && tax.All(char.IsAsciiDigit))
        {
            d.SellerTaxId = tax;
            filled.Add("統編");
        }

        // 傳統發票的種類是用紙張長寬比猜的，AI 看得出來就以 AI 為準
        if (d.Type != InvoiceType.EInvoice && Enum.TryParse<InvoiceType>(r.InvoiceType, out var type) && type != InvoiceType.Unknown)
            d.Type = type;

        if (filled.Count > 0)
            d.Warnings.Insert(0, $"{string.Join("、", filled)}是 AI 從照片判讀的，請核對後再記帳");
        return filled;
    }
}
