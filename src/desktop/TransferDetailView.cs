using System;
using System.Drawing;
using System.Globalization;
using System.Linq;
using System.Windows.Forms;

public sealed class TransferDetailView : UserControl
{
    private static readonly Color Ink = Color.FromArgb(20, 42, 61);
    private static readonly Color Muted = Color.FromArgb(68, 91, 106);
    private static readonly Color Accent = Color.FromArgb(12, 113, 99);
    private static readonly Color Canvas = Color.FromArgb(237, 246, 246);
    private static readonly Color Pending = Color.FromArgb(221, 229, 243);
    private readonly Font valueFont = new Font("Microsoft YaHei UI", 13, FontStyle.Bold);
    private readonly Font sectionFont = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold);
    private readonly Label name = TextLabel(Ink);
    private readonly Label state = TextLabel(Muted);
    private readonly Label speed = TextLabel(Accent);
    private readonly Label size = TextLabel(Ink);
    private readonly Label remaining = TextLabel(Ink);
    private readonly Label connections = TextLabel(Ink);
    private readonly Label progress = TextLabel(Muted);
    private readonly Label pieceInfo = TextLabel(Muted);
    private readonly Label pieceLegend = TextLabel(Muted);
    private readonly Label connectionRates = TextLabel(Muted);
    private readonly OverallProgress progressBar = new OverallProgress();
    private readonly PieceBar pieceBar = new PieceBar();
    private readonly ToolTip tips = new ToolTip();
    private string lastBitfield;
    private int lastPieceCount = -1;
    private CompletedPieces pieces;

    public TransferDetailView()
    {
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        BackColor = Color.White;
        ForeColor = Ink;
        Padding = new Padding(20, 10, 20, 12);
        Dock = DockStyle.Fill;
        DoubleBuffered = true;

        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 5, ColumnCount = 1, Margin = new Padding(0) };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 55));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 72));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 46));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 95));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        Controls.Add(layout);

        var header = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 1, Margin = new Padding(0, 0, 0, 5) };
        header.RowStyles.Add(new RowStyle(SizeType.Percent, 58));
        header.RowStyles.Add(new RowStyle(SizeType.Percent, 42));
        name.Font = valueFont;
        header.Controls.Add(name, 0, 0);
        header.Controls.Add(state, 0, 1);
        layout.Controls.Add(header, 0, 0);

        var metrics = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 1, ColumnCount = 4, Margin = new Padding(0) };
        metrics.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        metrics.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 24));
        metrics.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 34));
        metrics.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 23));
        metrics.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 19));
        metrics.Controls.Add(Metric("实时下载速度", speed), 0, 0);
        metrics.Controls.Add(Metric("已下载 / 总大小", size), 1, 0);
        metrics.Controls.Add(Metric("预计剩余时间", remaining), 2, 0);
        metrics.Controls.Add(Metric("当前连接", connections), 3, 0);
        layout.Controls.Add(metrics, 0, 1);

        var overall = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 2, ColumnCount = 2, Margin = new Padding(0, 4, 0, 0) };
        overall.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        overall.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 91));
        overall.RowStyles.Add(new RowStyle(SizeType.Absolute, 24));
        overall.RowStyles.Add(new RowStyle(SizeType.Absolute, 14));
        var overallHeading = TextLabel(Ink);
        overallHeading.Text = "总体进度";
        overallHeading.Font = sectionFont;
        overall.Controls.Add(overallHeading, 0, 0);
        progress.TextAlign = ContentAlignment.MiddleRight;
        overall.Controls.Add(progress, 1, 0);
        progressBar.AccessibleName = "总体进度";
        overall.Controls.Add(progressBar, 0, 1);
        overall.SetColumnSpan(progressBar, 2);
        layout.Controls.Add(overall, 0, 2);

        var chunkLayout = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 3, ColumnCount = 1, Margin = new Padding(0, 5, 0, 0) };
        chunkLayout.RowStyles.Add(new RowStyle(SizeType.Absolute, 27));
        chunkLayout.RowStyles.Add(new RowStyle(SizeType.Absolute, 31));
        chunkLayout.RowStyles.Add(new RowStyle(SizeType.Absolute, 26));
        var chunkHeader = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 1, ColumnCount = 2, Margin = new Padding(0) };
        chunkHeader.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 107));
        chunkHeader.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        chunkHeader.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        var chunkHeading = TextLabel(Ink);
        chunkHeading.Text = "分块进度";
        chunkHeading.Font = sectionFont;
        chunkHeader.Controls.Add(chunkHeading, 0, 0);
        pieceInfo.TextAlign = ContentAlignment.MiddleRight;
        chunkHeader.Controls.Add(pieceInfo, 1, 0);
        chunkLayout.Controls.Add(chunkHeader, 0, 0);
        pieceBar.AccessibleName = "按文件顺序排列的分块图";
        chunkLayout.Controls.Add(pieceBar, 0, 1);
        chunkLayout.Controls.Add(pieceLegend, 0, 2);
        layout.Controls.Add(chunkLayout, 0, 3);

        connectionRates.TextAlign = ContentAlignment.TopLeft;
        connectionRates.Padding = new Padding(0, 7, 0, 0);
        layout.Controls.Add(connectionRates, 0, 4);
        UpdateTask(null, null);
    }

    public void UpdateTask(MagnetTask task, TransferDetails details)
    {
        bool selected = task != null;
        name.Text = selected ? task.Name : "选择一条下载任务";
        SetTip(name, selected ? task.Name : "");
        state.ForeColor = selected && task.State == "error" ? Color.FromArgb(158, 39, 51) : Muted;
        state.Text = selected ? TransferDisplay.State(task) : "";
        if (selected && !String.IsNullOrEmpty(task.Error)) state.Text += " · " + task.Error;
        SetTip(state, selected && !String.IsNullOrEmpty(task.Error) ? task.Error : "");
        speed.Text = selected ? TransferDisplay.Speed(task.State == "active" ? task.DownloadRate : 0) : "—";
        size.Text = selected ? TransferDisplay.Bytes(task.CompletedBytes) + " / " +
            (task.TotalBytes > 0 || task.State == "complete" ? TransferDisplay.Bytes(task.TotalBytes) : "未知") : "—";
        remaining.Text = selected ? TransferDisplay.Eta(task) : "—";
        connections.Text = selected ? task.Connections.ToString("N0", CultureInfo.CurrentCulture) +
            (task.Protocol == "BT" ? " 个节点" : " 条") : "—";
        double? ratio = selected ? Ratio(task) : null;
        progress.Text = ratio.HasValue ? ratio.Value.ToString("P1", CultureInfo.CurrentCulture) : "—";
        progressBar.SetRatio(ratio);
        progressBar.AccessibleDescription = progress.Text;

        var live = selected && details != null && String.Equals(task.Id, details.Id, StringComparison.OrdinalIgnoreCase)
            ? details : null;
        int count = live == null ? 0 : live.PieceCount;
        string bitfield = live == null ? null : live.Bitfield;
        if (count != lastPieceCount || !String.Equals(bitfield, lastBitfield, StringComparison.Ordinal))
        {
            pieces = CompletedPieces.Parse(bitfield, count);
            lastPieceCount = count;
            lastBitfield = bitfield;
        }
        pieceBar.SetPieces(pieces);
        pieceInfo.Text = PieceSummary(live, pieces);
        pieceLegend.Text = pieces != null ? "按文件顺序排列　　蓝色已完成　浅色未完成" : PieceUnavailable(task);
        pieceBar.AccessibleDescription = pieceInfo.Text + " " + pieceLegend.Text;
        SetTip(pieceBar, pieces != null ? "每块按文件顺序排列。分块较多时，颜色深浅表示该区间内完成的分块占比。" : pieceLegend.Text);
        ShowConnectionRates(live, task);
    }

    private void ShowConnectionRates(TransferDetails details, MagnetTask task)
    {
        var rows = task == null || task.State != "active" || details == null || details.Connections == null ? null : details.Connections
            .Where(entry => entry != null && !String.IsNullOrWhiteSpace(entry.Label)).ToList();
        if (rows == null || rows.Count == 0)
        {
            connectionRates.Text = "";
            SetTip(connectionRates, "");
            return;
        }
        string caption = task.Protocol == "BT" ? "节点速度　" : "单连接速度　";
        var rates = rows.Select(row => row.Label + "  " + TransferDisplay.Speed(row.DownloadRate)).ToArray();
        connectionRates.Text = caption + String.Join("　·　", rates.Take(3)) + (rates.Length > 3 ? "　…" : "");
        SetTip(connectionRates, String.Join(Environment.NewLine, rates.Take(16)));
    }

    private void SetTip(Control control, string text)
    {
        if (!String.Equals(tips.GetToolTip(control), text, StringComparison.Ordinal)) tips.SetToolTip(control, text);
    }

    private static string PieceSummary(TransferDetails live, CompletedPieces available)
    {
        if (live == null || live.PieceCount <= 0) return "";
        string counts = available == null ? live.PieceCount.ToString("N0") + " 块，完成数未知" :
            available.Completed.ToString("N0") + " / " + live.PieceCount.ToString("N0") + " 块";
        return live.PieceLength <= 0 ? counts : counts + "  ·  标准块 " + TransferDisplay.Bytes(live.PieceLength);
    }

    private static string PieceUnavailable(MagnetTask task)
    {
        if (task == null) return "选择任务后查看按文件顺序排列的分块。";
        if (task.State == "complete") return "本条完成记录未提供分块明细。";
        if (task.State == "error") return "本次任务未提供分块明细。";
        if (task.State == "waiting") return "任务启动后可显示引擎提供的分块明细。";
        return "引擎暂未提供分块明细。";
    }

    private Control Metric(string label, Label value)
    {
        var card = new TableLayoutPanel {
            Dock = DockStyle.Fill, BackColor = Canvas, Padding = new Padding(10, 3, 9, 5),
            Margin = new Padding(0, 0, 7, 5), RowCount = 2, ColumnCount = 1
        };
        card.RowStyles.Add(new RowStyle(SizeType.Percent, 43));
        card.RowStyles.Add(new RowStyle(SizeType.Percent, 57));
        var caption = TextLabel(Muted);
        caption.Text = label;
        value.Font = valueFont;
        value.AccessibleName = label;
        card.Controls.Add(caption, 0, 0);
        card.Controls.Add(value, 0, 1);
        return card;
    }

    private static Label TextLabel(Color color)
    {
        return new Label {
            Dock = DockStyle.Fill, Margin = new Padding(0), TextAlign = ContentAlignment.MiddleLeft,
            ForeColor = color, AutoEllipsis = true
        };
    }

    private static double? Ratio(MagnetTask task)
    {
        if (task.State == "complete") return 1;
        if (task.TotalBytes <= 0) return null;
        return Math.Min(1, Math.Max(0, (double)task.CompletedBytes / task.TotalBytes));
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            tips.Dispose();
            valueFont.Dispose();
            sectionFont.Dispose();
        }
        base.Dispose(disposing);
    }

    private sealed class OverallProgress : Control
    {
        private double? ratio;

        public OverallProgress()
        {
            Dock = DockStyle.Fill;
            Margin = new Padding(0, 2, 0, 1);
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        public void SetRatio(double? value)
        {
            if (ratio == value) return;
            ratio = value;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs args)
        {
            base.OnPaint(args);
            using (var fill = new SolidBrush(Pending)) args.Graphics.FillRectangle(fill, ClientRectangle);
            if (!ratio.HasValue) return;
            int width = (int)Math.Round(ClientSize.Width * ratio.Value);
            using (var fill = new SolidBrush(Accent)) args.Graphics.FillRectangle(fill, 0, 0, width, ClientSize.Height);
        }
    }

    private sealed class PieceBar : Control
    {
        private CompletedPieces pieces;

        public PieceBar()
        {
            Dock = DockStyle.Fill;
            Margin = new Padding(0, 3, 0, 3);
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        public void SetPieces(CompletedPieces value)
        {
            if (pieces == value) return;
            pieces = value;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs args)
        {
            base.OnPaint(args);
            int width = ClientSize.Width;
            int height = ClientSize.Height;
            if (width <= 0 || height <= 0) return;
            if (pieces == null)
            {
                using (var hatch = new System.Drawing.Drawing2D.HatchBrush(
                    System.Drawing.Drawing2D.HatchStyle.LightDownwardDiagonal, Pending, Canvas))
                    args.Graphics.FillRectangle(hatch, ClientRectangle);
                return;
            }
            int groups = Math.Min(pieces.Count, width);
            bool drawGaps = width / groups >= 4;
            using (var fill = new SolidBrush(Pending))
            {
                for (int i = 0; i < groups; i++)
                {
                    int start = (int)((long)i * pieces.Count / groups);
                    int end = (int)((long)(i + 1) * pieces.Count / groups);
                    int left = (int)((long)i * width / groups);
                    int right = (int)((long)(i + 1) * width / groups);
                    double level = (double)pieces.CountComplete(start, end) / (end - start);
                    fill.Color = Blend(level);
                    args.Graphics.FillRectangle(fill, left, 0, right - left - (drawGaps && i < groups - 1 ? 1 : 0), height);
                }
            }
        }

        private static Color Blend(double amount)
        {
            return Color.FromArgb(
                (int)Math.Round(Pending.R + (Accent.R - Pending.R) * amount),
                (int)Math.Round(Pending.G + (Accent.G - Pending.G) * amount),
                (int)Math.Round(Pending.B + (Accent.B - Pending.B) * amount));
        }
    }
}

internal sealed class CompletedPieces
{
    private static readonly byte[] OnesForNibble = { 0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4 };
    private readonly byte[] field;
    public int Count { get; private set; }
    public int Completed { get; private set; }

    private CompletedPieces(byte[] field, int count)
    {
        this.field = field;
        Count = count;
        Completed = CountComplete(0, count);
    }

    public static CompletedPieces Parse(string hex, int pieces)
    {
        int bytes = pieces > 0 ? (int)(((long)pieces + 7) / 8) : 0;
        if (bytes == 0 || hex == null || hex.Length != bytes * 2) return null;
        byte[] field = new byte[bytes];
        for (int i = 0; i < bytes; i++)
        {
            int first = ReadHex(hex[i * 2]);
            int second = ReadHex(hex[i * 2 + 1]);
            if (first < 0 || second < 0) return null;
            field[i] = (byte)((first << 4) | second);
        }
        return new CompletedPieces(field, pieces);
    }

    public int CountComplete(int start, int end)
    {
        int completed = 0;
        while (start < end && (start & 7) != 0)
        {
            completed += (field[start / 8] >> (7 - (start & 7))) & 1;
            start++;
        }
        while (end - start >= 8)
        {
            int value = field[start / 8];
            completed += OnesForNibble[value >> 4] + OnesForNibble[value & 15];
            start += 8;
        }
        while (start < end)
        {
            completed += (field[start / 8] >> (7 - (start & 7))) & 1;
            start++;
        }
        return completed;
    }

    private static int ReadHex(char value)
    {
        if (value >= '0' && value <= '9') return value - '0';
        if (value >= 'a' && value <= 'f') return value - 'a' + 10;
        if (value >= 'A' && value <= 'F') return value - 'A' + 10;
        return -1;
    }
}
