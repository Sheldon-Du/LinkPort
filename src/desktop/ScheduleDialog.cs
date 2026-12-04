using System;
using System.Drawing;
using System.Windows.Forms;

public sealed class ScheduleSettings
{
    public bool Enabled { get; set; }
    public int StartMinutes { get; set; }
    public int EndMinutes { get; set; }

    public ScheduleSettings()
    {
        StartMinutes = 60;
        EndMinutes = 8 * 60;
    }

    public bool RunsOn(DateTime localTime)
    {
        if (!Enabled || StartMinutes < 0 || StartMinutes >= 1440 || EndMinutes < 0 || EndMinutes >= 1440 ||
            StartMinutes == EndMinutes) return false;
        int minute = localTime.Hour * 60 + localTime.Minute;
        return StartMinutes < EndMinutes ? StartMinutes <= minute && minute < EndMinutes :
            StartMinutes <= minute || minute < EndMinutes;
    }
}

public sealed class ScheduleDialog : Form
{
    private readonly CheckBox enabled = new CheckBox();
    private readonly DateTimePicker start = new DateTimePicker();
    private readonly DateTimePicker end = new DateTimePicker();
    private readonly Label message = new Label();
    public ScheduleSettings Result { get; private set; }

    public ScheduleDialog(ScheduleSettings existing = null)
    {
        existing = existing ?? new ScheduleSettings();
        Text = "定时队列";
        ClientSize = new Size(385, 232);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.CenterParent;
        Font = new Font("Microsoft YaHei UI", 9F);
        AutoScaleMode = AutoScaleMode.Dpi;
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 5, Padding = new Padding(14) };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 125));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 32));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 35));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 35));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 39));
        Controls.Add(layout);
        enabled.Text = "每天运行定时队列";
        enabled.Dock = DockStyle.Fill;
        enabled.Checked = existing.Enabled;
        layout.Controls.Add(enabled, 0, 0);
        layout.SetColumnSpan(enabled, 2);
        AddTime(layout, start, "开始时间", existing.StartMinutes, 1);
        AddTime(layout, end, "暂停时间", existing.EndMinutes, 2);
        start.Enabled = end.Enabled = enabled.Checked;
        enabled.CheckedChanged += (sender, args) => { start.Enabled = end.Enabled = enabled.Checked; };
        message.Dock = DockStyle.Fill;
        message.AutoEllipsis = true;
        message.Text = "使用电脑的本地时间。结束时间早于开始时间时，队列跨午夜运行。";
        layout.Controls.Add(message, 0, 3);
        layout.SetColumnSpan(message, 2);
        var actions = new FlowLayoutPanel {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, WrapContents = false
        };
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel };
        var save = new Button { Text = "保存" };
        save.Click += (sender, args) =>
        {
            int from = start.Value.Hour * 60 + start.Value.Minute;
            int to = end.Value.Hour * 60 + end.Value.Minute;
            if (enabled.Checked && from == to)
            {
                message.Text = "开始时间和暂停时间需要不同。";
                return;
            }
            Result = new ScheduleSettings { Enabled = enabled.Checked, StartMinutes = from, EndMinutes = to };
            DialogResult = DialogResult.OK;
        };
        actions.Controls.AddRange(new Control[] { cancel, save });
        layout.Controls.Add(actions, 0, 4);
        layout.SetColumnSpan(actions, 2);
        AcceptButton = save;
        CancelButton = cancel;
    }

    private static void AddTime(TableLayoutPanel layout, DateTimePicker picker, string caption, int minutes, int row)
    {
        layout.Controls.Add(new Label { Dock = DockStyle.Fill, Text = caption, TextAlign = ContentAlignment.MiddleLeft }, 0, row);
        picker.Format = DateTimePickerFormat.Custom;
        picker.CustomFormat = "HH:mm";
        picker.ShowUpDown = true;
        picker.Value = DateTime.Today.AddMinutes(Math.Max(0, Math.Min(1439, minutes)));
        picker.Width = 110;
        picker.Anchor = AnchorStyles.Left;
        picker.AccessibleName = caption;
        layout.Controls.Add(picker, 1, row);
    }
}
