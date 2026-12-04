using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

public sealed class MainForm : Form
{
    private static readonly Color Ink = Color.FromArgb(20, 42, 61);
    private static readonly Color Muted = Color.FromArgb(68, 91, 106);
    private static readonly Color Accent = Color.FromArgb(12, 113, 99);
    private static readonly Color Surface = Color.White;
    private static readonly Color Canvas = Color.FromArgb(237, 246, 246);
    private readonly DownloadBackend backend;
    private readonly Icon brandIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
    private Bitmap brandMark;
    private readonly TextBox link = new TextBox();
    private readonly TextBox folder = new TextBox();
    private readonly Label status = new Label();
    private readonly Label engineStatus = new Label();
    private readonly Label taskHeading = new Label();
    private readonly DataGridView tasks = new DataGridView();
    private readonly Timer refresh = new Timer { Interval = 1000 };
    private readonly Timer browserPoll = new Timer { Interval = 500 };
    private readonly NotifyIcon tray = new NotifyIcon();
    private readonly ContextMenuStrip trayMenu = new ContextMenuStrip();
    private readonly ContextMenuStrip taskMenu = new ContextMenuStrip();
    private Button start, pause, resume, retry, remove, openFolder, detailsButton, startQueue, pauseQueue;
    private TransferOptions nextOptions;
    private string lastGridSignature;
    private Form detailsWindow;
    private TransferDetailView detailsView;
    private string detailsId;
    private TransferDetails lastDetails;
    private string lastDetailsState;
    private BrowserSaveForm browserSave;
    private bool polling;
    private bool busy;
    private bool closing;
    private bool exitRequested;
    private bool pollErrorShown;
    private bool checkingBrowserPrompt;

    public MainForm() : this(new DownloadBackend()) { }

    internal MainForm(DownloadBackend backend, bool startInTray = false)
    {
        this.backend = backend;
        Text = "LinkPort 下载管理器";
        Icon = brandIcon;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9.5F);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(1040, 710);
        MinimumSize = new Size(850, 560);
        BackColor = Canvas;
        ForeColor = Ink;

