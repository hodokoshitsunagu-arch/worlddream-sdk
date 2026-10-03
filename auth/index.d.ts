export interface AuthSession { accountId: string; sessionId: string; name: string; avatar: string | null; expiresAt: number }
export interface AuthClient {
  providers(): Promise<{providers: Array<{id: string; mode: 'redirect'|'evidence'}>}>;
  session(): Promise<{session: AuthSession|null}>;
  logout(): Promise<{session:null}>;
  login(provider: string, evidence: unknown): Promise<{session: AuthSession}>;
  link(provider: string, evidence: unknown): Promise<{session: AuthSession}>;
  authorize(provider: string, options?: {returnTo?: string; link?: boolean}): void;
}
export function createAuthClient(options?: {baseUrl?: string; fetchImpl?: typeof fetch; navigate?: (url:string)=>void}): AuthClient;
export function mountLoginPicker(options: {container: HTMLElement; client: AuthClient; link?:boolean; onEvidence?: (provider:string)=>Promise<unknown>; onLogin?: (result:{session:AuthSession})=>void; onError?: (error:Error)=>void; labels?: Record<string,string>}): {ready: Promise<void>; destroy():void};
export interface BrowserPlatform { id:'web'|'telegram'|'line'|'discord'|'wechat'; voiceMode:'webrtc'|'platform'|'text'; url(path:string):string; ready():Promise<BrowserPlatform>; evidence():Promise<unknown|null>; login(client:AuthClient,options?:{link?:boolean;returnTo?:string}):Promise<unknown|null>;openExternal(url:string):Promise<void>;destroy():void }
export function detectBrowserPlatform(options?:{location?:Pick<Location,'search'|'hash'>;userAgent?:string}):BrowserPlatform['id'];
export function createBrowserPlatform(options?:{platform?:BrowserPlatform['id'];global?:any;location?:Location;loadTelegram?:()=>Promise<any>;loadLine?:()=>Promise<any>;loadDiscord?:()=>Promise<any>;liffId?:string;discordClientId?:string;navigate?:(url:string)=>void}):BrowserPlatform;
export function mountTelegramLoginWidget(options:{container:HTMLElement;botUsername:string;onEvidence:(evidence:unknown)=>void;onError?:(error:Error)=>void;global?:Window;loadScript?:(script:HTMLScriptElement,root:HTMLElement)=>void}):{destroy():void};
