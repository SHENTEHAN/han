using System.Text.RegularExpressions;
using System.Xml.Linq;
using InvoiceEye.Core.Models;

namespace InvoiceEye.Core.Lottery;

/// <summary>
/// 解析財政部稅務入口網的中獎號碼 RSS（https://invoice.etax.nat.gov.tw/invoice.xml）。
/// 每個 item 是一期，例如標題「115年 09~10月」、內容「特別獎：97606522 特獎：76160702 頭獎：02096005、28745017、76740352」。
/// RSS 沒有增開六獎，增開六獎仍由使用者手動補上。
/// </summary>
public static class WinningNumbersFeed
{
    public const string Url = "https://invoice.etax.nat.gov.tw/invoice.xml";

    /// <summary>財政部大約在開獎日下午 1 點多公布（RSS 時間約 05:00~06:00 GMT），14:00 開始抓。</summary>
    public static readonly TimeSpan PublishTime = TimeSpan.FromHours(14);

    /// <summary>台灣時間 now 時，最近一期「已經公布」的期別。</summary>
    public static InvoicePeriod LatestPublished(DateTime nowTaipei)
    {
        var p = InvoicePeriod.FromDate(DateOnly.FromDateTime(nowTaipei));
        while (PublishAt(p) > nowTaipei) p = Previous(p);
        return p;
    }

    /// <summary>台灣時間 now 之後，下一次開獎公布的時間。</summary>
    public static DateTime NextPublish(DateTime nowTaipei)
    {
        var p = LatestPublished(nowTaipei);
        return PublishAt(Next(p));
    }

    private static DateTime PublishAt(InvoicePeriod p) => p.DrawDate.ToDateTime(TimeOnly.MinValue) + PublishTime;
    private static InvoicePeriod Previous(InvoicePeriod p) => p.EndMonth == 2 ? new(p.RocYear - 1, 12) : new(p.RocYear, p.EndMonth - 2);
    private static InvoicePeriod Next(InvoicePeriod p) => p.EndMonth == 12 ? new(p.RocYear + 1, 2) : new(p.RocYear, p.EndMonth + 2);

    private static readonly Regex Title = new(@"(\d{2,3})\s*年\s*(\d{1,2})\s*[~～\-－至]\s*(\d{1,2})\s*月", RegexOptions.Compiled);
    private static readonly Regex Special = new(@"特別獎[：:]\s*(\d{8})", RegexOptions.Compiled);
    private static readonly Regex Grand = new(@"(?<!特別)特獎[：:]\s*(\d{8})", RegexOptions.Compiled);
    private static readonly Regex First = new(@"頭獎[：:]\s*([\d、,，\s]+)", RegexOptions.Compiled);
    private static readonly Regex EightDigits = new(@"\d{8}", RegexOptions.Compiled);

    /// <summary>解析 RSS；格式不對的期別會略過，不會丟例外。</summary>
    public static List<WinningNumbers> Parse(string xml)
    {
        var result = new List<WinningNumbers>();
        XDocument doc;
        try { doc = XDocument.Parse(xml); }
        catch (System.Xml.XmlException) { return result; }

        foreach (var item in doc.Descendants("item"))
        {
            var title = item.Element("title")?.Value ?? "";
            var desc = Regex.Replace(item.Element("description")?.Value ?? "", "<[^>]+>", " ");

            var t = Title.Match(title);
            if (!t.Success) continue;
            var endMonth = int.Parse(t.Groups[3].Value);
            var key = $"{int.Parse(t.Groups[1].Value):000}{endMonth:00}";
            if (!InvoicePeriod.TryParseKey(key, out var period)) continue;

            var special = Special.Match(desc);
            var grand = Grand.Match(desc);
            var first = First.Match(desc);
            if (!special.Success || !grand.Success || !first.Success) continue;
            var firsts = EightDigits.Matches(first.Groups[1].Value).Select(m => m.Value).ToList();
            if (firsts.Count == 0) continue;

            var w = new WinningNumbers(period, special.Groups[1].Value, grand.Groups[1].Value, firsts);
            if (!w.Validate().Any()) result.Add(w);
        }
        return result;
    }
}
