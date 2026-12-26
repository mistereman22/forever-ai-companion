// App window: a WinForms form hosting WebView2, compiled at runtime with the
// .NET Framework C# compiler that ships with Windows, like the tray helper.
// Keep the source C# 5: that compiler stops there. Needs the WebView2 SDK
// assemblies from windows\lib beside the exe.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        string url = null, icon = null, data = null, title = "Forever AI Companion";
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--icon") { if (i + 1 < args.Length) icon = args[++i]; }
            else if (args[i] == "--data") { if (i + 1 < args.Length) data = args[++i]; }
            else if (args[i] == "--title") { if (i + 1 < args.Length) title = args[++i]; }
            else if (url == null) url = args[i];
        }
        if (url == null) return 2;
        bool fresh;
        using (var once = new Mutex(true, "ForeverAICompanionHost", out fresh))
        {
            // Another host window is open: show it instead of opening a second.
            if (!fresh)
            {
                IntPtr h = FindWindow(null, title);
                if (h != IntPtr.Zero) PostMessage(h, 0x0400, IntPtr.Zero, IntPtr.Zero);
                return 0;
            }
            Application.EnableVisualStyles();
            SetProcessDPIAware();
            Application.Run(new MainWindow(url, icon, data, title));
        }
        return 0;
    }

    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
}

internal sealed class MainWindow : Form
{
    private const int ShowAppMsg = 0x0400;
    private readonly string _url;
    private readonly string _data;
    private WebView2 _web;
    private System.Threading.Timer _watchdog;
    private int _missed;
    private bool _exiting;

    public MainWindow(string url, string icon, string data, string title)
    {
        _url = url;
        _data = data;
        Text = title;
        int w = 1280, h = 720;
        try
        {
            Match m = Regex.Match(File.ReadAllText(SizeFile()), @"""w"":(\d+),""h"":(\d+)");
            if (m.Success) { w = int.Parse(m.Groups[1].Value); h = int.Parse(m.Groups[2].Value); }
        }
        catch { }
        ClientSize = new Size(w, h);
        MinimumSize = new Size(640, 420);
        StartPosition = FormStartPosition.CenterScreen;
        ShowInTaskbar = true;
        BackColor = Color.FromArgb(0x0E, 0x11, 0x16);
        if (icon != null && File.Exists(icon)) { try { Icon = new Icon(icon); } catch { } }
        Load += OnLoad;
        FormClosing += OnClosing;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1;
            if (DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int)) != 0)
                DwmSetWindowAttribute(Handle, 19, ref dark, sizeof(int));
            // Match the app header (#0a0c10) on Windows 11 (COLORREF is 0x00BBGGRR).
            int caption = 0x00100C0A;
            DwmSetWindowAttribute(Handle, 35, ref caption, sizeof(int));
        }
        catch { }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    private static string SizeFile()
    {
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ForeverAICompanion");
        Directory.CreateDirectory(dir);
        return Path.Combine(dir, "window.json");
    }

    private async void OnLoad(object sender, EventArgs e)
    {
        _web = new WebView2();
        _web.Dock = DockStyle.Fill;
        _web.DefaultBackgroundColor = Color.FromArgb(0x0E, 0x11, 0x16);
        Controls.Add(_web);
        try
        {
            string userData = _data ?? Path.Combine(Path.GetTempPath(), "ForeverAICompanion-webview");
            var env = await CoreWebView2Environment.CreateAsync(null, userData, null);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (Exception ex)
        {
            MessageBox.Show("WebView2 could not start:\n" + ex.Message +
                "\n\nInstall the Microsoft Edge WebView2 Runtime and start the app again.",
                Text);
            Application.Exit();
            return;
        }
        var core = _web.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        // The page hides browser-only workarounds behind this flag (it already
        // does for the Mac app's own window).
        await core.AddScriptToExecuteOnDocumentCreatedAsync("window.__faicNative = true;");
        core.NewWindowRequested += (s, a) =>
        {
            try { Process.Start(new ProcessStartInfo(a.Uri) { UseShellExecute = true }); } catch { }
            a.Handled = true;
        };
        core.DocumentTitleChanged += (s, a) => { if (core.DocumentTitle.Length > 0) Text = core.DocumentTitle; };
        core.Navigate(_url);
        StartWatchdog();
    }

    // The window belongs to the app process: when the local server goes away,
    // the window goes with it.
    private void StartWatchdog()
    {
        _watchdog = new System.Threading.Timer(delegate
        {
            bool alive = true;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(_url + "api/ping");
                req.Timeout = 1500;
                using (var res = (HttpWebResponse)req.GetResponse()) alive = res.StatusCode == HttpStatusCode.OK;
            }
            catch { alive = false; }
            _missed = alive ? 0 : _missed + 1;
            if (_missed >= 3) { _exiting = true; BeginInvoke(new MethodInvoker(Application.Exit)); }
        }, null, 3000, 2000);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == ShowAppMsg)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Show();
            Activate();
            return;
        }
        base.WndProc(ref m);
    }

    private void OnClosing(object sender, FormClosingEventArgs e)
    {
        if (_exiting) return;
        // Save the client area: the constructor reads the number as ClientSize,
        // so saving window bounds adds the frame on every open-close cycle.
        // RestoreBounds is not refreshed by user drags, so read the live
        // Bounds while normal; a state change is what refreshes it.
        try
        {
            Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            int fw = Width - ClientSize.Width, fh = Height - ClientSize.Height;
            File.WriteAllText(SizeFile(), "{\"w\":" + (r.Width - fw) + ",\"h\":" + (r.Height - fh) + "}");
        }
        catch { }
        // Tell the app the window closed: the tray question, the "keep
        // running" hint and quit-on-close all follow this event.
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(_url + "api/native-window-closed");
            req.Method = "POST";
            req.Timeout = 1500;
            req.ContentLength = 0;
            req.Headers["x-forever-ai-companion"] = "1";
            using (var res = (HttpWebResponse)req.GetResponse()) { }
        }
        catch { }
    }
}
