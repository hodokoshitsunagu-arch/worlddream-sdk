const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const root = path.resolve(__dirname, '..');
  const server = http.createServer(async (req,res) => {
    if (req.url === '/') { res.setHeader('content-type','text/html'); res.end('<main id="mount"></main>'); return; }
    try { res.setHeader('content-type','text/javascript'); res.end(await fs.readFile(path.join(root, new URL(req.url,'http://test').pathname))); }
    catch {res.statusCode=404;res.end();}
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath:process.env.CHROME_EXECUTABLE, headless:true });
    const page = await browser.newPage(); const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.route('https://telegram.org/js/telegram-widget.js?22', route => route.fulfill({contentType:'text/javascript',body:`
      const s=document.currentScript;window.widgetConfig=s.getAttribute('data-telegram-login');
      const cb=s.getAttribute('data-onauth').split('(')[0];
      const frame=document.createElement('iframe');s.parentElement.append(frame);
      window[cb]({id:123,first_name:'Telegram',hash:'controlled'});
    `}));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const result = await page.evaluate(async () => {
      const {createBrowserPlatform,detectBrowserPlatform,mountTelegramLoginWidget,mountLoginPicker}=await import('/auth/index.js');
      const check=(value,msg)=>{if(!value)throw Error(msg);};
      const container=document.querySelector('#mount');
      const before=Object.keys(window).filter(k=>k.startsWith('wdTelegram_'));
      let widget;
      const evidence=await new Promise((resolve,reject)=>{widget=mountTelegramLoginWidget({container,botUsername:'sample_bot',onEvidence:resolve,onError:reject});});
      check(evidence.id===123 && window.widgetConfig==='sample_bot','widget evidence/config');
      widget.destroy();check(!container.children.length,'widget DOM cleanup');
      check(Object.keys(window).filter(k=>k.startsWith('wdTelegram_')).length===before.length,'widget callback cleanup');
      const calls=[];const client={login:async(id,evidence)=>{calls.push([id,evidence]);return {session:{accountId:'account'}};},authorize:(...args)=>calls.push(args)};
      const tg=createBrowserPlatform({platform:'telegram',location:{hash:'',href:location.href},loadTelegram:async()=>({initData:'signed',ready(){},expand(){}})});
      await tg.login(client);check(calls.at(-1)[1].initData==='signed' && tg.voiceMode==='text','Mini App bridge');
      tg.destroy();let stopped=false;try{await tg.evidence();}catch{stopped=true;}check(stopped,'destroy guard');
      let initialized;
      const line=createBrowserPlatform({platform:'line',liffId:'liff-config',loadLine:async()=>({init:async({liffId})=>{initialized=liffId;},isLoggedIn:()=>true,getIDToken:()=> 'line-token'})});
      await line.login(client);check(initialized==='liff-config' && calls.at(-1)[1].kind==='id-token','LINE bridge');
      const discord=createBrowserPlatform({platform:'discord',discordClientId:'app',loadDiscord:async()=>({instanceId:'instance',ready:async()=>{},commands:{authorize:async(args)=>{check(args.client_id==='app','discord configured');return{code:'code'};}}})});
      await discord.login(client);check(calls.at(-1)[1].instanceId==='instance' && discord.voiceMode==='platform' && discord.url('/auth/me')==='/.proxy/auth/me','Activity bridge');
      const wx=createBrowserPlatform({platform:'wechat'});await wx.login(client,{returnTo:'/room'});check(calls.at(-1)[0]==='wechat' && wx.voiceMode==='text','WeChat redirect');
      check(detectBrowserPlatform({location:{search:'?frame_id=a&platform=desktop',hash:''},userAgent:''})==='discord','detection');
      let notified=0;
      const picker=mountLoginPicker({container,client:{...client,providers:async()=>({providers:[{id:'telegram',mode:'evidence'}]})},onEvidence:async()=>({initData:'signed'}),onLogin:()=>notified++});
      await picker.ready;container.querySelector('button').click();await new Promise(resolve=>setTimeout(resolve,0));check(notified===1,'picker completion callback');picker.destroy();
      let linked=0;
      const linker=mountLoginPicker({container,link:true,client:{...client,link:async()=>{linked++;return{session:{accountId:'account'}};},providers:async()=>({providers:[{id:'telegram',mode:'evidence'},{id:'google',mode:'redirect'}]})},onEvidence:async()=>({initData:'signed'})});
      await linker.ready;container.querySelector('button').click();await new Promise(resolve=>setTimeout(resolve,0));check(linked===1,'explicit evidence binding');
      container.querySelectorAll('button')[1].click();check(calls.at(-1)[1].link===true,'explicit redirect binding');linker.destroy();
      return 'PASS browser platform bridges: Telegram widget/Mini App, LIFF, Activity, WeChat redirect, voice modes, callback/DOM disposal, picker completion';
    });
    if(errors.length)throw Error(errors.join('\n'));console.log(result);
  } finally {if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));}
})().catch(error=>{console.error(error);process.exitCode=1;});
