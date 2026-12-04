using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

public sealed class SiteGrabberDialog : Form
{
    private readonly TextBox site = new TextBox();
    private readonly TextBox types = new TextBox();
    private readonly NumericUpDown depth = new NumericUpDown();
    private readonly CheckedListBox links = new CheckedListBox();
    private readonly Label status = new Label();
    private readonly Button scan = new Button();
    private readonly Button stop = new Button();
    private readonly Button add = new Button();
    private CancellationTokenSource cancellation;
    private bool closing;

    public IList<string> SelectedUrls { get; private set; }

    public SiteGrabberDialog(string initialUrl = null)
    {
        SelectedUrls = new List<string>();
        Text = "站点文件发现";
        ClientSize = new Size(680, 500);
        MinimumSize = new Size(560, 435);
        StartPosition = FormStartPosition.CenterParent;
        ShowInTaskbar = false;
        Font = new Font("Microsoft YaHei UI", 9F);
        AutoScaleMode = AutoScaleMode.Dpi;
        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, Padding = new Padding(14)
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 123));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 35));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 43));
        Controls.Add(layout);

        var fields = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 3 };
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 103));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (int row = 0; row < 3; row++) fields.RowStyles.Add(new RowStyle(SizeType.Percent, 100F / 3));
        ConfigureField(fields, site, "网页地址", 0);
        ConfigureField(fields, types, "文件扩展名", 1);
        ConfigureField(fields, depth, "子页层数", 2);
        depth.Maximum = 2;
        depth.Value = 1;
        depth.Width = 70;
        depth.Dock = DockStyle.None;
        depth.Anchor = AnchorStyles.Left;
        types.Text = SiteGrabber.DefaultTypes;
        site.Text = initialUrl ?? "";
        layout.Controls.Add(fields, 0, 0);
        status.Dock = DockStyle.Fill;
        status.TextAlign = ContentAlignment.MiddleLeft;
        status.Text = "扫描同站网页，勾选要添加的文件链接。";
        layout.Controls.Add(status, 0, 1);
        links.Dock = DockStyle.Fill;
        links.CheckOnClick = true;
        links.HorizontalScrollbar = true;
        links.IntegralHeight = false;
        layout.Controls.Add(links, 0, 2);

        var toolbar = new FlowLayoutPanel {
            Dock = DockStyle.Fill, WrapContents = false, Padding = new Padding(0, 5, 0, 0)
        };
        scan.Text = "开始扫描";
        scan.AutoSize = true;
        scan.Click += async (sender, args) => await Scan();
        stop.Text = "停止";
        stop.Enabled = false;
        stop.Click += (sender, args) => { if (cancellation != null) cancellation.Cancel(); };
        var selectAll = new Button { Text = "全选", AutoSize = true };
        selectAll.Click += (sender, args) =>
        {
            for (int i = 0; i < links.Items.Count; i++) links.SetItemChecked(i, true);
        };
        var clear = new Button { Text = "清除勾选", AutoSize = true };
        clear.Click += (sender, args) =>
        {
            for (int i = 0; i < links.Items.Count; i++) links.SetItemChecked(i, false);
        };
        add.Text = "加入下载队列";
        add.AutoSize = true;
        add.Enabled = false;
        add.Click += (sender, args) =>
        {
            if (links.CheckedItems.Count == 0) return;
            SelectedUrls = links.CheckedItems.Cast<string>().ToList();
            DialogResult = DialogResult.OK;
        };
        links.ItemCheck += (sender, args) =>
        {
            int count = links.CheckedItems.Count;
            if (args.NewValue == CheckState.Checked && args.CurrentValue != CheckState.Checked) count++;
            if (args.NewValue != CheckState.Checked && args.CurrentValue == CheckState.Checked) count--;
            add.Enabled = count > 0;
        };
        var close = new Button { Text = "关闭", DialogResult = DialogResult.Cancel, AutoSize = true };
        toolbar.Controls.AddRange(new Control[] { scan, stop, selectAll, clear, add, close });
        layout.Controls.Add(toolbar, 0, 3);
        AcceptButton = scan;
        CancelButton = close;
        FormClosing += (sender, args) =>
        {
            closing = true;
            if (cancellation != null) cancellation.Cancel();
        };
    }

    private static void ConfigureField(TableLayoutPanel panel, Control field, string caption, int row)
    {
        panel.Controls.Add(new Label { Dock = DockStyle.Fill, Text = caption, TextAlign = ContentAlignment.MiddleLeft }, 0, row);
        field.Dock = DockStyle.Fill;
        field.Margin = new Padding(3, 6, 3, 3);
        field.AccessibleName = caption;
        panel.Controls.Add(field, 1, row);
    }

    private async Task Scan()
    {
        if (cancellation != null) return;
        links.Items.Clear();
        add.Enabled = false;
        scan.Enabled = site.Enabled = types.Enabled = depth.Enabled = false;
        stop.Enabled = true;
        status.Text = "正在扫描…";
        var operation = new CancellationTokenSource();
        cancellation = operation;
        try
        {
            var report = new Progress<string>(message => { if (!closing) status.Text = message; });
            var result = await SiteGrabber.ScanAsync(site.Text, types.Text, (int)depth.Value, operation.Token, report);
            if (closing) return;
            foreach (string link in result.Files) links.Items.Add(link);
            var summary = operation.IsCancellationRequested ? "已停止扫描。" :
                result.Limited ? "已达到扫描范围上限。" : "扫描完成。";
            summary += String.Format("检查 {0} 页，找到 {1} 个链接。", result.PagesVisited, result.Files.Count);
            status.Text = result.FailedPages == result.PagesVisited && result.FirstError != null
                ? result.FirstError : summary;
        }
        catch (Exception error)
        {
            if (!closing) status.Text = error.Message;
        }
        finally
        {
            cancellation = null;
            operation.Dispose();
            if (!closing)
            {
                scan.Enabled = site.Enabled = types.Enabled = depth.Enabled = true;
                stop.Enabled = false;
            }
        }
    }
}