        var layout = new TableLayoutPanel {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 4, Padding = new Padding(22), BackColor = Canvas
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 93));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 152));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        Controls.Add(layout);
        layout.Controls.Add(CreateHeader(), 0, 0);
        layout.Controls.Add(CreateInputs(), 0, 1);
        layout.Controls.Add(CreateTasks(), 0, 2);
        status.Text = "粘贴下载链接，或把 .torrent 文件拖到窗口。";
        status.Dock = DockStyle.Fill;
        status.ForeColor = Muted;
        status.TextAlign = ContentAlignment.MiddleLeft;
        status.Padding = new Padding(10, 0, 0, 0);
        status.AutoEllipsis = true;
        layout.Controls.Add(status, 0, 3);
        folder.Text = backend.DefaultDirectory;
        EnableDrop(this);
        EnableDrop(link);
        backend.SetupProgress += ReportEngineSetup;
        trayMenu.Items.Add("打开 LinkPort", null, (sender, args) => RestoreFromTray());
        trayMenu.Items.Add("退出 LinkPort", null, (sender, args) =>
        {
            exitRequested = true;
            Close();
        });
        tray.ContextMenuStrip = trayMenu;
        tray.Icon = brandIcon ?? SystemIcons.Application;
        tray.Text = "LinkPort 下载管理器";
        tray.DoubleClick += (sender, args) => RestoreFromTray();
        browserPoll.Tick += (sender, args) => PollBrowserPrompts();
        refresh.Tick += async (sender, args) => await RefreshTasks();
        Shown += async (sender, args) =>
        {
            tray.Visible = true;
            if (startInTray) Hide();
            browserPoll.Start();
            PollBrowserPrompts();
            refresh.Start();
            if (Visible) link.Focus();
            await RefreshTasks();
        };
        UpdateEngineStatus();
        UpdateActions();
    }

    private Control CreateHeader()
    {
        var header = new TableLayoutPanel {
            BackColor = Ink, Dock = DockStyle.Fill, Margin = new Padding(0, 0, 0, 12),
            Padding = new Padding(17, 8, 17, 8), ColumnCount = 3, RowCount = 2
        };
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 62));
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        header.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 350));
        header.RowStyles.Add(new RowStyle(SizeType.Percent, 55));
        header.RowStyles.Add(new RowStyle(SizeType.Percent, 45));
        var heading = Caption("LinkPort 下载管理器", 19, FontStyle.Bold, Color.White);
        brandMark = (brandIcon ?? SystemIcons.Application).ToBitmap();
        var logo = new PictureBox { Image = brandMark, Dock = DockStyle.Fill, SizeMode = PictureBoxSizeMode.Zoom,
            Margin = new Padding(0, 5, 12, 5) };
        header.Controls.Add(logo, 0, 0);
        header.SetRowSpan(logo, 2);
        header.Controls.Add(heading, 1, 0);
        header.Controls.Add(Caption("HTTP · HTTPS · FTP · 磁力 · BT 种子", 9.5F, FontStyle.Regular, Color.FromArgb(168, 207, 211)), 1, 1);
        var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, WrapContents = false };
        var browser = MakeButton("浏览器接入", 108);
        var configure = MakeButton("下载设置", 98);
        var schedule = MakeButton("定时队列", 98);
        browser.Click += (sender, args) => TryAction(ShowBrowserSetup);
        configure.Click += async (sender, args) => await ChangeSettings();
        schedule.Click += async (sender, args) => await ChangeSchedule();
        actions.Controls.Add(browser);
        actions.Controls.Add(configure);
        actions.Controls.Add(schedule);
        foreach (Button button in actions.Controls)
        {
            button.BackColor = Color.FromArgb(33, 61, 82);
            button.ForeColor = Color.FromArgb(232, 247, 248);
            button.FlatAppearance.MouseOverBackColor = Color.FromArgb(48, 86, 104);
        }
        header.Controls.Add(actions, 2, 0);
        engineStatus.Dock = DockStyle.Fill;
        engineStatus.ForeColor = Color.FromArgb(168, 207, 211);
        engineStatus.TextAlign = ContentAlignment.MiddleRight;
        header.Controls.Add(engineStatus, 2, 1);
        return header;
    }

    private Control CreateInputs()
    {
        var fields = new TableLayoutPanel {
            Dock = DockStyle.Fill, BackColor = Surface, ColumnCount = 4, RowCount = 3,
            Padding = new Padding(15, 9, 15, 10), Margin = new Padding(0, 0, 0, 12)
        };
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 94));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 90));
        fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 116));
        fields.RowStyles.Add(new RowStyle(SizeType.Percent, 34));
        fields.RowStyles.Add(new RowStyle(SizeType.Percent, 33));
        fields.RowStyles.Add(new RowStyle(SizeType.Percent, 33));
        fields.Controls.Add(Caption("下载链接", 9.5F, FontStyle.Bold, Ink), 0, 0);
        fields.Controls.Add(Caption("保存位置", 9.5F, FontStyle.Bold, Ink), 0, 1);
        fields.Controls.Add(Input(link, "下载链接"), 1, 0);
        fields.Controls.Add(Input(folder, "保存位置"), 1, 1);
        var paste = MakeButton("粘贴", 82);
        var browse = MakeButton("选择…", 82);
        start = MakeButton("开始下载", 108, true);
        paste.Click += (sender, args) => TryAction(() =>
        {
            if (!Clipboard.ContainsText()) throw new InvalidOperationException("剪贴板里没有文本。");
            link.Text = Clipboard.GetText().Trim();
            link.SelectAll();
            link.Focus();
        });
        browse.Click += (sender, args) => ChooseFolder();
        start.Click += async (sender, args) => await AddLinks(new[] { link.Text }, true);
        fields.Controls.Add(paste, 2, 0);
        fields.Controls.Add(browse, 2, 1);
        fields.Controls.Add(start, 3, 0);
        var options = MakeButton("任务选项", 108);
        options.Click += (sender, args) => SelectTaskOptions();
        fields.Controls.Add(options, 3, 1);
        var extra = new FlowLayoutPanel { Dock = DockStyle.Fill, WrapContents = false, Margin = new Padding(0) };
        var torrent = MakeButton("打开种子…", 108);
        torrent.Click += async (sender, args) => await ChooseTorrent();
        var batch = MakeButton("批量添加…", 108);
        batch.Click += async (sender, args) => await ChooseBatch();
        var grab = MakeButton("站点抓取…", 108);
        grab.Click += async (sender, args) => await ChooseSite();
        extra.Controls.Add(torrent);
        extra.Controls.Add(batch);
        extra.Controls.Add(grab);
        fields.Controls.Add(extra, 1, 2);
        fields.SetColumnSpan(extra, 3);
        AcceptButton = start;
        return fields;
    }

    private Control CreateTasks()
    {
        var section = new TableLayoutPanel {
            Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3,
            BackColor = Surface, Margin = new Padding(0), Padding = new Padding(14, 8, 14, 8)
        };
        section.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        section.RowStyles.Add(new RowStyle(SizeType.Absolute, 38));
        section.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        section.RowStyles.Add(new RowStyle(SizeType.Absolute, 42));
        taskHeading.Text = "下载任务";
        taskHeading.Font = new Font(Font.FontFamily, 12, FontStyle.Bold);
        taskHeading.Dock = DockStyle.Fill;
        taskHeading.TextAlign = ContentAlignment.MiddleLeft;
        section.Controls.Add(taskHeading, 0, 0);
        tasks.Dock = DockStyle.Fill;
        tasks.ReadOnly = true;
        tasks.RowHeadersVisible = false;
        tasks.MultiSelect = false;
        tasks.AllowUserToAddRows = false;
        tasks.AllowUserToResizeRows = false;
        tasks.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
        tasks.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
        tasks.BackgroundColor = Surface;
        tasks.BorderStyle = BorderStyle.None;
        tasks.EnableHeadersVisualStyles = false;
        tasks.ColumnHeadersHeight = 36;
        tasks.RowTemplate.Height = 39;
        tasks.ColumnHeadersDefaultCellStyle.BackColor = Canvas;
        tasks.ColumnHeadersDefaultCellStyle.ForeColor = Muted;
        tasks.DefaultCellStyle.ForeColor = Ink;
        tasks.AlternatingRowsDefaultCellStyle.BackColor = Color.FromArgb(247, 251, 251);
        tasks.DefaultCellStyle.SelectionBackColor = Color.FromArgb(208, 241, 231);
        tasks.DefaultCellStyle.SelectionForeColor = Ink;
        tasks.GridColor = Canvas;
        foreach (var column in new[] { new { Title = "文件 / 任务", Weight = 30 }, new { Title = "协议", Weight = 7 },
            new { Title = "状态", Weight = 12 }, new { Title = "进度", Weight = 25 }, new { Title = "下载速度", Weight = 14 },
            new { Title = "剩余时间", Weight = 12 } })
        {
            tasks.Columns.Add(new DataGridViewTextBoxColumn {
                HeaderText = column.Title, FillWeight = column.Weight, SortMode = DataGridViewColumnSortMode.NotSortable
            });
        }
        tasks.Columns[4].DefaultCellStyle.ForeColor = Accent;
        tasks.SelectionChanged += (sender, args) => UpdateActions();
        var redownload = taskMenu.Items.Add("重新下载", null, async (sender, args) =>
            await ChangeTask(async id =>
            {
                await backend.Magnet.RedownloadAsync(id);
                SetStatus("已添加重新下载任务。");
            }, startsDownload: true));
        var deleteFile = taskMenu.Items.Add("删除文件…", null, async (sender, args) => await DeleteTaskFiles());
        tasks.CellMouseClick += (sender, args) =>
        {
            if (args.Button != MouseButtons.Right || args.RowIndex < 0 || args.ColumnIndex < 0) return;
            tasks.CurrentCell = tasks.Rows[args.RowIndex].Cells[args.ColumnIndex];
            var item = SelectedTask();
            bool stopped = !busy && item != null && (item.State == "complete" || item.State == "error");
            redownload.Enabled = stopped && (item.State == "error" || !String.IsNullOrEmpty(item.Source) ||
                item.Protocol == "BT");
            deleteFile.Enabled = stopped && TaskFiles(item).Count > 0;
            taskMenu.Show(Cursor.Position);
        };
        tasks.CellDoubleClick += (sender, args) =>
        {
            if (args.RowIndex >= 0) OpenSelectedDetails();
        };
        tasks.KeyDown += (sender, args) =>
        {
            if (args.KeyCode != Keys.Enter || SelectedTask() == null) return;
            args.Handled = args.SuppressKeyPress = true;
            OpenSelectedDetails();
        };
        section.Controls.Add(tasks, 0, 1);
        var controls = new FlowLayoutPanel { Dock = DockStyle.Fill, WrapContents = false };
        pause = MakeButton("暂停", 64);
        resume = MakeButton("继续", 64);
        retry = MakeButton("重试", 64);
        remove = MakeButton("移除任务", 83);
        openFolder = MakeButton("打开目录", 83);
        detailsButton = MakeButton("下载详情", 83);
        startQueue = MakeButton("启动队列", 83);
        pauseQueue = MakeButton("暂停队列", 83);
        var export = MakeButton("导出链接", 83);
        pause.Click += async (sender, args) => await ChangeTask(id => backend.Magnet.PauseAsync(id), true);
        resume.Click += async (sender, args) => await ChangeTask(id => backend.Magnet.ResumeAsync(id), false, true);
        retry.Click += async (sender, args) => await ChangeTask(backend.Magnet.RetryAsync, true, true);
        remove.Click += async (sender, args) => await ChangeTask(backend.Magnet.RemoveAsync);
        startQueue.Click += async (sender, args) => await ChangeQueue(true);
        pauseQueue.Click += async (sender, args) => await ChangeQueue(false);
        export.Click += (sender, args) => TryAction(ExportLinks);
        openFolder.Click += (sender, args) => TryAction(() =>
        {
            var item = SelectedTask();
            string destination = item == null || String.IsNullOrEmpty(item.Directory) ? folder.Text : item.Directory;
            if (!Directory.Exists(destination)) throw new IOException("保存文件夹还不存在。");
            OpenDirectory(destination);
        });
        detailsButton.Click += (sender, args) => OpenSelectedDetails();
        controls.Controls.Add(pause);
        controls.Controls.Add(resume);
        controls.Controls.Add(retry);
        controls.Controls.Add(detailsButton);
        controls.Controls.Add(remove);
        controls.Controls.Add(openFolder);
        controls.Controls.Add(startQueue);
        controls.Controls.Add(pauseQueue);
        controls.Controls.Add(export);
        section.Controls.Add(controls, 0, 2);
        return section;
    }

    private Label Caption(string value, float size, FontStyle style, Color color)
    {
        return new Label {
            Text = value, ForeColor = color, Font = new Font(Font.FontFamily, size, style),
            Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true
        };
    }

    private static Control Input(TextBox box, string name)
    {
        box.AccessibleName = name;
        box.ForeColor = Ink;
        box.BorderStyle = BorderStyle.FixedSingle;
        box.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        var host = new Panel { Dock = DockStyle.Fill, Margin = new Padding(0, 0, 6, 0) };
        host.Controls.Add(box);
        host.Resize += (sender, args) =>
        {
            box.SetBounds(0, Math.Max(0, (host.Height - box.Height) / 2), Math.Max(0, host.Width), box.Height);
        };
        return host;
    }

    private Button MakeButton(string value, int width, bool primary = false)
    {
        var button = new Button {
            Text = value, Size = new Size(width, 32), FlatStyle = FlatStyle.Flat, Font = Font,
            BackColor = primary ? Accent : Canvas, ForeColor = primary ? Color.White : Ink,
            Margin = new Padding(3), Anchor = AnchorStyles.Left, UseVisualStyleBackColor = false
        };
        button.FlatAppearance.BorderSize = 0;
        return button;
    }

    private async Task AddLinks(IEnumerable<string> values, bool useTaskOptions)
    {
        if (busy) return;
        var submitted = values.Select(value => value.Trim()).Where(value => value.Length != 0)
            .Distinct(StringComparer.Ordinal).Take(501).ToArray();
        if (submitted.Length == 0) { SetStatus("请输入下载链接。", true); return; }
        if (submitted.Length > 500) { SetStatus("一次最多添加 500 条链接。", true); return; }
        string destination = folder.Text;
        int added = 0;
        string firstError = null;
        string firstId = null;
        try
        {
            busy = true;
            UpdateActions();
            backend.DefaultDirectory = destination;
            SetStatus("正在添加下载任务…");
            foreach (string value in submitted)
            {
                if (closing) return;
                try
                {
                    string id = await backend.SubmitAsync(value, destination, useTaskOptions ? nextOptions : null);
                    if (firstId == null) firstId = id;
                    added++;
                }
                catch (ArgumentException error) { firstError = firstError ?? error.Message; }
                catch (Exception error) { firstError = firstError ?? error.Message; break; }
            }
            if (useTaskOptions && added > 0)
            {
                if (link.Text.Trim() == submitted[0]) link.Clear();
                nextOptions = null;
            }
            SetStatus(firstError == null ? String.Format("已添加 {0} 条下载任务。", added) :
                String.Format("已添加 {0} / {1} 条。{2}", added, submitted.Length, firstError), firstError != null);
        }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally
        {
            busy = false;
            if (!closing)
            {
                UpdateActions();
            }
        }
        await RefreshTasks();
        if (!closing && useTaskOptions && firstId != null)
        {
            var item = tasks.Rows.Cast<DataGridViewRow>().Select(row => (MagnetTask)row.Tag)
                .FirstOrDefault(row => row.Id == firstId || row.PreviousId == firstId);
            ShowDetails(item == null ? firstId : item.Id, item);
            await RefreshTasks();
        }
    }

    private async Task RefreshTasks()
    {
        if (closing || busy || polling) return;
        polling = true;
        try
        {
            int imported = await backend.ImportBrowserInboxAsync();
            if (closing || busy || !backend.EngineAvailable) return;
            UpdateEngineStatus();
            await backend.ApplyLimitsAsync(false);
            var list = await backend.Magnet.ListAsync();
            if (closing || busy) return;
            if (await backend.RunScheduleAsync(list)) list = await backend.Magnet.ListAsync();
            if (closing || busy) return;
            var selected = SelectedTask();
            RenderTasks(list, selected == null ? "" : selected.Id);
            if (imported > 0) SetStatus(String.Format("已接收浏览器发送的 {0} 条任务。", imported));
            await RefreshDetails(list);
            pollErrorShown = false;
        }
        catch (Exception error)
        {
            if (!pollErrorShown) SetStatus(error.Message, true);
            pollErrorShown = true;
        }
        finally { polling = false; }
    }

    private void RestoreFromTray()
    {
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        if (browserSave != null) browserSave.Activate();
    }

    protected override void OnFormClosing(FormClosingEventArgs args)
    {
        if (args.CloseReason == CloseReason.UserClosing && !exitRequested)
        {
            Hide();
            args.Cancel = true;
        }
        base.OnFormClosing(args);
    }

    private async void PollBrowserPrompts()
    {
        if (closing || exitRequested || checkingBrowserPrompt || browserSave != null) return;
        checkingBrowserPrompt = true;
        try { await ShowNextBrowserPrompt(); }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally { checkingBrowserPrompt = false; }
    }

    private async Task ShowNextBrowserPrompt()
    {
        var request = backend.TryGetBrowserPrompt();
        if (request == null) return;
        bool alreadyDownloaded = await backend.Magnet.HasCompletedSourceAsync(request.Url);
        if (closing || exitRequested) return;
        string destination = String.IsNullOrWhiteSpace(folder.Text) ? backend.DefaultDirectory : folder.Text;
        var save = new BrowserSaveForm(backend, request, destination);
        save.Icon = brandIcon;
        browserSave = save;
        save.FormClosed += (sender, args) =>
        {
            browserSave = null;
            if (closing || args.CloseReason != CloseReason.UserClosing) return;
            if (save.WasDismissed) SetStatus("已取消浏览器下载请求。");
            if (save.SubmittedId != null)
                SetStatus(save.WasQueued ? "浏览器下载已加入队列。" : "浏览器下载已添加。");
        };
        save.StartPosition = FormStartPosition.CenterScreen;
        save.ShowInTaskbar = true;
        if (alreadyDownloaded)
        {
            save.Shown += (sender, args) =>
            {
                if (MessageBox.Show(save, "这个链接已有完成记录。是否重新下载？\n\n" + request.FileName,
                    "重新下载 · LinkPort", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                    save.Close();
            };
        }
        save.Show();
        save.Activate();
    }

    private void RenderTasks(List<MagnetTask> entries, string selected)
    {
        string signature = String.Join("\n", entries.Select(task => String.Join("\t", task.Id, task.Name,
            task.State, task.Error, task.Protocol, task.TotalBytes, task.CompletedBytes, task.DownloadRate, task.Connections)));
        if (signature == lastGridSignature) return;
        lastGridSignature = signature;
        taskHeading.Text = entries.Count == 0 ? "下载任务" : String.Format("下载任务 · {0}", entries.Count);
        int scroll = tasks.Rows.Count == 0 ? -1 : tasks.FirstDisplayedScrollingRowIndex;
        tasks.SuspendLayout();
        try
        {
            tasks.Rows.Clear();
            foreach (var task in entries)
            {
                string progress = task.TotalBytes <= 0 ? "—" :
                    String.Format(CultureInfo.CurrentCulture, "{0:P0} · {1} / {2}",
                        Math.Min(1, (double)task.CompletedBytes / task.TotalBytes),
                        TransferDisplay.Bytes(task.CompletedBytes), TransferDisplay.Bytes(task.TotalBytes));
                if (task.TotalBytes <= 0 && task.CompletedBytes > 0)
                    progress = TransferDisplay.Bytes(task.CompletedBytes);
                int row = tasks.Rows.Add(task.Name, task.Protocol, TransferDisplay.State(task), progress,
                    task.State == "active" ? TransferDisplay.Speed(task.DownloadRate) : "—", TransferDisplay.Eta(task));
                tasks.Rows[row].Tag = task;
                tasks.Rows[row].Cells[0].ToolTipText = task.Name;
                if (!String.IsNullOrEmpty(task.Error)) tasks.Rows[row].Cells[2].ToolTipText = task.Error;
            }
            var match = tasks.Rows.Cast<DataGridViewRow>().FirstOrDefault(row =>
                ((MagnetTask)row.Tag).Id == selected || (!String.IsNullOrEmpty(selected) && ((MagnetTask)row.Tag).PreviousId == selected));
            if (match != null) tasks.CurrentCell = match.Cells[0];
            if (scroll >= 0 && scroll < tasks.Rows.Count) tasks.FirstDisplayedScrollingRowIndex = scroll;
        }
        finally { tasks.ResumeLayout(); }
        UpdateActions();
    }

    private MagnetTask SelectedTask()
    {
        return tasks.CurrentRow == null ? null : tasks.CurrentRow.Tag as MagnetTask;
    }

    private async void OpenSelectedDetails()
    {
        var selected = SelectedTask();
        if (selected == null) return;
        ShowDetails(selected.Id, selected);
        await RefreshTasks();
    }

    private void ShowDetails(string id, MagnetTask selected)
    {
        if (detailsId != id) lastDetails = null;
        detailsId = id;
        if (detailsWindow == null)
        {
            detailsView = new TransferDetailView { Dock = DockStyle.Fill };
            var window = new Form {
                Text = "下载详情 · LinkPort",
                AutoScaleMode = AutoScaleMode.Dpi,
                ClientSize = new Size(830, 370),
                MinimumSize = new Size(650, 365),
                StartPosition = FormStartPosition.CenterParent,
                ShowInTaskbar = false,
                MinimizeBox = false,
                Font = Font
            };
            window.Controls.Add(detailsView);
            window.FormClosed += (sender, args) =>
            {
                detailsWindow = null;
                detailsView = null;
                detailsId = null;
                lastDetails = null;
            };
            detailsWindow = window;
            detailsView.UpdateTask(selected, lastDetails);
            window.Show(this);
        }
        else
        {
            detailsView.UpdateTask(selected, lastDetails);
            if (detailsWindow.WindowState == FormWindowState.Minimized) detailsWindow.WindowState = FormWindowState.Normal;
            detailsWindow.Activate();
        }
    }

    private async Task RefreshDetails(List<MagnetTask> entries)
    {
        var view = detailsView;
        if (view == null) return;
        string requested = detailsId;
        var item = entries.FirstOrDefault(entry => entry.Id == requested || entry.PreviousId == requested);
        if (item == null)
        {
            lastDetails = null;
            view.UpdateTask(null, null);
            return;
        }
        if (item.Id != detailsId)
        {
            detailsId = item.Id;
            lastDetails = null;
        }
        view.UpdateTask(item, lastDetails);
        if (item.State == "waiting") return;
        if (item.State == "complete" && lastDetailsState == item.State && lastDetails != null &&
            lastDetails.PieceCount > 0 && !String.IsNullOrEmpty(lastDetails.Bitfield) && lastDetails.Id == item.Id) return;
        string id = item.Id;
        var details = await backend.Magnet.GetTransferDetailsAsync(id);
        if (closing || detailsView != view || detailsId != id) return;
        if (details != null)
        {
            lastDetails = details;
            lastDetailsState = item.State;
        }
        view.UpdateTask(item, lastDetails);
    }

    private void UpdateActions()
    {
        if (pause == null) return;
        start.Enabled = !busy;
        var item = SelectedTask();
        pause.Enabled = !busy && item != null && (item.State == "active" || item.State == "waiting");
        resume.Enabled = !busy && item != null && item.State == "paused";
        retry.Enabled = !busy && item != null && item.State == "error";
        detailsButton.Enabled = item != null;
        remove.Enabled = !busy && item != null;
        startQueue.Enabled = !busy && tasks.Rows.Count > 0;
        pauseQueue.Enabled = !busy && tasks.Rows.Count > 0;
    }

    private async Task ChangeTask(Func<string, Task> operation, bool manualPause = false, bool startsDownload = false)
    {
        var item = SelectedTask();
        if (item == null || busy) return;
        if (startsDownload && !CanStartQueue()) return;
        busy = true;
        UpdateActions();
        try
        {
            await operation(item.Id);
            if (manualPause && backend.Preferences.ScheduleHeldIds.Remove(item.Id)) backend.SaveSettings();
        }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally
        {
            busy = false;
            if (!closing) UpdateActions();
        }
        await RefreshTasks();
    }

    private static List<string> TaskFiles(MagnetTask item)
    {
        var files = new List<string>();
        if (String.IsNullOrWhiteSpace(item.Directory) || !Path.IsPathRooted(item.Directory)) return files;
        try
        {
            string directory = Path.GetFullPath(item.Directory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;
            IEnumerable<string> paths = item.FilePaths ?? new string[0];
            if (item.FilePaths == null && item.State == "complete" &&
                (item.Protocol == "HTTP" || item.Protocol == "HTTPS" || item.Protocol == "FTP") &&
                !String.IsNullOrEmpty(item.Name) && Path.GetFileName(item.Name) == item.Name)
                paths = new[] { Path.Combine(directory, item.Name) };
            foreach (var path in paths)
            {
                string full = Path.GetFullPath(path);
                if (!full.StartsWith(directory, StringComparison.OrdinalIgnoreCase) || !File.Exists(full)) continue;
                if ((File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) continue;
                files.Add(full);
            }
        }
        catch (ArgumentException) { }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return files.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }

    private async Task DeleteTaskFiles()
    {
        var item = SelectedTask();
        if (busy || item == null || (item.State != "complete" && item.State != "error")) return;
        busy = true;
        UpdateActions();
        try
        {
            var snapshot = await backend.Magnet.ListAsync();
            var current = snapshot.FirstOrDefault(task => task.Id == item.Id);
            if (current == null || (current.State != "complete" && current.State != "error"))
                throw new InvalidOperationException("任务状态已变化，请刷新后再试。");
            var files = TaskFiles(current);
            if (files.Count == 0) throw new FileNotFoundException("未找到此任务的本地文件。");
            var activePaths = new HashSet<string>(snapshot.Where(task => task.State != "complete" &&
                task.State != "error").SelectMany(TaskFiles), StringComparer.OrdinalIgnoreCase);
            if (files.Any(activePaths.Contains))
                throw new InvalidOperationException("文件仍有下载任务正在使用，请先结束相关任务。");
            string preview = String.Join("\n", files.Take(5));
            if (files.Count > 5) preview += "\n… 共 " + files.Count + " 个文件";
            if (MessageBox.Show(this, "将以下文件移入回收站？\n\n" + preview,
                "删除下载文件", MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            foreach (var file in files)
                Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile(file,
                    Microsoft.VisualBasic.FileIO.UIOption.AllDialogs,
                    Microsoft.VisualBasic.FileIO.RecycleOption.SendToRecycleBin,
                    Microsoft.VisualBasic.FileIO.UICancelOption.ThrowException);
            SetStatus("已将 " + files.Count + " 个文件移入回收站。");
        }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally { busy = false; if (!closing) UpdateActions(); }
    }

    private async Task ChangeQueue(bool run)
    {
        if (busy || !backend.EngineAvailable || (run && !CanStartQueue())) return;
        busy = true;
        UpdateActions();
        try
        {
            if (run) await backend.Magnet.ResumeAllAsync();
            else await backend.Magnet.PauseAllAsync();
            if (backend.Preferences.ScheduleHeldIds.Count > 0)
            {
                backend.Preferences.ScheduleHeldIds.Clear();
                backend.SaveSettings();
            }
            SetStatus(run ? "队列已启动。" : "队列已暂停。");
        }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally { busy = false; if (!closing) UpdateActions(); }
        await RefreshTasks();
    }

    private bool CanStartQueue()
    {
        var schedule = backend.Preferences.Schedule;
        if (!schedule.Enabled || schedule.RunsOn(DateTime.Now)) return true;
        SetStatus("当前在定时运行时段之外。可在「定时队列」调整运行时间。", true);
        return false;
    }

    private async Task ChooseTorrent()
    {
        if (busy) return;
        using (var dialog = new OpenFileDialog { Title = "打开 BT 种子", Filter = "BT 种子 (*.torrent)|*.torrent", Multiselect = true })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            await AddLinks(dialog.FileNames, false);
        }
    }

    private void SelectTaskOptions()
    {
        if (busy) return;
        using (var dialog = new TransferDialog(nextOptions))
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            nextOptions = dialog.Result;
            SetStatus(nextOptions.Queued ? "下一条任务将暂停加入队列。" : "任务选项将应用到下一条任务。");
        }
    }

    private async Task ChooseBatch()
    {
        if (busy) return;
        using (var dialog = new BatchDialog(link.Text))
        {
            if (dialog.ShowDialog(this) == DialogResult.OK) await AddLinks(dialog.Urls, false);
        }
    }

    private async Task ChooseSite()
    {
        if (busy) return;
        using (var dialog = new SiteGrabberDialog(link.Text))
        {
            if (dialog.ShowDialog(this) == DialogResult.OK) await AddLinks(dialog.SelectedUrls, false);
        }
    }

    private async Task ChangeSettings()
    {
        if (busy) return;
        using (var dialog = new DownloadSettingsDialog(backend.Preferences))
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
        }
        busy = true;
        UpdateActions();
        try
        {
            backend.SaveSettings();
            if (backend.EngineAvailable) await backend.ApplyLimitsAsync(true);
            SetStatus("下载设置已保存。");
        }
        catch (Exception error) { SetStatus(error.Message, true); }
        finally { busy = false; if (!closing) UpdateActions(); }
    }

    private async Task ChangeSchedule()
    {
        if (busy) return;
        using (var dialog = new ScheduleDialog(backend.Preferences.Schedule))
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            backend.Preferences.Schedule = dialog.Result;
        }
        TryAction(() =>
        {
            backend.SaveSettings();
            UpdateEngineStatus();
            SetStatus("定时队列设置已保存。");
        });
        await RefreshTasks();
    }

    private void ExportLinks()
    {
        var links = tasks.Rows.Cast<DataGridViewRow>().Select(row => ((MagnetTask)row.Tag).Source)
            .Where(value => !String.IsNullOrEmpty(value)).Distinct(StringComparer.Ordinal).ToArray();
        if (links.Length == 0) throw new InvalidOperationException("当前没有可导出的链接。");
        using (var dialog = new SaveFileDialog { Filter = "文本文件 (*.txt)|*.txt", FileName = "LinkPort-下载链接.txt" })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            File.WriteAllLines(dialog.FileName, links, new System.Text.UTF8Encoding(false));
            SetStatus(String.Format("已导出 {0} 条链接。", links.Length));
        }
    }

    private void EnableDrop(Control control)
    {
        control.AllowDrop = true;
        control.DragEnter += (sender, args) =>
        {
            if (args.Data.GetDataPresent(DataFormats.UnicodeText) || args.Data.GetDataPresent(DataFormats.FileDrop))
                args.Effect = DragDropEffects.Copy;
        };
        control.DragDrop += (sender, args) =>
        {
            var files = args.Data.GetData(DataFormats.FileDrop) as string[];
            if (files != null) link.Text = files.FirstOrDefault(path => path.EndsWith(".torrent", StringComparison.OrdinalIgnoreCase)) ?? "";
            else link.Text = (args.Data.GetData(DataFormats.UnicodeText) as string ?? "").Trim();
            link.Focus();
        };
    }

    private void ShowBrowserSetup()
    {
        string extension = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "browser-extension");
        string host = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "LinkPort.Native.exe");
        if (!File.Exists(Path.Combine(extension, "manifest.json")) || !File.Exists(host))
            throw new FileNotFoundException("请从完整解压的 LinkPort 文件夹运行，以使用浏览器接入。");
        var choice = MessageBox.Show(this,
            "点「确定」为当前 Windows 用户注册本机连接并打开扩展文件夹。\n\n" +
            "在 chrome://extensions 或 edge://extensions 加载 browser-extension 文件夹。安装后打开扩展，开启「自动弹出下载保存窗口」。",
            "浏览器接入 · Chrome / Edge", MessageBoxButtons.OKCancel, MessageBoxIcon.Information);
        if (choice != DialogResult.OK) return;
        using (var process = Process.Start(new ProcessStartInfo(host, "--register") {
            UseShellExecute = false, CreateNoWindow = true
        }))
        {
            if (process == null || !process.WaitForExit(10000) || process.ExitCode != 0)
                throw new IOException("浏览器连接注册失败。请检查当前用户对 LinkPort 目录和浏览器注册项的权限。");
        }
        OpenDirectory(extension);
        SetStatus("本机连接已注册。加载扩展后，可在扩展面板启用自动接管。");
    }

    private static void OpenDirectory(string destination)
    {
        using (Process process = Process.Start(new ProcessStartInfo(destination) { UseShellExecute = true })) { }
    }

    private void ChooseFolder()
    {
        using (var dialog = new FolderBrowserDialog { Description = "选择下载保存位置", SelectedPath = folder.Text })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            TryAction(() => { backend.DefaultDirectory = dialog.SelectedPath; folder.Text = backend.DefaultDirectory; });
        }
    }

    private void UpdateEngineStatus()
    {
        var schedule = backend.Preferences.Schedule;
        if (schedule.Enabled)
            engineStatus.Text = schedule.RunsOn(DateTime.Now) ? "定时队列 · 运行时段" : "定时队列 · 等待运行时段";
        else engineStatus.Text = backend.EngineAvailable ? "下载引擎已就绪" : "首次添加任务时配置下载引擎";
    }

    private void TryAction(Action action)
    {
        try { action(); }
        catch (Exception error) { SetStatus(error.Message, true); }
    }

    private void ReportEngineSetup(string message)
    {
        if (closing || !IsHandleCreated) return;
        if (InvokeRequired)
        {
            try { BeginInvoke(new Action<string>(ReportEngineSetup), message); }
            catch (InvalidOperationException) { }
        }
        else SetStatus(message);
    }

    private void SetStatus(string text, bool error = false)
    {
        if (closing) return;
        status.Text = text;
        status.ForeColor = error ? Color.FromArgb(158, 39, 51) : Muted;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !closing)
        {
            closing = true;
            refresh.Dispose();
            browserPoll.Dispose();
            tray.Dispose();
            trayMenu.Dispose();
            taskMenu.Dispose();
            if (brandMark != null) brandMark.Dispose();
            if (brandIcon != null) brandIcon.Dispose();
            if (browserSave != null) browserSave.Dispose();
            if (backend != null)
            {
                backend.SetupProgress -= ReportEngineSetup;
                backend.Dispose();
            }
        }
        base.Dispose(disposing);
    }
}
