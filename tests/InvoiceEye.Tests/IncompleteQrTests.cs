using InvoiceEye.Core.Classification;
using InvoiceEye.Core.Models;
using InvoiceEye.Core.Parsing;

namespace InvoiceEye.Tests;

public class IncompleteQrTests
{
    // 115/11/22 開立、未稅 81 (0x51)、含稅 85 (0x55)、賣方 12345678（同 ParsingTests）
    private const string Header = "AB12345678" + "1151122" + "1234" + "00000051" + "00000055" + "00000000" + "12345678" + "ABCDEFGHIJKLMNOPQRSTUVWX";
    private const string Left = Header + ":**********:2:3:1:茶葉蛋:1:10:御飯糰:1:35"; // 左邊 2 筆，總共 3 筆

    private sealed class NoRules : IUserRuleStore
    {
        public string? CategoryForStore(string sellerTaxId) => null;
        public string? CategoryForItem(string itemName) => null;
    }

    [Fact]
    public void Missing_right_qr_marks_items_incomplete()
    {
        var d = EInvoiceQrParser.Parse(Left, null)!;

        Assert.True(d.ItemsIncomplete);
        Assert.Equal(2, d.Items.Count);
        Assert.Contains(d.Warnings, w => w.Contains("2 / 3"));
        Assert.Equal(85m, d.TotalAmount); // 總金額還是對的
    }

    [Fact]
    public void Both_qr_codes_are_complete()
    {
        var d = EInvoiceQrParser.Parse(Left, "**鮮奶:1:40")!;
        Assert.False(d.ItemsIncomplete);
        Assert.Equal(3, d.Items.Count);
    }

    [Fact]
    public void All_items_in_left_qr_is_complete_without_right()
    {
        var d = EInvoiceQrParser.Parse(Header + ":**********:3:3:1:茶葉蛋:1:10:御飯糰:1:35:鮮奶:1:40", null)!;
        Assert.False(d.ItemsIncomplete);
    }

    [Fact]
    public void Unread_amount_becomes_its_own_line()
    {
        var d = EInvoiceQrParser.Parse(Left, null)!;
        var lines = new CategoryClassifier(new NoRules()).Classify(d).Lines;

        var unread = Assert.Single(lines, l => l.Name == CategoryClassifier.UnreadItems);
        Assert.Equal(40m, unread.Amount);                 // 85 - 10 - 35
        Assert.Equal(10m, lines.Single(l => l.Name == "茶葉蛋").Amount); // 沒有被併到其他品項
        Assert.Equal(85m, lines.Sum(l => l.Amount));
    }
}
