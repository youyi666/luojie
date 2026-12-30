using System;
using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using Data = System.Collections.Generic.Dictionary<string,object>;

internal sealed class PanelApi {
    static JavaScriptSerializer Json() { return new JavaScriptSerializer{MaxJsonLength=4194304}; }
    readonly HttpClient http;
    readonly string rootId, keyFile;
    public readonly string Home;
    public PanelApi(string root, int port) {
        if (port<1 || port>65535) throw new InvalidDataException("面板端口无效");
        Home="http://127.0.0.1:"+port+"/";
        keyFile=Path.Combine(root,"data","state","panel-"+port+".key");
        using(var sha=SHA256.Create()) {
            var bytes=sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToLowerInvariant()));
            rootId=BitConverter.ToString(bytes,0,8).Replace("-","").ToLowerInvariant();
        }
        http=new HttpClient(new HttpClientHandler { UseProxy=false, AllowAutoRedirect=false, UseCookies=false });
        http.Timeout=TimeSpan.FromSeconds(45);
        http.MaxResponseContentBufferSize=4194304;
        http.DefaultRequestHeaders.Add("X-ADP","1");
    }
    public static object Value(Data map,string key) {
        object value;
        return map!=null && map.TryGetValue(key,out value) ? value : null;
    }
    public static Data Child(Data map,string key) {return Value(map,key) as Data;}
    public static string Str(Data map,string key) {return Convert.ToString(Value(map,key)) ?? "";}
    public static bool Yes(Data map,string key) {return true.Equals(Value(map,key));}
    public static Data Parse(string value) {return Json().Deserialize<Data>(value);}
    async Task<Data> Call(string endpoint, object body) {
        using(var request=new HttpRequestMessage(body==null ? HttpMethod.Get : HttpMethod.Post,Home+"api/"+endpoint)) {
            if(endpoint!="instance") request.Headers.Add("X-ADP-Token",File.ReadAllText(keyFile).Trim());
            if(body!=null) request.Content=new StringContent(Json().Serialize(body), Encoding.UTF8, "application/json");
            using(var response=await http.SendAsync(request)) {
                response.EnsureSuccessStatusCode();
                var result=Parse(await response.Content.ReadAsStringAsync());
                if(!Yes(result,"ok")) throw new InvalidOperationException(Str(result,"error"));
                return Child(result,"data") ?? new Data();
            }
        }
    }
    public Task<Data> Read(string endpoint) {return Call(endpoint,null);}
    public async Task<string> PairUrl() {
        var ticket=Str(await Write("pair",new Data()),"ticket");
        if(!System.Text.RegularExpressions.Regex.IsMatch(ticket,"^[a-f0-9]{64}$")) throw new InvalidDataException();
        return Home+"#pair="+ticket;
    }
    public async Task Verify() {
        var info=await Read("instance");
        if(Str(info,"app")!="ai-dev-proxy" || Str(info,"rootId")!=rootId)
            throw new InvalidOperationException("面板来自其他安装目录，未执行操作。");
    }
    public async Task<Data> Write(string endpoint,object body) {
        await Verify();
        return await Call(endpoint,body);
    }
    public static bool Selected(Data i) {
        var system=Child(i,"system");
        return Yes(system,"enabled") && Str(i,"proxy")!="" &&
            String.Equals(Str(system,"server"),Str(i,"proxy"),StringComparison.OrdinalIgnoreCase);
    }
    public static bool Tun(Data i) {
        var c=Child(i,"computer");
        return Yes(c,"active") || Yes(c,"restoreAvailable");
    }
    // Keep the tooltip free of provider names, URLs and raw download errors.
    // test/tray-smoke.cjs checks the leading reason against the web panel.
    enum Priority { Advisory, Refresh, Urgent }
    static string PlanReason(Data plan,out Priority priority) {
        var q=Child(plan,"quota");
        priority=Priority.Urgent;
        if(Yes(q,"expired"))return "已到期";
        long remaining,total;
        bool known=Int64.TryParse(Str(q,"remaining"),out remaining);
        if(known && remaining==0)return "流量已用完";
        if(Yes(plan,"loaded") && Str(plan,"count")=="0")return "未加载到节点";
        priority=Priority.Refresh;
        if(Str(plan,"lastError")!="")return "上次更新失败";
        priority=Priority.Advisory;
        int days;
        if(Int32.TryParse(Str(q,"daysLeft"),out days) && days>=0 && days<=7)
            return days==0?"今日到期":days+" 天内到期";
        if(known && remaining>0 && Int64.TryParse(Str(q,"total"),out total) &&
            remaining<=total/10 && Str(Child(q,"sources"),"remaining")!="node-name")
            return "剩余流量不超过 10%";
        return "";
    }
    public static string PlanNotice(IEnumerable<Data> plans) {
        string summary="";
        int count=0;
        bool current=false;
        Priority best=Priority.Advisory;
        foreach(var plan in plans) {
            if(!Yes(plan,"enabled"))continue;
            Priority priority;
            string reason=PlanReason(plan,out priority);
            if(reason=="")continue;
            count++;
            bool active=Yes(plan,"inUse");
            if(count>1 && (current!=active ? current : priority<=best))continue;
            current=active;
            best=priority;
            summary=(active?"当前订阅":"订阅")+reason;
        }
        return summary+(count>1?" · 共 "+count+" 份需关注":"");
    }
    // The switches describe ownership. A running core alone is not evidence
    // of a usable proxy path. Read the actual leaf (also during pin recovery).
    public static LinkState Connection(Data i,Data overview,Data leaf,out string reason) {
        var computer=Child(i,"computer");
        var system=Child(i,"system");
        var route=Child(overview,"route");
        var engine=Child(overview,"engine");
        bool full=Yes(computer,"active");
        if(!full && Yes(computer,"restoreAvailable")) {
            reason="接管待恢复"; return LinkState.Lost;
        }
        if(!full && !Selected(i)) {
            reason=!(Value(system,"enabled") is bool)?"未确认系统设置":
                Yes(system,"enabled")?"使用其他代理":"系统代理已关闭";
            return LinkState.Idle;
        }
        if(!Yes(engine,"healthy") || false.Equals(Value(engine,"running"))) {
            reason="代理内核未响应";return LinkState.Lost;
        }
        if(Str(overview,"routingMode")=="direct" || Str(route,"node")=="DIRECT") {
            reason="直连模式";return LinkState.Idle;
        }
        if(Yes(route,"blocked") || Str(route,"node")=="REJECT" || Str(route,"node")=="REJECT-DROP") {
            reason="没有可用出口";return LinkState.Lost;
        }
        if(false.Equals(Value(route,"resolved")) || String.IsNullOrEmpty(Str(route,"node"))) {
            reason="线路不可用";return LinkState.Lost;
        }
        if(leaf==null || Str(leaf,"name")!=Str(route,"node")) {
            reason="未确认当前线路";return LinkState.Idle;
        }
        int delay;
        bool measured=Int32.TryParse(Str(leaf,"delay"),out delay);
        if(Str(leaf,"state")=="failed" || (measured && delay<=0) || false.Equals(Value(leaf,"alive"))) {
            reason="当前线路无响应";return LinkState.Lost;
        }
        if(!measured || Str(leaf,"state")!="responsive") {
            reason="等待线路检测";return LinkState.Idle;
        }
        reason=Yes(route,"onBackup")?"备用线路":full?"TUN 全机接管":"系统代理";
        return LinkState.Online;
    }
    public static string PowerAction(Data i) {
        var system=Child(i,"system"); var app=Child(i,"applications"); var computer=Child(i,"computer");
        if(!(Value(system,"enabled") is bool) || app==null || computer==null || Yes(computer,"busy") ||
           Tun(i) || Yes(app,"pending") || Str(i,"proxy")=="") return null;
        if(!Selected(i)) {
            if(Yes(system,"enabled") || Yes(app,"restoreAvailable") || Yes(system,"autoConfigPresent")) return null;
            return "access/applications/apply";
        }
        if(Yes(app,"restoreAvailable") && Yes(app,"systemMatches")) return "access/applications/restore";
        if(Yes(system,"managed")) return "access/system/restore";
        return null;
    }
    public static string TunAction(Data i) {
        var c=Child(i,"computer");
        if(!(Value(c,"active") is bool) || Yes(c,"busy")) return null;
        return Tun(i) ? "computer/stop" : "computer/start";
    }
    public async Task<Data> Integration() {
        return Child(await Read("access/status"),"integration");
    }
}
