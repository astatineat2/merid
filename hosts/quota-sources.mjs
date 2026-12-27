import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {capture} from '../adapters/adapter-contract.mjs';
import {readSecondary} from './quota-assistant.mjs';

export const periods={go:['5h','week','month'],agy:['5h','week'],ping:['day','week','month'],now:['day','week'],personal:['day']};
const fail=reason=>{throw Object.assign(Error(reason),{reason})};
const check=ok=>{if(!ok)fail('format')};
const number=v=>Number.isFinite(v)&&v>=0&&v<=1e12;
function date(t){
  if(t==null||t===0)return null;
  const n=typeof t==='string'?Date.parse(t):t;
  check(Number.isSafeInteger(n)&&n>0&&n<8640000000000000);return n;
}
function row(key,used,limit,reset,unit){
  check(number(used)&&number(limit)&&limit>0);
  return {key,used,limit,reset:date(reset),unit};
}
export function manual(provider,input){
  check(Array.isArray(input?.rows)&&input.rows.length&&input.rows.length<=3);
  const rows=input.rows.map(w=>{
    check(periods[provider].includes(w.key));
    const percent=['agy','go'].includes(provider);
    check(!percent||w.used<=100);
    return row(w.key,w.used,percent?100:w.limit,w.reset,percent?'%':provider==='ping'?'$':'¥');
  });
  check(new Set(rows.map(w=>w.key)).size===rows.length);
  return [{name:'',end:date(input.end),rows}];
}
export function goPlans(data){
  return [{name:'',rows:['rolling','weekly','monthly'].map((k,i)=>{
    const w=data?.usage?.[k];
    check(w&&number(w.percent)&&w.percent<=100&&['ok','rate-limited'].includes(w.status));
    return {...row(periods.go[i],w.percent,100,w.resetsAt,'%'),blocked:w.status==='rate-limited'};
  })}];
}
export function nowPlans(data,at){
  check(data?.success===true&&Array.isArray(data.data?.subscriptions));
  const plans=[],ids=new Set();
  for(const item of data.data.subscriptions){
    const s=item?.subscription;
    check(s&&typeof s.status==='string');
    if(s.status!=='active')continue;
    check(number(s.end_time)&&(s.start_time==null||number(s.start_time)));
    const end=date(s.end_time*1000);
    check(end&&Number.isSafeInteger(s.id)&&!ids.has(s.id));
    if(end<=at||s.start_time*1000>at)continue;
    ids.add(s.id);
    const rows=[];
    for(const prefix of ['','weekly_']){
      const limit=s[prefix+'amount_total'],used=s[prefix+'amount_used'];
      if(limit===0||prefix&&limit==null)continue;
      check(number(limit)&&number(used));
      const reset=s[prefix+'next_reset_time'];
      rows.push(row(prefix?'week':'day',100*(used/limit),100,reset==null?null:reset*1000,'%'));
    }
    check(Object.hasOwn(s,'amount_total')||Object.hasOwn(s,'weekly_amount_total'));
    const title=item.plan_title||item.plan?.title||'套餐';
    plans.push({name:String(title).slice(0,38)+' · #'+s.id,end,rows});
  }
  check(plans.length<=10);return plans;
}
// Only provider-reported subscription windows count. Wallet, key limits and model costs are different.
export function pingPlans(data){
  if(data?.isValid===false)fail('auth');
  const s=data?.subscription;
  if(!s||data.mode==='restricted'||data.balance!=null)fail('subscription');
  check(data.mode==='unrestricted'&&data.isValid===true&&data.unit==='USD'&&typeof s==='object');
  const rows=[];
  for(const [key,prefix] of [['day','daily'],['week','weekly'],['month','monthly']]){
    const limit=s[prefix+'_limit_usd'];
    if(limit==null||limit===0)continue;
    rows.push(row(key,s[prefix+'_usage_usd'],limit,s[prefix+'_reset_at'],'$'));
  }
  if(!rows.length)fail('subscription');
  return [{name:'',rows,end:date(s.expires_at)}];
}
export function agyPlans(data){
  const groups=data?.command?.data?.groups;
  check(data?.status==='SUCCESS'&&Array.isArray(groups)&&groups.length&&groups.length<=6);
  return groups.map(g=>{
    const rows=['5h','weekly'].map((key,i)=>{
      const b=g.buckets.find(x=>x.window===key);
      check(b&&number(b.remaining_fraction)&&b.remaining_fraction<=1);
      return row(periods.agy[i],100-100*b.remaining_fraction,100,b.reset_time,'%');
    });
    return {name:String(g.name).slice(0,44),rows};
  });
}
async function agy(rt,identity){
  const {available,bin}=await rt.adapters.agy.health();
  if(!available)fail('cli');
  const run=async args=>{
    try{return await capture(bin,args,{timeout:18000,cwd:rt.home})}
    catch(e){
      if(/deadline exceeded|timed out|timeout/i.test(e.message))fail('agyTimeout');
      if(/not (signed|logged) in|no saved credentials|not authenticated/i.test(e.message))fail('agySignIn');
      throw e;
    }
  };
  async function who(){
    const mail=(await run(['login','--status'])).match(/Signed in as ([^\s]+@[^\s]+) \(Google OAuth\)/i)?.[1];
    if(!mail)fail('auth');
    return createHash('sha256').update(mail.toLowerCase()).digest('hex');
  }
  const before=await who();
  if(identity&&identity!==before)fail('other');
  const raw=await run(['usage','--json']);
  if(await who()!==before)fail('other');
  return {identity:before,plans:agyPlans(JSON.parse(raw))};
}
const endpoints={ping:'https://api.pingcodes.cc/v1/usage',go:'https://opencode.ai/inference/go/v1/usage',now:'https://nowcoding.ai/api/subscription/self'};
export async function query(provider,auth,at,request=fetch){
  const {key,user}=auth;
  if(!Object.hasOwn(endpoints,provider)||typeof key!=='string'||!/^[!-~]{8,4096}$/.test(key))fail('auth');
  if(provider==='ping'&&!/^sk-[A-Za-z0-9_.-]{8,}$/.test(key))fail('pingKey');
  const headers={Accept:'application/json',Authorization:'Bearer '+key};
  if(provider==='now'){
    if(!/^[1-9]\d{0,18}$/.test(user)||/^sk-/i.test(key))fail('auth');
    headers['New-Api-User']=user;
  }
  const r=await request(endpoints[provider],{headers,signal:AbortSignal.timeout(10000),redirect:'error',credentials:'omit',cache:'no-store'});
  if(!r.ok){await r.body?.cancel();if(provider==='ping'&&[404,405].includes(r.status))fail('subscription');fail([401,403].includes(r.status)?'auth':r.status===429?'rate':'network')}
  check(/application\/json/i.test(r.headers.get('content-type')));
  const chunks=[];let size=0;
  for await(const b of r.body){size+=b.length;check(size<=262144);chunks.push(b)}
  const data=JSON.parse(Buffer.concat(chunks).toString());
  return provider==='ping'?pingPlans(data):provider==='go'?goPlans(data):nowPlans(data,at);
}

