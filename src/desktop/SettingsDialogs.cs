using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

internal class OptionsDialog : Form
{
    private readonly TableLayoutPanel table;

    protected OptionsDialog(string title, int rows, int height)
    {
        Text = title;
        ClientSize = new Size(568, height);
        Font = new Font("Microsoft YaHei UI", 9.5F);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterParent;
        MinimizeBox = MaximizeBox = ShowInTaskbar = false;
        table = new TableLayoutPanel {
            ColumnCount = 2, RowCount = rows + 1, Dock = DockStyle.Fill, Padding = new Padding(16)
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 178));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        for (int i = 0; i < rows; i++) table.RowStyles.Add(new RowStyle(SizeType.Percent, 100F / rows));
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, 38));
        Controls.Add(table);
        var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Width = 84, Height = 31 };
        var ok = new Button { Text = "确定", Width = 84, Height = 31 };
        ok.Click += (sender, args) =>
        {
            try { SaveOptions(); DialogResult = DialogResult.OK; }
            catch (ArgumentException error) { MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        };
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(ok);
        table.Controls.Add(buttons, 0, rows);
        table.SetColumnSpan(buttons, 2);
        AcceptButton = ok;
        CancelButton = cancel;
    }

    protected void Field(int row, string label, Control control)
    {
        table.Controls.Add(new Label { Text = label, Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft }, 0, row);
        control.AccessibleName = label;
        control.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        table.Controls.Add(control, 1, row);
    }

    protected virtual void SaveOptions() { }
}

internal sealed class TransferDialog : OptionsDialog
{
    private readonly TextBox fileName = new TextBox();
    private readonly TextBox referer = new TextBox();
    private readonly TextBox userName = new TextBox();
    private readonly TextBox password = new TextBox { UseSystemPasswordChar = true };
    private readonly TextBox checksum = new TextBox();
    private readonly CheckBox queued = new CheckBox { Text = "加入队列后暂停" };

    public TransferOptions Result { get; private set; }

    public TransferDialog(TransferOptions previous) : base("下一条下载 · 任务选项", 7, 358)
    {
        previous = previous ?? new TransferOptions();
        fileName.Text = previous.FileName ?? "";
        referer.Text = previous.Referer ?? "";
        userName.Text = previous.UserName ?? "";
        password.Text = previous.Password ?? "";
        checksum.Text = previous.Checksum ?? "";
        queued.Checked = previous.Queued;
        Field(0, "保存文件名", fileName);
        Field(1, "来源页面 URL", referer);
        Field(2, "服务器账号", userName);
        Field(3, "服务器密码", password);
        Field(4, "SHA-256 校验值", checksum);
        Field(5, "启动方式", queued);
        Field(6, "", new Label {
            Text = "用于续传的本地会话可能保存账号和密码。",
            AutoSize = true,
            ForeColor = SystemColors.GrayText
        });
    }

    protected override void SaveOptions()
    {
        Result = new TransferOptions {
            FileName = fileName.Text.Trim(), Referer = DownloadBackend.ValidateWebAddress(referer.Text, "来源页面"),
            UserName = userName.Text, Password = password.Text, Checksum = checksum.Text.Trim(), Queued = queued.Checked
        };
    }
}

internal sealed class DownloadSettingsDialog : OptionsDialog
{
    private readonly DownloadBackend.Settings preferences;
    private readonly NumericUpDown concurrent = new NumericUpDown { Minimum = 1, Maximum = 16 };
    private readonly NumericUpDown connections = new NumericUpDown { Minimum = 1, Maximum = 16 };
    private readonly NumericUpDown download = new NumericUpDown { Maximum = Int32.MaxValue };
    private readonly NumericUpDown upload = new NumericUpDown { Maximum = Int32.MaxValue };
    private readonly TextBox proxy = new TextBox();
    private readonly CheckBox categorize = new CheckBox { Text = "按文件类型建立保存子目录" };

    public DownloadSettingsDialog(DownloadBackend.Settings preferences) : base("下载设置", 6, 323)
    {
        this.preferences = preferences;
        concurrent.Value = preferences.Concurrent;
        connections.Value = preferences.Connections;
        download.Value = preferences.DownloadKilobytes;
        upload.Value = preferences.UploadKilobytes;
        proxy.Text = preferences.Proxy ?? "";
        categorize.Checked = preferences.Categorize;
        Field(0, "同时下载数", concurrent);
        Field(1, "每个文件连接数", connections);
        Field(2, "下载限速 KiB/s（0 不限）", download);
        Field(3, "上传限速 KiB/s（0 不限）", upload);
        Field(4, "HTTP/HTTPS 代理", proxy);
        Field(5, "自动分类", categorize);
    }

    protected override void SaveOptions()
    {
        preferences.Proxy = DownloadBackend.ValidateWebAddress(proxy.Text, "代理地址");
        preferences.Concurrent = (int)concurrent.Value;
        preferences.Connections = (int)connections.Value;
        preferences.DownloadKilobytes = (int)download.Value;
        preferences.UploadKilobytes = (int)upload.Value;
        preferences.Categorize = categorize.Checked;
    }
}

internal sealed class BatchDialog : Form
{
    private readonly TextBox entries = new TextBox {
        Multiline = true, ScrollBars = ScrollBars.Both, Dock = DockStyle.Fill, WordWrap = false,
        AccessibleName = "每行一条下载链接", MaxLength = 2097152
    };

    public string[] Urls { get { return entries.Lines; } }

    public BatchDialog(string initial)
    {
        Text = "批量添加下载";
        ClientSize = new Size(630, 395);
        MinimumSize = new Size(490, 320);
        Font = new Font("Microsoft YaHei UI", 9.5F);
        StartPosition = FormStartPosition.CenterParent;
        ShowInTaskbar = MinimizeBox = false;
        entries.Text = initial;
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, RowCount = 3, ColumnCount = 1, Padding = new Padding(15) };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 31));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 39));
        layout.Controls.Add(new Label { Text = "每行一条下载链接，最多 500 条。", Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft }, 0, 0);
        layout.Controls.Add(entries, 0, 1);
        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Height = 31, Width = 84 };
        var add = new Button { Text = "添加", DialogResult = DialogResult.OK, Height = 31, Width = 84 };
        var import = new Button { Text = "导入文本…", Height = 31, Width = 105 };
        import.Click += (sender, args) => Import();
        actions.Controls.Add(cancel);
        actions.Controls.Add(add);
        actions.Controls.Add(import);
        layout.Controls.Add(actions, 0, 2);
        Controls.Add(layout);
        AcceptButton = add;
        CancelButton = cancel;
    }

    private void Import()
    {
        using (var dialog = new OpenFileDialog { Filter = "文本文件 (*.txt)|*.txt" })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            try
            {
                if (new FileInfo(dialog.FileName).Length > 2097152)
                    throw new IOException("请选择 2 MB 以内的文本文件。");
                string imported = File.ReadAllText(dialog.FileName);
                entries.Text = String.IsNullOrWhiteSpace(entries.Text) ? imported : entries.Text + Environment.NewLine + imported;
            }
            catch (IOException error) { MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            catch (UnauthorizedAccessException error) { MessageBox.Show(this, error.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        }
    }
}
