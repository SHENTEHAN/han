using System.Text.Json;
using System.Text.Json.Nodes;
using SkiaSharp;

namespace InvoiceEye.Api;

/// <summary>AI 看照片讀出來的發票資料（讀不到的欄位是 null）。</summary>
public sealed record LlmReading(
    string? InvoiceType, string? Number, DateOnly? Date, decimal? Total,
    string? StoreName, string? SellerTaxId, string? Category, string? Reason);

/// <summary>AI 對一行品項（或整張發票）推測的分類。</summary>
public sealed record LlmCategory(int Index, string Category, string Reason);

/// <summary>
/// 用 AI 補足影像辨識做不到的部分：
/// 1. 沒有 QR Code 的收銀機發票、手開發票（手寫字）→ 看照片讀號碼、日期、金額、店名
/// 2. 規則判斷不出分類 → 依店家名稱、統編、品名推測分類（只會從現有分類裡選）
///
/// 設定（appsettings.json 的 Llm 區段）：
///   Llm:Provider = "Gemini"（預設，免費方案，金鑰放環境變數 GEMINI_API_KEY）
///                | "Claude"（付費，金鑰放環境變數 ANTHROPIC_API_KEY）
///   Llm:Enabled  = false 可以整個關掉
/// 沒有金鑰或呼叫失敗時，一律回傳 null，App 照原本流程讓使用者手動填。
/// </summary>
public sealed class LlmAssistant
{
    private readonly ILlmProvider? _provider;
    private readonly ILogger<LlmAssistant> _log;

    public LlmAssistant(IConfiguration config, ILogger<LlmAssistant> log)
    {
        _log = log;
        if (string.Equals(config["Llm:Enabled"], "false", StringComparison.OrdinalIgnoreCase))
        {
            log.LogInformation("AI 判讀已關閉（Llm:Enabled = false）");
            return;
        }

        var provider = config["Llm:Provider"] ?? "Gemini";
        if (provider.Equals("Claude", StringComparison.OrdinalIgnoreCase))
        {
            var key = Key(config["Llm:Claude:ApiKey"], "ANTHROPIC_API_KEY");
            if (key is not null) _provider = new ClaudeProvider(key, config["Llm:Claude:Model"] ?? "claude-opus-5-5", log);
            else log.LogWarning("Llm:Provider 是 Claude，但沒有設定 ANTHROPIC_API_KEY，AI 判讀不會啟用");
        }
        else
        {
            var key = Key(config["Llm:Gemini:ApiKey"], "GEMINI_API_KEY");
            if (key is not null)
                _provider = new GeminiProvider(key, config["Llm:Gemini:Model"] ?? "gemini-3.5-flash-lite",
                    config["Llm:Gemini:ThinkingLevel"] ?? "low", log);
            else log.LogWarning("沒有設定 GEMINI_API_KEY，AI 判讀（手寫發票、分類推測）不會啟用");
        }
        if (_provider is not null) log.LogInformation("AI 判讀已啟用：{Provider}", _provider.Name);
    }

    private static string? Key(string? fromConfig, string envName)
    {
        var key = string.IsNullOrWhiteSpace(fromConfig) ? Environment.GetEnvironmentVariable(envName) : fromConfig;
        return string.IsNullOrWhiteSpace(key) ? null : key.Trim();
    }

    public bool Enabled => _provider is not null;
    public string? ProviderName => _provider?.Name;

    private const string ReadSystem =
        "你在幫台灣的記帳 App 讀發票照片。照片可能是收銀機發票、手開發票（二聯式／三聯式，金額和品名常是手寫）、" +
        "或電子發票證明聯。請只填你在照片上看得到的資料，看不清楚或沒有的欄位一律填 null，不要猜測或編造。\n" +
        "- number：發票號碼，2 個英文字母 + 8 位數字（通常是紅色預印），例如 AB12345678\n" +
        "- date：開立日期，轉成西元 yyyy-MM-dd（民國年 + 1911）\n" +
        "- total：總計金額（新台幣，整數）\n" +
        "- storeName：店家或公司名稱；sellerTaxId：賣方統一編號（8 位數字）\n" +
        "- category：依店名、品名判斷這筆消費最適合的分類，只能從清單裡選；真的判斷不出來就選「其他」\n" +
        "- reason：用一句繁體中文說明分類的依據，例如「全家是便利商店，品項是飲料」";

    private const string ClassifySystem =
        "你在幫台灣的記帳 App 判斷消費分類。依店家名稱、統一編號、品名，替每一行挑一個最適合的分類，只能從清單裡選。" +
        "店名或品名看得出行業就照行業判斷（例如便利商店的食物飲料是餐飲、加油站是交通、藥局是醫療）。" +
        "統編本身不代表任何行業，只有你確定是哪家公司時才拿來判斷。真的判斷不出來就選「其他」。" +
        "reason 用一句繁體中文說明依據。";

