using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Anthropic;
using Anthropic.Models.Beta.Messages;

namespace InvoiceEye.Api;

/// <summary>要給 AI 看的照片（已轉成 base64）。</summary>
public sealed record LlmImage(string Base64, string MimeType);

/// <summary>
/// 送一次請求給 AI，要求它照 JSON Schema 回答。
/// 失敗（沒額度、連線錯誤、拒答、沒回完）一律回傳 null，由呼叫端改走一般流程。
/// </summary>
public interface ILlmProvider
{
    /// <summary>顯示用的名稱，例如「Gemini（gemini-3.5-flash-lite）」。</summary>
    string Name { get; }

    Task<JsonElement?> AskJsonAsync(string system, string prompt, LlmImage? image, JsonObject schema, CancellationToken ct);
}

/// <summary>
/// Google Gemini API（Interactions API）。免費方案不用信用卡，
/// 金鑰在 Google AI Studio 建立，放在環境變數 GEMINI_API_KEY。
/// 注意：免費方案的內容可能被 Google 用來改進產品（見 AI Studio 的定價說明）。
/// </summary>
public sealed class GeminiProvider : ILlmProvider, IDisposable
{
    private const string Endpoint = "https://generativelanguage.googleapis.com/v1beta/interactions";
    private readonly HttpClient _http;
    private readonly string _model;
    private readonly string _thinking;
    private readonly ILogger _log;

    public GeminiProvider(string apiKey, string model, string thinkingLevel, ILogger log)
    {
        _model = model;
        _thinking = thinkingLevel;
        _log = log;
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };
        _http.DefaultRequestHeaders.Add("x-goog-api-key", apiKey);
        _http.DefaultRequestHeaders.Add("Api-Revision", "2026-05-20");
        _http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    }

    public string Name => $"Gemini（{_model}）";

    public async Task<JsonElement?> AskJsonAsync(string system, string prompt, LlmImage? image, JsonObject schema, CancellationToken ct)
    {
        var input = new JsonArray { new JsonObject { ["type"] = "text", ["text"] = prompt } };
        if (image is not null)
            input.Add(new JsonObject { ["type"] = "image", ["data"] = image.Base64, ["mime_type"] = image.MimeType });

        var body = new JsonObject
        {
            ["model"] = _model,
            ["system_instruction"] = system,
            ["input"] = input,
            ["response_format"] = new JsonObject
            {
                ["type"] = "text",
                ["mime_type"] = "application/json",
                ["schema"] = WithoutUnsupported(schema.DeepClone()),
            },
            // max_output_tokens 包含思考用掉的 token，留寬一點
            ["generation_config"] = new JsonObject { ["thinking_level"] = _thinking, ["max_output_tokens"] = 4096 },
        };

        try
        {
            using var content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
            using var res = await _http.PostAsync(Endpoint, content, ct);
            var text = await res.Content.ReadAsStringAsync(ct);
            if (!res.IsSuccessStatusCode)
            {
                if (res.StatusCode == HttpStatusCode.TooManyRequests)
                    _log.LogWarning("Gemini 免費額度用完或請求太頻繁（429），這次改由使用者手動填寫");
                else
                    _log.LogWarning("Gemini 回應錯誤 {Status}：{Body}", (int)res.StatusCode, Truncate(text));
                return null;
            }

            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            var status = root.TryGetProperty("status", out var s) ? s.GetString() : null;
            if (status != "completed")
            {
                _log.LogWarning("Gemini 沒有完成回答（status = {Status}）：{Body}", status, Truncate(text));
                return null;
            }

            // 答案在 steps 裡 type = "model_output" 的 content 文字
            var output = new StringBuilder();
            if (root.TryGetProperty("steps", out var steps) && steps.ValueKind == JsonValueKind.Array)
                foreach (var step in steps.EnumerateArray())
                    if (step.TryGetProperty("type", out var t) && t.GetString() == "model_output" &&
                        step.TryGetProperty("content", out var parts) && parts.ValueKind == JsonValueKind.Array)
                        foreach (var part in parts.EnumerateArray())
                            if (part.TryGetProperty("text", out var pt) && pt.ValueKind == JsonValueKind.String)
                                output.Append(pt.GetString());

            using var answer = JsonDocument.Parse(output.ToString());
            return answer.RootElement.Clone();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Gemini 判讀失敗，改用一般流程");
            return null;
        }
    }

    /// <summary>Gemini 只支援 JSON Schema 的一部分；拿掉 additionalProperties，避免被拒。</summary>
    private static JsonNode? WithoutUnsupported(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject o:
                o.Remove("additionalProperties");
                foreach (var (_, v) in o.ToList()) WithoutUnsupported(v);
                break;
            case JsonArray a:
                foreach (var v in a) WithoutUnsupported(v);
                break;
        }
        return node;
    }

    private static string Truncate(string s) => s.Length > 500 ? s[..500] + "…" : s;

    public void Dispose() => _http.Dispose();
}

/// <summary>Anthropic Claude（付費）。金鑰放在環境變數 ANTHROPIC_API_KEY。</summary>
public sealed class ClaudeProvider : ILlmProvider
{
    private readonly AnthropicClient _client;
    private readonly string _model;
    private readonly ILogger _log;

    public ClaudeProvider(string apiKey, string model, ILogger log)
    {
        _client = new AnthropicClient { ApiKey = apiKey, Timeout = TimeSpan.FromSeconds(60), MaxRetries = 1 };
        _model = model;
        _log = log;
    }

    public string Name => $"Claude（{_model}）";

    public async Task<JsonElement?> AskJsonAsync(string system, string prompt, LlmImage? image, JsonObject schema, CancellationToken ct)
    {
        var content = new List<BetaContentBlockParam>();
        if (image is not null)
            content.Add(new BetaImageBlockParam
            {
                Source = new BetaBase64ImageSource
                {
                    Data = image.Base64,
                    MediaType = image.MimeType switch
                    {
                        "image/png" => MediaType.ImagePng,
                        "image/gif" => MediaType.ImageGif,
                        "image/webp" => MediaType.ImageWebP,
                        _ => MediaType.ImageJpeg,
                    },
                },
            });
        content.Add(new BetaTextBlockParam { Text = prompt });

        try
        {
            var response = await _client.Beta.Messages.Create(new MessageCreateParams
            {
                Model = _model,
                MaxTokens = 4096,
                System = system,
                // 讀發票、挑分類不需要深入推理，low 比較快也比較便宜
                OutputConfig = new BetaOutputConfig
                {
                    Effort = Effort.Low,
                    Format = new BetaJsonOutputFormat { Schema = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(schema.ToJsonString())! },
                },
                // 被安全機制拒答時，由伺服器自動改用合適的備援模型
                Betas = ["server-side-fallback-2026-07-01"],
                Fallbacks = new Default(),
                Messages = [new BetaUserMessageParam { Content = content }],
            }, ct);

            if (response.StopReason != "end_turn")
            {
                _log.LogWarning("Claude 沒有完成回答（stop_reason = {Reason}）", response.StopReason);
                return null;
            }
            var text = string.Concat(response.Content.Select(b => b.TryPickText(out var t) ? t.Text : ""));
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.Clone();
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            _log.LogWarning(ex, "Claude 判讀失敗，改用一般流程");
            return null;
        }
    }
}
