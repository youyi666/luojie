using System;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using Forms = System.Windows.Forms;

internal enum LinkState { Idle, Online, Lost }

// A top-level, never-shown owner receives TaskbarCreated after Explorer restarts.
internal sealed class ShellIcon : Forms.NativeWindow, IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct IconData {
        public int size;
        public IntPtr owner;
        public uint id, flags, message;
        public IntPtr icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string tip;
        public uint state, mask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string info;
        public uint timeout;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string title;
        public uint options;
        public Guid guid;
        public IntPtr balloon;
    }
    [DllImport("shell32.dll",CharSet=CharSet.Unicode)]
    static extern bool Shell_NotifyIcon(uint action, ref IconData data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern int RegisterWindowMessage(string name);
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr handle);
    const int Callback = 0x8001;
    readonly int restart = RegisterWindowMessage("TaskbarCreated");
    IconData data;
    readonly Forms.ContextMenuStrip menu = new Forms.ContextMenuStrip();
    readonly Action toggle;
    public bool Registered {get; private set;}
    LinkState state;
    bool disposed;
    // Keep the brand mark in the upper left and draw the status at icon
    // resolution. A distinct glyph remains visible without color at 16 px.
    internal static Bitmap Draw(LinkState status) {
        var bitmap=new Bitmap(32,32,PixelFormat.Format32bppArgb);
        using(var g=Graphics.FromImage(bitmap)) {
            g.SmoothingMode=SmoothingMode.AntiAlias;
            Color accent=status==LinkState.Online ? Color.FromArgb(74,222,155) :
                status==LinkState.Lost ? Color.FromArgb(255,111,113) : Color.FromArgb(179,185,197);
            using(var paper=new SolidBrush(accent))
            using(var tile=new GraphicsPath()) {
                tile.AddArc(0,0,12,12,180,90); tile.AddArc(15,0,12,12,270,90);
                tile.AddArc(15,15,12,12,0,90); tile.AddArc(0,15,12,12,90,90);tile.CloseFigure();
                g.FillPath(paper,tile);
                using(var ink=new SolidBrush(Color.FromArgb(21,27,34))) {
                    g.FillPolygon(ink,new[]{new Point(5,5),new Point(10,5),new Point(16,11),new Point(11,11)});
                    g.FillPolygon(ink,new[]{new Point(5,20),new Point(10,20),new Point(16,14),new Point(11,14)});
                    g.FillPolygon(Brushes.White,new[]{new Point(18,9),new Point(22,13),new Point(18,17),new Point(14,13)});
                    g.FillEllipse(ink,12,12,20,20);
                }
            }
            using(var pen=new Pen(accent,3.2f)) {
                pen.StartCap=pen.EndCap=LineCap.Round; pen.LineJoin=LineJoin.Round;
                if(status==LinkState.Online)
                    g.DrawLines(pen,new[]{new Point(17,22),new Point(21,26),new Point(27,18)});
                else if(status==LinkState.Lost) {
                    g.DrawLine(pen,18,18,26,26);g.DrawLine(pen,26,18,18,26);
                } else g.DrawLine(pen,17,22,27,22);
            }
        }
        return bitmap;
    }
    public void Update(LinkState next,string reason) {
        if(disposed)return;
        string tip="络阶 · "+(next==LinkState.Online?"已连通":next==LinkState.Lost?"已断线":"未连通")+" · "+reason;
        if(tip==data.tip && state==next){Retry();return;}
        IntPtr previous=IntPtr.Zero;
        if(next!=state) {
            using(var image=Draw(next)) {
                var replacement=image.GetHicon();
                previous=data.icon;data.icon=replacement;
            }
            state=next;
        }
        data.tip=tip;
        try {
            if(Registered)Registered=Shell_NotifyIcon(1,ref data);
            Retry();
        } finally {if(previous!=IntPtr.Zero)DestroyIcon(previous);}
    }
    public ShellIcon(Action open, Action panel, Action exit) {
        toggle=open;
        CreateHandle(new Forms.CreateParams { Caption="LuoJie notification area" });
        using(var image=Draw(LinkState.Idle)) data.icon=image.GetHicon();
        data.size=Marshal.SizeOf(typeof(IconData)); data.owner=Handle;
        data.id=1; data.flags=7; data.message=Callback;
        data.tip="络阶 · 正在检查连接";
        menu.Items.Add("打开迷你窗",null,delegate {open();});
        menu.Items.Add("打开主面板",null,delegate {panel();});
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出托盘（保留代理）",null,delegate {exit();});
        Register();
    }
    void Register() {
        Registered=Shell_NotifyIcon(0,ref data) || Shell_NotifyIcon(1,ref data);
    }
    public void Retry() { if (!disposed && !Registered) Register(); }
    protected override void WndProc(ref Forms.Message m) {
        if (m.Msg==restart && restart!=0) Register();
        if (m.Msg==Callback) {
            switch((int)m.LParam & 0xffff) {
                case 0x202: case 0x400: case 0x401: toggle(); break;
                case 0x205: case 0x7b:
                    SetForegroundWindow(Handle);
                    menu.Show(Forms.Cursor.Position); break;
            }
        }
        base.WndProc(ref m);
    }
    public void Dispose() {
        if(disposed)return;
        disposed=true;
        Shell_NotifyIcon(2,ref data);
        menu.Dispose(); DestroyIcon(data.icon); DestroyHandle();
    }
}