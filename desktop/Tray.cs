using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Diagnostics;
using System.Globalization;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Interop;
using System.Windows.Threading;
using System.Collections.Generic;
using Forms = System.Windows.Forms;
using Data = System.Collections.Generic.Dictionary<string,object>;

internal sealed class Tray {
    static readonly string Root=Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\')).FullName;
    readonly Application app;
    readonly Window win;
    readonly PanelApi api;
    readonly DispatcherTimer timer=new DispatcherTimer();
    ShellIcon shell;
    Data integration, network, catalog, lines, last;
    string sourceId="", regionId="";
    bool edited;
    Data DefaultInfo(){return Items(network,"linePolicies").FirstOrDefault(p=>S(p,"id")=="default");}
    Data Rule(){return D(DefaultInfo(),"policy");}
    IEnumerable<string> Excluded(){
        var values=PanelApi.Value(Rule(),"exclude") as System.Collections.IEnumerable ?? new object[0];
        return values.OfType<string>();
    }
    string mode="", node="";
    bool busy, loading, polling, closing, modal;
    int seconds;
    LinkState connection;
    bool activeAtLastRead;
    DateTime hiddenAt, measured;
    static string S(Data d,string k){return PanelApi.Str(d,k);}
    static bool Y(Data d,string k){return PanelApi.Yes(d,k);}
    static Data D(Data d,string k){return PanelApi.Child(d,k);}
    static IEnumerable<Data> Items(Data d,string k){
        return (PanelApi.Value(d,k) as System.Collections.IEnumerable ?? new object[0]).OfType<Data>();
    }
    static Brush ColorOf(string hex) {return (Brush)new BrushConverter().ConvertFromString(hex);}
    T Find<T>(string id) where T:class {return (T)win.FindName(id);}
    Button B(string id){return Find<Button>(id);}
    TextBlock T(string id){return Find<TextBlock>(id);}
    static string Asset(string name) {return Path.Combine(Root,"ui","brand",name);}
    static void Record(string line) {
        try {
            var dir=Path.Combine(Root,"data","state");
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir,"tray-status.txt"),DateTime.Now.ToString("s")+" "+line);
        } catch { }
    }
    [STAThread] static int Main(string[] args) {
        bool snapshot=args.Length==1 && args[0]=="--snapshot", first;
        using(var mutex=new Mutex(true,@"Local\LuoJie.Desktop."+ (snapshot ? "test" : "tray"),out first)) {
            if(!first) return 0;
            try {
                var app=new Application { ShutdownMode=ShutdownMode.OnExplicitShutdown };
                var tray=new Tray(app);
                app.Startup+=async (sender,e)=>{
                    if(snapshot) {
                        try {await tray.Snapshot(); app.Shutdown(0);}
                        catch(Exception ex){Console.Error.WriteLine(ex.ToString());app.Shutdown(2);}
                    } else tray.Register();
                };
                return app.Run();
            } catch(Exception ex){
                if(snapshot) Console.Error.WriteLine(ex.ToString()); else Record("error "+ex.GetType().Name);
                return 1;
            }
        }
    }
    Tray(Application application) {
        app=application;
        string config=Path.Combine(Root,"data","settings.json");
        var settings=File.Exists(config)?PanelApi.Parse(File.ReadAllText(config)):new Data();
        api=new PanelApi(Root,Convert.ToInt32(PanelApi.Value(settings,"uiPort")??19099));
        using(var stream=typeof(Tray).Assembly.GetManifestResourceStream("Tray.xaml"))
            win=(Window)XamlReader.Load(stream);
        Find<Image>("Logo").Source=new BitmapImage(new Uri(Asset("favicon-32.png")));
        B("HideMini").Click+=delegate {Hide();};
        B("Panel").Click+=delegate {OpenPanel();};
        B("PlanAlert").Click+=delegate {OpenPanel(true);};
        B("Test").Click+=delegate {Change("test",null);};
        B("Provider").Click+=delegate {ShowOptions(true);};
        B("Region").Click+=delegate {ShowOptions(false);};
        B("Power").Click+=delegate {Change("power",null);};
        B("Tun").Click+=delegate {Change("tun",null);};
        foreach(string key in new[]{"Rule","Global","Direct"}) {
            string target=key.ToLowerInvariant();
            B(key).Click+=delegate {Change("mode",target);};
        }
        win.Deactivated+=delegate {if(!modal)Hide();};
        win.Closing+=(o,e)=>{if(!closing){e.Cancel=true;Hide();}};
        win.PreviewKeyDown+=(o,e)=>{if(e.Key==System.Windows.Input.Key.Escape) Hide();};
        win.SizeChanged+=delegate{if(win.IsVisible)Place();};
        timer.Interval=TimeSpan.FromSeconds(3);
        timer.Tick+=async delegate {
            if(busy || loading || modal || closing)return;
            seconds+=3;
            int interval=win.IsVisible?15:connection==LinkState.Lost?12:30;
            if(seconds>=interval){seconds=0;await Refresh();}
            else if(win.IsVisible)await Sample();
        };
    }
    string recordedState="";
    void LogStatus() {
        string state=(shell.Registered?"registered":"waiting")+" pid="+Process.GetCurrentProcess().Id+
            " session="+Process.GetCurrentProcess().SessionId+" state="+connection;
        if(recordedState!=state){Record(state);recordedState=state;}
    }
    void Register() {
        shell=new ShellIcon(Toggle,OpenPanel,delegate{
            closing=true; app.Shutdown();
        });
        var retry=new DispatcherTimer {Interval=TimeSpan.FromSeconds(5)};
        LogStatus();
        if(!shell.Registered) {
            retry.Tick+=delegate {shell.Retry();if(shell.Registered){LogStatus();retry.Stop();}};
            retry.Start();
        }
        app.SessionEnding+=delegate {closing=true;};
        app.Exit+=delegate {closing=true;timer.Stop();retry.Stop();shell.Dispose();Record("exited");};
        timer.Start();
        win.Dispatcher.BeginInvoke(new Action(async delegate {await Refresh();}));
    }
    void OpenPanel(){OpenPanel(false);}
    async void OpenPanel(bool subscriptions) {
        try {
            await api.Verify();
            string url=await api.PairUrl();
            Process.Start(new ProcessStartInfo(url+(subscriptions?"&page=subs":"")){UseShellExecute=true});
            Hide();
        } catch {if(!win.IsVisible)Toggle();Notice("面板服务暂时不可用，请稍后再试。");}
    }
    System.Drawing.Point anchor;
    void Place() {
        var area=Forms.Screen.FromPoint(anchor).WorkingArea;
        var source=PresentationSource.FromVisual(win);
        if(source==null || source.CompositionTarget==null) return;
        var tr=source.CompositionTarget.TransformFromDevice;
        double x=tr.M11,y=tr.M22;
        win.MaxHeight=Math.Max(200,area.Height*y-16);
        win.Left=Math.Max(area.Left*x+8,Math.Min(anchor.X*x-165,area.Right*x-338));
        win.Top=Math.Max(area.Top*y+8,Math.Min(anchor.Y*y-win.ActualHeight-12,area.Bottom*y-win.ActualHeight-8));
    }
    async void Toggle() {
        if(modal || DateTime.UtcNow-hiddenAt<TimeSpan.FromMilliseconds(240))return;
        if(win.IsVisible){Hide();return;}
        anchor=Forms.Cursor.Position; seconds=0; last=null; edited=false;
        Controls(false); Notice(""); T("Traffic").Text="↓ —    ↑ —";
        if(network!=null)Render();
        win.Left=-32000;win.Top=-32000;
        win.Show();win.UpdateLayout();Place();win.Activate();
        await Refresh();
    }
    void Hide() {
        if(!win.IsVisible)return;
        hiddenAt=DateTime.UtcNow;win.Hide();
    }
    void Notice(string text) {
        var el=T("Notice");
        el.Text=text.Length>100?text.Substring(0,100)+"…":text;
        el.Visibility=String.IsNullOrEmpty(text)?Visibility.Collapsed:Visibility.Visible;
    }
    void Controls(bool allow) {
        var c=D(integration,"computer");
        bool enabled=allow && !busy && !Y(network,"preview") && c!=null && !Y(c,"busy");
        B("Power").IsEnabled=enabled && PanelApi.PowerAction(integration)!=null;
        B("Tun").IsEnabled=enabled && PanelApi.TunAction(integration)!=null && (mode=="rule" || mode=="" || PanelApi.Tun(integration));
        B("Power").ToolTip=B("Power").IsEnabled?"控制 Windows 和应用代理":"请在主面板检查接入设置";
        B("Test").IsEnabled=enabled && Y(D(network,"engine"),"healthy");
        Find<StackPanel>("Nodes").IsEnabled=B("Test").IsEnabled && mode!="direct" && !Y(DefaultInfo(),"locked");
        Find<Grid>("Choices").IsEnabled=Find<StackPanel>("Nodes").IsEnabled;
        foreach(string key in new[]{"Rule","Global","Direct"})
            B(key).IsEnabled=B("Test").IsEnabled && mode!="" && S(network,"routingMode")!="" && mode!=key.ToLowerInvariant() && !PanelApi.Tun(integration) && !Y(network,"protectedExit");
    }
    async Task Refresh() {
        if(loading || busy)return;
        loading=true;
        try {
            await api.Verify();
            var access=api.Integration(); var overview=api.Read("network/overview");
            var list=api.Read("network/lines");
            await Task.WhenAll(access,overview,list);
            integration=access.Result; network=overview.Result; catalog=list.Result;
            if(integration==null || D(network,"engine")==null)throw new InvalidDataException();
            if(closing)return;
            UpdateConnection();
            if(win.IsVisible || shell==null){Render(); Controls(true); await Sample();}
        } catch(Exception failure) {
            if(closing)return;
            if(shell==null)throw new InvalidOperationException("Snapshot failed",failure);
            Paint(activeAtLastRead?LinkState.Lost:LinkState.Idle,"面板未连接","");
            Controls(false);integration=null;catalog=null;network=null;last=null;
            Find<StackPanel>("Nodes").Children.Clear();
            T("Traffic").Text="稍后自动重试";
            T("PolicyHint").Text="暂时无法读取线路";
            T("ProviderName").Text="订阅未知"; T("RegionName").Text="地区未知";
            B("Power").Tag=B("Tun").Tag="off";
            B("Power").Visibility=Visibility.Visible;
            T("TunHint").Text=T("ModeHint").Text="状态未知";
            foreach(string k in new[]{"Rule","Global","Direct"}) B(k).Tag="";
        } finally {loading=false;}
    }
    static string Speed(double v) {
        if(v<0 || Double.IsNaN(v))return "—";
        return v<1024 ? v.ToString("0")+" B/s" : v<1048576 ? (v/1024).ToString("0.#")+" KB/s" : (v/1048576).ToString("0.0")+" MB/s";
    }
    async Task Sample() {
        if(polling)return;
        if(connection!=LinkState.Online) {
            last=null;
            T("Traffic").Text=connection==LinkState.Lost?"等待连接恢复":"↓ —    ↑ —";
            return;
        }
        polling=true;
        try {
            var data=D(await api.Read("traffic"),"live");
            if(connection!=LinkState.Online)return;
            var stamp=DateTimeOffset.Parse(S(data,"at"),CultureInfo.InvariantCulture);
            if(Math.Abs((DateTimeOffset.UtcNow-stamp).TotalSeconds)>30)throw new InvalidDataException();
            if(last==null)T("Traffic").Text="↓ —    ↑ —";
            else {
                double dt=(stamp-DateTimeOffset.Parse(S(last,"at"),CultureInfo.InvariantCulture)).TotalSeconds;
                if(dt>0 && dt<=30) {
                    Func<string,string> rate=k=>Speed((Convert.ToDouble(PanelApi.Value(data,k))-Convert.ToDouble(PanelApi.Value(last,k)))/dt);
                    T("Traffic").Text="↓ "+rate("downloadTotal")+"   ↑ "+rate("uploadTotal");
                } else if(dt!=0)T("Traffic").Text="↓ —    ↑ —";
            }
            last=data;
        } catch {last=null; T("Traffic").Text="暂无近期流量数据";}
        finally {polling=false;}
    }
    void UpdateConnection() {
        var route=D(network,"route");
        var leaf=Items(catalog,"rows").FirstOrDefault(n=>S(n,"name")==S(route,"node"));
        activeAtLastRead=PanelApi.Selected(integration)||PanelApi.Tun(integration);
        string reason;
        var state=PanelApi.Connection(integration,network,leaf,out reason);
        Paint(state,reason,PanelApi.PlanNotice(Items(network,"subscriptions")));
    }
    void Paint(LinkState state,string reason,string notice) {
        connection=state;
        bool online=state==LinkState.Online,lost=state==LinkState.Lost;
        var accent=ColorOf(online?"#5AE3AE":lost?"#FF8889":"#B4BDCC");
        var hero=Find<Border>("Hero");
        hero.Background=ColorOf(online?"#192F2B":lost?"#382328":"#252830");
        hero.BorderBrush=ColorOf(online?"#285348":lost?"#65373E":"#383C46");
        Find<Border>("Signal").Background=accent;
        Find<System.Windows.Shapes.Path>("SignalMark").Data=Geometry.Parse(
            online?"M 0,4 L 3.2,7.2 L 9,0.8":lost?"M 1,1 L 7,7 M 7,1 L 1,7":"M 0,4 L 8,4");
        T("Headline").Text=online?"已连通":lost?"已断线":"未连通";
        T("Headline").Foreground=accent;
        T("ConnectionDetail").Text=reason;
        B("PlanAlert").Visibility=notice==""?Visibility.Collapsed:Visibility.Visible;
        T("PlanText").Text=notice;
        if(shell!=null){shell.Update(state,notice==""?reason:reason+" · "+notice);LogStatus();}
    }
    void ShowOptions(bool source) {
        if(busy || loading || network==null)return;
        var menu=ChoiceMenu(source);
        modal=true;menu.Closed+=delegate{modal=false;};menu.IsOpen=true;
    }
    ContextMenu ChoiceMenu(bool source) {
        var target=B(source?"Provider":"Region");
        var menu=new ContextMenu{PlacementTarget=target,Placement=System.Windows.Controls.Primitives.PlacementMode.Bottom,
            Style=(Style)win.FindResource("ChoicesMenu"),MinWidth=target.ActualWidth,MaxWidth=295};
        Action<string,string> add=(id,label)=>{
            var option=new MenuItem{Header=label,IsChecked=id==(source?sourceId:regionId),
                Style=(Style)win.FindResource("Option"),ToolTip=label};
            option.Click+=delegate{
                if(source)sourceId=id;else regionId=id;
                edited=true;Render();Find<ScrollViewer>("NodeScroll").ScrollToTop();
            };
            menu.Items.Add(option);
        };
        add("",source?"全部已启用订阅":"全部允许地区");
        foreach(var value in Items(network,source?"subscriptions":"regions")) {
            string id=S(value,"id");
            if(source ? !Y(value,"enabled") || !Y(value,"loaded") : Excluded().Contains(id))continue;
            add(id,S(value,"name"));
        }
        return menu;
    }
    bool Eligible(Data item) {
        if(sourceId!="" && !Items(item,"subscriptions").Any(x=>S(x,"id")==sourceId))return false;
        string region=S(item,"region");
        if(regionId!="" && regionId!=region || Excluded().Contains(region))return false;
        object max=PanelApi.Value(Rule(),"maxMultiplier"),factor=PanelApi.Value(item,"multiplier");
        return max==null || factor!=null && Convert.ToDouble(factor)<=Convert.ToDouble(max);
    }
    void Render() {
        var c=D(integration,"computer"); var route=D(network,"route");
        bool selected=PanelApi.Selected(integration), tun=PanelApi.Tun(integration);
        bool pending=tun && !Y(c,"active");
        var on=connection==LinkState.Online?"on":connection==LinkState.Lost?"lost":"idle";
        B("Power").Tag=selected?on:"off"; B("Tun").Tag=tun?on:"off";
        B("Power").Visibility=tun && !selected?Visibility.Collapsed:Visibility.Visible;
        T("TunHint").Text=pending?"点击还原原设置":tun?"已开启，关闭时还原":"可选 · 日常可保持关闭";
        mode=S(network,"routingMode"); node=S(route,"node");
        if(!tun && (mode=="direct" || mode=="global"))T("TunHint").Text="请先切回智能分流";
        foreach(string key in new[]{"Rule","Global","Direct"})
            B(key).Tag=key.ToLowerInvariant()==mode?"selected":"";
        T("ModeHint").Text=tun || Y(network,"protectedExit") ? "全机接管或独立出口期间锁定模式" : mode=="rule"?"国内与局域网直连，其他按规则分流":
            mode=="global"?"外网走代理，局域网和远控保持直连":
            mode=="direct"?"使用本地出口，代理监听保持开启":"当前服务不支持切换分流模式";
        var list=Find<StackPanel>("Nodes"); list.Children.Clear();
        if(!edited){sourceId=S(Rule(),"subscriptionId");regionId=S(Rule(),"region");}
        var sub=Items(network,"subscriptions").FirstOrDefault(s=>S(s,"id")==sourceId);
        var area=Items(network,"regions").FirstOrDefault(r=>S(r,"id")==regionId);
        T("ProviderName").Text=(sourceId==""?"全部已启用订阅":sub==null?"订阅不可用":S(sub,"name"));
        T("RegionName").Text=(regionId==""?"全部允许地区":S(area,"name"));
        B("Provider").ToolTip=T("ProviderName").Text;
        B("Region").ToolTip=T("RegionName").Text;
        var available=Items(catalog,"rows").Where(Eligible).OrderByDescending(n=>S(n,"name")==node).ToList();
        bool automatic=S(route,"mode")=="automatic";
        string current=mode=="direct"?"直连":node;
        T("PolicyHint").Text=Y(DefaultInfo(),"locked")?"由独立出口管理":edited?"待应用 · 选择自动优选或下方节点":
            (Y(route,"blocked") || node=="REJECT" || node=="REJECT-DROP")?"没有已核验线路":
            node==""?"等待线路信息":(Y(route,"onBackup")?"备用 · ":automatic?"自动 · ":"固定 · ")+current;
        T("PolicyHint").ToolTip=T("PolicyHint").Text;
        if(available.Count>0)AddNode(list,"自动优选","",automatic && !edited,available.Count+" 个节点",false);
        bool fresh=(DateTime.UtcNow-measured).TotalSeconds<60;
        foreach(var item in available) {
            string name=S(item,"name");
            if(name=="" || name.StartsWith("ADP_") || name.StartsWith("AI_") ||
               new[]{"DIRECT","REJECT","CLASH_VERGE_7897","COMPATIBLE","PASS","GLOBAL"}.Contains(name))continue;
            var result=fresh ? Items(lines,"rows").FirstOrDefault(n=>S(n,"name")==name) : item;
            int ms;
            string delay=Int32.TryParse(S(result,"delay"),out ms) && ms>0 ? (fresh?"":"历史 ")+ms+" ms":fresh || S(result,"state")=="failed"?"无响应":"未测速";
            AddNode(list,name,name,!edited && !automatic && node==name,delay,ms>300 || ms<=0);
        }
        T("LineTitle").Text=mode=="direct"?"直连中 · 换线已暂停":list.Children.Count==0?"暂未读取到可选节点":"快速换线";
    }
    void AddNode(StackPanel list,string label,string key,bool selected,string detail,bool slow) {
        bool alert=selected && connection==LinkState.Lost;
        bool idle=selected && connection==LinkState.Idle;
        var panel=new DockPanel{VerticalAlignment=VerticalAlignment.Center};
        var right=new TextBlock {Text=detail,MaxWidth=108,TextTrimming=TextTrimming.CharacterEllipsis,
            FontSize=12,Foreground=ColorOf(alert?"#FF9B9D":slow?"#E8B678":"#A9B6C7"),VerticalAlignment=VerticalAlignment.Center};
        DockPanel.SetDock(right,Dock.Right); panel.Children.Add(right);
        var mark=new System.Windows.Shapes.Path{
            Data=Geometry.Parse(alert?"M 1,1 L 9,9 M 9,1 L 1,9":selected?"M 0,5 L 3.5,8.5 L 11,1":key==""?
                "M 6,0 L 7.7,4.3 L 12,6 L 7.7,7.7 L 6,12 L 4.3,7.7 L 0,6 L 4.3,4.3 Z":"M 1,9 L 1,8 M 5,9 L 5,5 M 9,9 L 9,2"),
            Stroke=ColorOf(alert?"#FF9096":idle?"#C0C9D7":selected?"#58DEAC":"#8A96AA"),StrokeThickness=selected?1.8:1.35,
            StrokeStartLineCap=PenLineCap.Round,StrokeEndLineCap=PenLineCap.Round,StrokeLineJoin=PenLineJoin.Round,
            VerticalAlignment=VerticalAlignment.Center,Width=14,Margin=new Thickness(0,0,6,0)};
        DockPanel.SetDock(mark,Dock.Left); panel.Children.Add(mark);
        panel.Children.Add(new TextBlock{Text=label,TextTrimming=TextTrimming.CharacterEllipsis,
            VerticalAlignment=VerticalAlignment.Center,Foreground=ColorOf(alert?"#FF9B9D":idle?"#E7ECF5":selected?"#6CE4B6":"#E3E7EE"),Margin=new Thickness(0,0,7,0)});
        var button=new Button{Content=panel,ToolTip=label,HorizontalContentAlignment=HorizontalAlignment.Stretch,
            Background=ColorOf(alert?"#382328":idle?"#303641":selected?"#1D3731":"#242831"),BorderBrush=ColorOf(alert?"#65373E":idle?"#4E5665":selected?"#305D4E":"#0AFFFFFF"),
            Height=34,Margin=new Thickness(0,2,0,2),Padding=new Thickness(9,3,9,3)};
        System.Windows.Automation.AutomationProperties.SetName(button,label);
        button.Click+=delegate {if(!selected)Change("node",key);};
        list.Children.Add(button);
    }
    bool Confirm(string text) {
        modal=true;
        try {return MessageBox.Show(win,text+"\n\n可能影响远控或自动化任务。确定继续吗？","络阶 · 确认网络更改",
            MessageBoxButton.YesNo, MessageBoxImage.Warning,MessageBoxResult.No)==MessageBoxResult.Yes;}
        finally {modal=false;}
    }
    async void Change(string key,string target) {
        if(busy || loading || integration==null)return;
        busy=true; Controls(false);Notice("");
        try {
            string endpoint=null, question="";
            object body=new Data();
            if(key=="power") {
                endpoint=PanelApi.PowerAction(integration);
                question=PanelApi.Selected(integration)?"还原接入前的代理设置，部分应用需要重新打开。":"备份并修改 Windows 系统代理和应用代理变量。";
            } else if(key=="tun") {
                endpoint=PanelApi.TunAction(integration);
                question=PanelApi.Tun(integration)?"关闭全机接管并还原网络设置。":"启用 TUN 虚拟网卡并修改整机网络路由。";
            } else if(key=="test") {
                endpoint="network/lines/test";
                body=new {url="https://www.gstatic.com/generate_204"};
            } else if(key=="mode") {
                endpoint="network/mode"; body=new {mode=target,expected=mode};
                question=target=="direct"?"切换至直连，普通外网请求将使用本地出口。":target=="global"?"外网统一走代理，保留远控、局域网和独立出口规则。":"恢复智能分流规则。";
            } else if(key=="node") {
                endpoint="network/lines/select";
                var options=new {subscriptionId=sourceId,region=regionId,
                    fallback=regionId!="" && Y(Rule(),"fallback"),failover=target!="" && Y(Rule(),"failover"),
                    exclude=Excluded().ToArray(),maxMultiplier=PanelApi.Value(Rule(),"maxMultiplier")};
                body=new {scope="default",mode=target==""?"automatic":"manual",name=target,policy=options};
                question=T("ProviderName").Text+" · "+T("RegionName").Text+"\n将默认出站切换至"+(target==""?"自动选线":target)+"，规则将重新加载。";
            }
            if(endpoint==null || (question!="" && !Confirm(question)))return;
            Notice(key=="test"?"正在测速…":"正在核对设置…");
            await api.Verify();
            var now=await api.Integration();
            if((key=="power" && endpoint!=PanelApi.PowerAction(now)) ||
               (key=="tun" && endpoint!=PanelApi.TunAction(now)) ||
               Y(D(now,"computer"),"busy") || (key=="mode" && PanelApi.Tun(now)))
                throw new InvalidOperationException("网络状态已变化，请重新确认。");
            var result=await api.Write(endpoint,body);
            if(key=="node")edited=false;
            if(key=="test"){lines=result;measured=DateTime.UtcNow;Notice("测速完成，未手动切线。");}
            else Notice(S(result,"message"));
        } catch(Exception ex) {
            Notice(ex is InvalidOperationException ? ex.Message : "操作结果未确认，请查看主面板。");
        } finally {busy=false;Controls(true);}
        await Refresh();
    }
    async Task Snapshot() {
        await Refresh();
        if(network==null || integration==null)
            throw new InvalidOperationException("No live data, nodes="+Items(catalog,"rows").Count());
        if(connection==LinkState.Online){await Task.Delay(3200);await Sample();}
        var frame=Find<Border>("Frame");
        frame.Measure(new Size(330,Double.PositiveInfinity));
        frame.Arrange(new Rect(0,0,330,frame.DesiredSize.Height)); frame.UpdateLayout();
        var scroller=Find<ScrollViewer>("NodeScroll");
        if(scroller.ScrollableHeight>0) {
            scroller.ScrollToEnd();frame.UpdateLayout();
            if(Math.Abs(scroller.ScrollableHeight-scroller.VerticalOffset)>1)
                throw new InvalidOperationException("Unable to scroll to final node");
            scroller.ScrollToTop();frame.UpdateLayout();
        }
        foreach(bool source in new[]{true,false}) {
            var menu=ChoiceMenu(source);
            menu.Measure(new Size(295,310));
            menu.Arrange(new Rect(menu.DesiredSize));menu.UpdateLayout();
            if(menu.Items.Count==0 || menu.ActualWidth<=0)throw new InvalidOperationException("Empty choices");
        }
        var bmp=new RenderTargetBitmap(330,(int)Math.Ceiling(frame.ActualHeight),96,96,PixelFormats.Pbgra32);
        bmp.Render(frame);
        var encoder=new PngBitmapEncoder();encoder.Frames.Add(BitmapFrame.Create(bmp));
        using(var file=File.Create("tray-preview.png"))encoder.Save(file);
        using(var icon=ShellIcon.Draw(connection))icon.Save("tray-icon.png",System.Drawing.Imaging.ImageFormat.Png);
        Console.WriteLine("state="+connection+" "+T("Headline").Text+" nodes="+Find<StackPanel>("Nodes").Children.Count+" height="+bmp.PixelHeight);
        Console.WriteLine("notice="+Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(T("PlanText").Text)));
    }
}
