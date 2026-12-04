using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

internal sealed class BrowserSaveForm : Form
{
    private static readonly Color Ink = Color.FromArgb(20, 42, 61);
    private static readonly Color Muted = Color.FromArgb(68, 91, 106);
    private static readonly Color Accent = Color.FromArgb(12, 113, 99);
    private static readonly Color Canvas = Color.FromArgb(237, 246, 246);
    private readonly DownloadBackend backend;
    private readonly DownloadBackend.BrowserPrompt request;
    private readonly TextBox fileName = new TextBox { AccessibleName = "文件名", MaxLength = 200 };
    private readonly TextBox directory = new TextBox { AccessibleName = "保存目录" };
    private readonly Label progress = new Label { Dock = DockStyle.Fill, AutoEllipsis = true };
    private readonly Button browse;
    private readonly Button later;
    private readonly Button start;
    private readonly Button cancel;
    private readonly bool magnet;
    private bool submitting;

    public string SubmittedId { get; private set; }
    public bool WasQueued { get; private set; }
    public bool WasDismissed { get; private set; }

    public BrowserSaveForm(DownloadBackend backend, DownloadBackend.BrowserPrompt request, string destination)
    {
        this.backend = backend;
        this.request = request;
        magnet = backend.IsMagnet(request.Url);
        Text = "保存下载 · LinkPort";
        Font = new Font("Microsoft YaHei UI", 9.5F);
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        ClientSize = new Size(634, 280);
        MaximizeBox = MinimizeBox = ShowInTaskbar = false;
        BackColor = Color.White;
        ForeColor = Ink;

        var layout = new TableLayoutPanel {
            BackColor = Color.White, Dock = DockStyle.Fill, ColumnCount = 3, RowCount = 6, Padding = new Padding(19, 13, 19, 14)
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 93));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 93));
        foreach (int height in new[] { 36, 29, 48, 48, 37 })
            layout.RowStyles.Add(new RowStyle(SizeType.Absolute, height));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        Controls.Add(layout);

        var heading = Caption("保存浏览器下载", Ink);
        heading.Font = new Font(Font, FontStyle.Bold);
        var source = Caption(SourceText(request, magnet), Muted);
        AddWide(layout, heading, 0);
        AddWide(layout, source, 1);

        fileName.Text = magnet ? "由种子决定" : request.FileName;
        fileName.ReadOnly = magnet;
        fileName.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        directory.Text = destination;
        directory.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        layout.Controls.Add(Caption("文件名", Ink), 0, 2);
        layout.Controls.Add(fileName, 1, 2);
        layout.SetColumnSpan(fileName, 2);
        layout.Controls.Add(Caption("保存目录", Ink), 0, 3);
        layout.Controls.Add(directory, 1, 3);
        browse = MakeButton("浏览…", false);
        browse.Click += (sender, args) => ChooseDirectory();
        layout.Controls.Add(browse, 2, 3);
        progress.TextAlign = ContentAlignment.MiddleLeft;
        AddWide(layout, progress, 4);

        var actions = new FlowLayoutPanel {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft,
            WrapContents = false, Margin = new Padding(0)
        };
        start = MakeButton("开始下载", true);
        later = MakeButton("稍后下载", false);
        cancel = MakeButton("取消", false);
        start.Click += async (sender, args) => await Submit(false);
        later.Click += async (sender, args) => await Submit(true);
        cancel.Click += (sender, args) => Close();
        actions.Controls.Add(start);
        actions.Controls.Add(later);
        actions.Controls.Add(cancel);
        AddWide(layout, actions, 5);
        AcceptButton = start;
        CancelButton = cancel;
        TopMost = true;
        Deactivate += (sender, args) => { if (TopMost) TopMost = false; };
        Shown += (sender, args) =>
        {
            if (magnet) directory.Focus();
            else
            {
                fileName.Focus();
                int extension = fileName.Text.LastIndexOf('.');
                fileName.Select(0, extension > 0 ? extension : fileName.TextLength);
            }
        };
    }

    private static string SourceText(DownloadBackend.BrowserPrompt request, bool magnet)
    {
        Uri address;
        string host = magnet ? "磁力链接" : Uri.TryCreate(request.Url, UriKind.Absolute, out address) ? address.IdnHost : "";
        if (request.Size > 0) host += "  ·  " + TransferDisplay.Bytes(request.Size);
        return host;
    }

    private static Label Caption(string text, Color color)
    {
        return new Label {
            Text = text, Dock = DockStyle.Fill, AutoEllipsis = true,
            TextAlign = ContentAlignment.MiddleLeft, ForeColor = color
        };
    }

    private static void AddWide(TableLayoutPanel layout, Control control, int row)
    {
        layout.Controls.Add(control, 0, row);
        layout.SetColumnSpan(control, 3);
    }

    private static Button MakeButton(string text, bool primary)
    {
        var button = new Button {
            Text = text, Size = new Size(87, 34), FlatStyle = FlatStyle.Flat, Anchor = AnchorStyles.Left,
            BackColor = primary ? Accent : Canvas, ForeColor = primary ? Color.White : Ink,
            UseVisualStyleBackColor = false, Margin = new Padding(3, 1, 3, 1)
        };
        button.FlatAppearance.BorderSize = 0;
        return button;
    }

    private void ChooseDirectory()
    {
        using (var dialog = new FolderBrowserDialog {
            Description = "选择此文件的保存位置", SelectedPath = Directory.Exists(directory.Text) ? directory.Text : backend.DefaultDirectory
        })
        {
            if (dialog.ShowDialog(this) == DialogResult.OK) directory.Text = dialog.SelectedPath;
        }
    }

    private async System.Threading.Tasks.Task Submit(bool queued)
    {
        if (submitting) return;
        if (!magnet && String.IsNullOrWhiteSpace(fileName.Text))
        {
            ShowError("请填写要保存的文件名。");
            fileName.Focus();
            return;
        }
        submitting = true;
        start.Enabled = later.Enabled = cancel.Enabled = browse.Enabled = false;
        fileName.ReadOnly = directory.ReadOnly = true;
        progress.ForeColor = Muted;
        progress.Text = "正在添加下载任务…";
        try
        {
            SubmittedId = await backend.SubmitBrowserPromptAsync(request, directory.Text, magnet ? "" : fileName.Text, queued);
            WasQueued = queued;
        }
        catch (Exception error)
        {
            if (!IsDisposed) ShowError(error.Message);
        }
        finally
        {
            submitting = false;
            if (!IsDisposed)
            {
                start.Enabled = later.Enabled = cancel.Enabled = browse.Enabled = true;
                fileName.ReadOnly = magnet;
                directory.ReadOnly = false;
            }
        }
        if (SubmittedId != null && !IsDisposed) Close();
    }

    private void ShowError(string text)
    {
        progress.ForeColor = Color.FromArgb(156, 37, 52);
        progress.Text = text;
    }

    protected override void OnFormClosing(FormClosingEventArgs args)
    {
        if (args.CloseReason == CloseReason.UserClosing && SubmittedId == null)
        {
            if (submitting) args.Cancel = true;
            else
            {
                try
                {
                    backend.DismissBrowserPrompt(request);
                    WasDismissed = true;
                }
                catch (Exception error)
                {
                    args.Cancel = true;
                    ShowError(error.Message);
                }
            }
        }
        base.OnFormClosing(args);
    }

}