// Only a local Windows dialog handles input. No secrets in console IPC, CLI arguments, files or logs.
const script=String.raw`
$ProgressPreference='SilentlyContinue'
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$x=[Console]::ReadLine()|ConvertFrom-Json
$enc=[Text.Encoding]::UTF8
$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser
$salt=$enc.GetBytes('warp-quota/'+$x.provider+'/'+$x.id)
if($x.sealed){
 $raw=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($x.sealed),$salt,$scope)
 [Console]::WriteLine($enc.GetString($raw))
}else{
 Add-Type -AssemblyName PresentationFramework
 $now=$x.provider -eq 'now'
 $ping=$x.provider -eq 'ping'
 $site=if($now){'Now Coding'}elseif($ping){'PingCodes'}else{'OpenCode Go'}
 $layout=@'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
  WindowStyle="None" AllowsTransparency="True" Background="Transparent" ResizeMode="NoResize"
  Width="494" SizeToContent="Height" WindowStartupLocation="CenterScreen" Topmost="True"
  UseLayoutRounding="True" FontFamily="Microsoft YaHei UI" FontSize="13" Foreground="#1c1e21">
 <Window.Resources>
  <Style TargetType="Button">
   <Setter Property="Padding" Value="16,8"/><Setter Property="Cursor" Value="Hand"/>
   <Setter Property="Background" Value="Transparent"/><Setter Property="Foreground" Value="#5f6368"/>
   <Setter Property="Template"><Setter.Value><ControlTemplate TargetType="Button">
    <Border Name="Surface" CornerRadius="8" Background="{TemplateBinding Background}" Padding="{TemplateBinding Padding}">
     <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
    </Border>
    <ControlTemplate.Triggers>
     <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="Surface" Property="Opacity" Value="0.8"/></Trigger>
     <Trigger Property="IsPressed" Value="True"><Setter TargetName="Surface" Property="Opacity" Value="0.65"/></Trigger>
    </ControlTemplate.Triggers>
   </ControlTemplate></Setter.Value></Setter>
  </Style>
  <Style TargetType="Border" x:Key="Field" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
   <Setter Property="BorderBrush" Value="#d8ddd9"/><Setter Property="BorderThickness" Value="1"/>
   <Setter Property="CornerRadius" Value="8"/><Setter Property="Padding" Value="9,8"/><Setter Property="Margin" Value="0,6,0,0"/>
   <Style.Triggers><Trigger Property="IsKeyboardFocusWithin" Value="True"><Setter Property="BorderBrush" Value="#14604e"/></Trigger></Style.Triggers>
  </Style>
 </Window.Resources>
 <Border CornerRadius="14" BorderThickness="1" BorderBrush="#e3e6e2" Background="White" Padding="22,18,22,20" Margin="13">
  <Border.Effect><DropShadowEffect BlurRadius="18" ShadowDepth="3" Opacity="0.18"/></Border.Effect>
  <StackPanel>
   <DockPanel Name="DragBar" Background="Transparent" Margin="0,0,0,16">
    <TextBlock DockPanel.Dock="Right" Foreground="#5f6368" FontSize="12" VerticalAlignment="Center">经纬  Merid</TextBlock>
    <TextBlock Name="Heading" FontSize="16" FontWeight="SemiBold"/>
   </DockPanel>
   <TextBlock Name="KeyName"/>
   <Border Style="{StaticResource Field}">
    <PasswordBox Name="KeyInput" BorderThickness="0" MaxLength="4096" FontSize="14" Height="20" VerticalContentAlignment="Center"/>
   </Border>
   <StackPanel Name="Extra" Margin="0,14,0,0">
    <TextBlock>数字用户 ID</TextBlock>
    <Border Style="{StaticResource Field}"><TextBox Name="UserInput" BorderThickness="0" MaxLength="19" Height="20" VerticalContentAlignment="Center" AutomationProperties.Name="数字用户 ID"/></Border>
   </StackPanel>
   <TextBlock Foreground="#5f6368" FontSize="12" Margin="0,10,0,0" TextWrapping="Wrap">仅用于查询订阅额度。验证成功后，由当前 Windows 用户加密保存。</TextBlock>
   <TextBlock Name="Hint" Foreground="#b42318" Margin="0,8,0,0" Visibility="Collapsed"/>
   <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,20,0,0">
    <Button IsCancel="True" Margin="0,0,6,0">取消</Button>
    <Button Name="Confirm" IsDefault="True" Foreground="White" Background="#14604e">验证并绑定</Button>
   </StackPanel>
  </StackPanel>
 </Border>
</Window>
'@
 $f=[Windows.Markup.XamlReader]::Parse($layout)
 $f.Title="经纬 · $site"
 $f.FindName('Heading').Text="绑定 $site"
 $f.FindName('DragBar').Add_MouseLeftButtonDown({$f.DragMove()})
 if(!$now){$f.FindName('Extra').Visibility='Collapsed'}
 $k=$f.FindName('KeyInput')
 $u=$f.FindName('UserInput')
 $hint=$f.FindName('Hint')
 $caption=if($now){'系统访问令牌'}elseif($ping){'Claude 分组 API Key（sk- 开头）'}else{'Go API Key'}
 $f.FindName('KeyName').Text=$caption
 [Windows.Automation.AutomationProperties]::SetName($k,$caption)
 $f.FindName('Confirm').Add_Click({
   if(!$k.Password.Trim()){$hint.Text="请填写$caption";[void]$k.Focus()}
   elseif($ping -and $k.Password.Trim() -cnotmatch '^sk-[A-Za-z0-9_.-]{8,}$'){$hint.Text='请使用 PingCodes API Key，请勿填写网页登录令牌';[void]$k.Focus()}
   elseif($now -and $u.Text.Trim() -notmatch '^[1-9][0-9]{0,18}$'){$hint.Text='请填写数字用户 ID';[void]$u.Focus()}
   else{$f.DialogResult=$true;return}
   $hint.Visibility='Visible'
 })
 Add-Type -Namespace Warp -Name QuotaDialog -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hwnd, int cmd);'
 $f.Add_Loaded({
   $handle=[Windows.Interop.WindowInteropHelper]::new($f).Handle
   [void][Warp.QuotaDialog]::ShowWindow($handle,9)
   [void]$f.Activate()
   [void]$k.Focus()
 })
 if($f.ShowDialog() -ne $true){exit 1}
 $json=@{key=$k.Password.Trim();user=$u.Text.Trim()}|ConvertTo-Json -Compress
 $k.Clear()
 [Console]::WriteLine([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($enc.GetBytes($json),$salt,$scope)))
}
`;
export function localVault({provider,id,sealed}){
  return new Promise((resolve,reject)=>{
    const failed=()=>reject(Object.assign(Error('vault'),{reason:'vault'}));
    if(process.platform!=='win32'||!Object.hasOwn(endpoints,provider))return failed();
    const shell=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const proc=execFile(shell,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {windowsHide:true,timeout:sealed?8000:90000,maxBuffer:32768},(err,out)=>{
        if(err||!out.trim())return failed();
        try{resolve(sealed?JSON.parse(out):out.trim())}catch{failed()}
      });
    proc.stdin.on('error',failed);proc.stdin.end(JSON.stringify({provider,id,sealed})+'\n');
  });
}
export async function pull(rt,account,now){
  const {provider}=account;
  if(provider==='agy'&&account.secondary){
    const helper=typeof account.secondary==='object'?account.secondary:rt.config?.quotaAssistant;
    const {identity,groups}=await readSecondary(account.identity,helper??{});
    return {identity,plans:agyPlans({status:'SUCCESS',command:{data:{groups}}})};
  }
  if(provider==='agy')return agy(rt,account.identity);
  if(!Object.hasOwn(endpoints,provider))fail('manual');
  const sealed=account.sealed||await localVault(account);
  const auth=await localVault({...account,sealed});
  return {sealed,plans:await query(provider,auth,now())};
}
