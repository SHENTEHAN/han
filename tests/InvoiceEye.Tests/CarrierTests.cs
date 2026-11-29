using InvoiceEye.Core.Data;
using InvoiceEye.Core.Services;

namespace InvoiceEye.Tests;

public class CarrierTests
{
    private static LedgerService NewLedger() => new(Db.InMemory(Guid.NewGuid().ToString("N")));

    [Theory]
    [InlineData("/AB12C+3", true)]
    [InlineData("/1234567", true)]
    [InlineData("/A.B-C+D", true)]
    [InlineData("AB12C+3", false)]   // 少了開頭的 /
    [InlineData("/AB12C+", false)]   // 只有 6 碼
    [InlineData("/ab12c+3", false)]  // 小寫（儲存時會先轉大寫）
    [InlineData("/AB12C*3", false)]  // * 是條碼起訖符號，不能出現
    public void Validates_mobile_barcode_format(string code, bool valid) =>
        Assert.Equal(valid, LedgerService.IsValidCarrier(code));

    [Fact]
    public void Saves_uppercased_and_clears()
    {
        var ledger = NewLedger();
        Assert.Null(ledger.GetCarrier());

        ledger.SetCarrier(" /ab12c+3 ");
        Assert.Equal("/AB12C+3", ledger.GetCarrier());

        ledger.SetCarrier("");
        Assert.Null(ledger.GetCarrier());
    }

    [Fact]
    public void Rejects_bad_format_and_keeps_old_value()
    {
        var ledger = NewLedger();
        ledger.SetCarrier("/AB12C+3");
        Assert.Throws<ArgumentException>(() => ledger.SetCarrier("12345"));
        Assert.Equal("/AB12C+3", ledger.GetCarrier());
    }
}