    /// <summary>看照片讀發票。照片格式不支援或太大時，會先縮小轉成 JPEG。</summary>
    public async Task<LlmReading?> ReadInvoiceAsync(byte[] photo, IReadOnlyList<string> categories, CancellationToken ct = default)
    {
        if (_provider is null) return null;
        var image = PrepareImage(photo);
        if (image is null) return null;

        var schema = new JsonObject
        {
            ["type"] = "object",
            ["additionalProperties"] = false,
            ["required"] = Arr("invoiceType", "number", "date", "total", "storeName", "sellerTaxId", "category", "reason"),
            ["properties"] = new JsonObject
            {
                ["invoiceType"] = new JsonObject { ["type"] = "string", ["enum"] = Arr("EInvoice", "CashRegister", "Handwritten", "Unknown") },
                ["number"] = Nullable("string"),
                ["date"] = Nullable("string"),
                ["total"] = Nullable("number"),
                ["storeName"] = Nullable("string"),
                ["sellerTaxId"] = Nullable("string"),
                ["category"] = new JsonObject { ["type"] = "string", ["enum"] = Arr(categories.ToArray()) },
                ["reason"] = new JsonObject { ["type"] = "string" },
            },
        };

        var json = await _provider.AskJsonAsync(ReadSystem, $"分類清單：{string.Join("、", categories)}\n請讀這張發票。", image, schema, ct);
        if (json is not { } r || r.ValueKind != JsonValueKind.Object) return null;

        return new LlmReading(
            Str(r, "invoiceType"), Str(r, "number"),
            DateOnly.TryParse(Str(r, "date"), out var d) ? d : null,
            r.TryGetProperty("total", out var t) && t.ValueKind == JsonValueKind.Number ? t.GetDecimal() : null,
            Str(r, "storeName"), Str(r, "sellerTaxId"),
            Str(r, "category") is { } c && categories.Contains(c) ? c : null,
            Str(r, "reason"));
    }

    /// <summary>依店家與品名推測每一行的分類。lines 是要判斷的品名（傳統發票只有一行「整張發票」）。</summary>
    public async Task<IReadOnlyList<LlmCategory>?> ClassifyAsync(
        string? storeName, string? sellerTaxId, IReadOnlyList<string> lines, IReadOnlyList<string> categories, CancellationToken ct = default)
    {
        if (_provider is null || lines.Count == 0) return null;
        if (storeName is null && sellerTaxId is null && lines.All(l => l == "整張發票")) return null; // 沒有任何線索

        var schema = new JsonObject
        {
            ["type"] = "object",
            ["additionalProperties"] = false,
            ["required"] = Arr("lines"),
            ["properties"] = new JsonObject
            {
                ["lines"] = new JsonObject
                {
                    ["type"] = "array",
                    ["items"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["additionalProperties"] = false,
                        ["required"] = Arr("index", "category", "reason"),
                        ["properties"] = new JsonObject
                        {
                            ["index"] = new JsonObject { ["type"] = "integer" },
                            ["category"] = new JsonObject { ["type"] = "string", ["enum"] = Arr(categories.ToArray()) },
                            ["reason"] = new JsonObject { ["type"] = "string" },
                        },
                    },
                },
            },
        };

        var prompt = $"""
            分類清單：{string.Join("、", categories)}
            店家名稱：{storeName ?? "（不知道）"}
            賣方統編：{sellerTaxId ?? "（不知道）"}
            要分類的品項（index: 品名）：
            {string.Join("\n", lines.Select((l, i) => $"{i}: {l}"))}
            """;
        var json = await _provider.AskJsonAsync(ClassifySystem, prompt, null, schema, ct);
        if (json is not { } r || r.ValueKind != JsonValueKind.Object ||
            !r.TryGetProperty("lines", out var arr) || arr.ValueKind != JsonValueKind.Array) return null;

        var result = new List<LlmCategory>();
        foreach (var e in arr.EnumerateArray())
        {
            if (e.ValueKind == JsonValueKind.Object &&
                e.TryGetProperty("index", out var i) && i.ValueKind == JsonValueKind.Number && i.TryGetInt32(out var idx) &&
                idx >= 0 && idx < lines.Count && result.All(x => x.Index != idx) &&
                Str(e, "category") is { } cat && categories.Contains(cat))
                result.Add(new LlmCategory(idx, cat, Str(e, "reason") ?? ""));
        }
        return result;
    }

    private static JsonArray Arr(params string[] values) => new(values.Select(v => (JsonNode?)JsonValue.Create(v)).ToArray());
    private static JsonObject Nullable(string type) => new() { ["type"] = Arr(type, "null") };

    private static string? Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(v.GetString()) ? v.GetString()!.Trim() : null;

    /// <summary>JPEG／PNG／WebP／GIF 且不太大就直接送；其他格式（例如 HEIC）或太大的，縮到長邊 1600 轉 JPEG。</summary>
    private LlmImage? PrepareImage(byte[] photo)
    {
        string? type = photo switch
        {
            [0xFF, 0xD8, 0xFF, ..] => "image/jpeg",
            [0x89, 0x50, 0x4E, 0x47, ..] => "image/png",
            [0x47, 0x49, 0x46, ..] => "image/gif",
            [0x52, 0x49, 0x46, 0x46, _, _, _, _, 0x57, 0x45, 0x42, 0x50, ..] => "image/webp",
            _ => null,
        };
        if (type is not null && photo.Length <= 3_500_000) return new LlmImage(Convert.ToBase64String(photo), type);

        try
        {
            using var bmp = SKBitmap.Decode(photo);
            if (bmp is null) return null;
            var scale = Math.Min(1f, 1600f / Math.Max(bmp.Width, bmp.Height));
            using var resized = scale < 1f
                ? bmp.Resize(new SKImageInfo((int)(bmp.Width * scale), (int)(bmp.Height * scale)), new SKSamplingOptions(SKFilterMode.Linear))
                : bmp.Copy();
            using var img = SKImage.FromBitmap(resized);
            using var jpg = img.Encode(SKEncodedImageFormat.Jpeg, 85);
            return new LlmImage(Convert.ToBase64String(jpg.ToArray()), "image/jpeg");
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "照片無法轉成 AI 可讀的格式");
            return null;
        }
    }
}
