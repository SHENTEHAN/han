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

    private readonly RecognitionPipeline _pipeline;
    private readonly LedgerService _ledger;
    private readonly LlmAssistant _llm;
    // Open eVision 的工具物件不保證可同時多執行緒使用，一次只辨識一張
    private readonly SemaphoreSlim _gate = new(1, 1);

    public RecognitionService(IVisionEngine engine, LedgerService ledger, LlmAssistant llm)
    {
        _pipeline = new RecognitionPipeline(engine);
        _ledger = ledger;
        _llm = llm;
    }

    public async Task<object> RecognizeAsync(Stream photo, bool useAi = true)
    {
        using var buffer = new MemoryStream();
        await photo.CopyToAsync(buffer);
        var bytes = buffer.ToArray();

        InvoiceData data;
        await _gate.WaitAsync();
        try
        {
            data = await Task.Run(() => _pipeline.Recognize(new MemoryStream(bytes)));
        }
        finally
        {
            _gate.Release();
        }
        if (data.SellerTaxId is { } tax) data.StoreName ??= _ledger.StoreNameOf(tax);

        var categories = _ledger.GetCategories().Where(c => !c.IsIncome).Select(c => c.Name).ToList();

        // 1. 影像辨識沒讀到的（沒有 QR Code、手寫字），請 AI 看照片補上
        LlmReading? reading = null;
        var aiFields = new List<string>();
        var ai = useAi && _llm.Enabled;
        if (ai && NeedsReading(data))
        {
            reading = await _llm.ReadInvoiceAsync(bytes, categories);
            if (reading is not null) aiFields = Merge(data, reading);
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
            engine = _pipeline.EngineName,
            found = data.HasValidNumber || data.TotalAmount is not null,
            invoice = Dto.Invoice(data, data.StoreName),
            aiFields,
            lines = lines.Select((l, i) => new { l.Name, l.Amount, l.Category, source = l.Source.ToString(), reason = reasons[i] }),
            needsUserChoice = lines.Any(l => l.Category is null),
            duplicate,
            fixedMatch,
            lottery = new { status = lottery.Status.ToString(), lottery.Message, prize = LotteryChecker.PrizeName(lottery.Prize), lottery.PrizeAmount },
        };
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
