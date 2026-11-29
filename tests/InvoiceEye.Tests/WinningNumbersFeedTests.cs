using InvoiceEye.Core.Lottery;

namespace InvoiceEye.Tests;

public class WinningNumbersFeedTests
{
    // 財政部 invoice.xml 的實際格式（取自 2026-11-30 的內容，節錄兩期）
    private const string Sample = """
        <?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0">
          <channel>
            <title><![CDATA[統一發票中獎號碼]]></title>
            <item>
              <title><![CDATA[115年 09~10月]]></title>
              <link><![CDATA[https://www.etax.nat.gov.tw/etw-main/ETW183W2_11509]]></link>
              <pubDate>Wed, 25 Nov 2026 06:00:09 GMT</pubDate>
              <description><![CDATA[<p>特別獎：97606522</p><p>特獎：76160702</p><p>頭獎：02096005、28745017、76740352</p>]]></description>
            </item>
            <item>
              <title><![CDATA[114年 11~12月]]></title>
              <description><![CDATA[<p>特別獎：97023797</p><p>特獎：00507588</p><p>頭獎：92377231、05232592、78125249</p>]]></description>
            </item>
            <item>
              <title><![CDATA[格式壞掉的一期]]></title>
              <description><![CDATA[<p>特別獎：123</p>]]></description>
            </item>
          </channel>
        </rss>
        """;

    [Fact]
    public void Parses_periods_and_prize_numbers()
    {
        var list = WinningNumbersFeed.Parse(Sample);

        Assert.Equal(2, list.Count);
        var latest = list[0];
        Assert.Equal("11510", latest.Period.Key); // 9~10 月 → 末月 10
        Assert.Equal("97606522", latest.Special);
        Assert.Equal("76160702", latest.Grand);
        Assert.Equal(new[] { "02096005", "28745017", "76740352" }, latest.First);
        Assert.Equal("11412", list[1].Period.Key);
        Assert.Equal("00507588", list[1].Grand); // 開頭的 0 要保留
    }

    [Theory]
    // 開獎日下午 2 點前，最新公布的還是上一期；2 點後就是這一期
    [InlineData("2026-11-25 13:59", "11508", "2026-11-25 14:00")]
    [InlineData("2026-11-25 14:00", "11510", "2027-01-25 14:00")]
    [InlineData("2026-11-30 03:00", "11510", "2027-01-25 14:00")]
    // 跨年：115 年 11-12 月在 116 年 1 月 25 日開獎
    [InlineData("2027-01-25 15:00", "11512", "2027-03-25 14:00")]
    [InlineData("2027-01-10 09:00", "11510", "2027-01-25 14:00")]
    public void Schedules_fetch_on_draw_day(string now, string latestKey, string next)
    {
        var t = DateTime.Parse(now, System.Globalization.CultureInfo.InvariantCulture);
        Assert.Equal(latestKey, WinningNumbersFeed.LatestPublished(t).Key);
        Assert.Equal(DateTime.Parse(next, System.Globalization.CultureInfo.InvariantCulture), WinningNumbersFeed.NextPublish(t));
    }

    [Fact]
    public void Bad_xml_returns_empty_list()
    {
        Assert.Empty(WinningNumbersFeed.Parse("<html>維護中</html"));
        Assert.Empty(WinningNumbersFeed.Parse(""));
    }
}
