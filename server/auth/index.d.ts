import type { IncomingMessage, ServerResponse } from 'node:http';
export interface VerifiedIdentity { subject:string; name:string; avatar?:string|null; legacyUid?:string; platformContext?:unknown; providerResult?:unknown }
export interface Session { accountId:string; sessionId:string; expiresAt:number; name?:string; avatar?:string|null; [key:string]:unknown }
export interface Provider { enabled():boolean; verify(evidence:unknown,context?:Record<string,unknown>):Promise<VerifiedIdentity|null>; authorize?(context:Record<string,string>):string }
export interface AccountStore {
  resolveVerifiedIdentity(identity:VerifiedIdentity & {provider:string}):Promise<{accountId:string; identityId:string}>;
  linkVerifiedIdentity(accountId:string,identity:VerifiedIdentity & {provider:string}):Promise<unknown>;
  linkVerifiedIdentityForSession(token:string,identity:VerifiedIdentity & {provider:string}):Promise<unknown>;
  createSession(accountId:string,options?:Record<string,unknown>):Promise<{token:string}>;
  readSession(token:string):Promise<Session|null>;
  revokeSession(token:string):Promise<boolean>;
}
export interface AuthFlow {
  login(input:{provider:string;evidence:unknown;context?:Record<string,unknown>}):Promise<{account:unknown;session:Session;token:string;providerResult?:unknown}>;
  link(input:{token:string;provider:string;evidence:unknown;context?:Record<string,unknown>}):Promise<unknown>;
  session(token:string):Promise<Session|null>; logout(token:string):Promise<boolean>; providerEnabled(provider:string):boolean;
}
export function createAuthFlow(options:{store:AccountStore;providers:Map<string,Provider>|Record<string,Provider>;onLogin?:(event:unknown)=>unknown}):AuthFlow;
export function createAuthHttp(options:{flow:AuthFlow;providers:Map<string,Provider>;origin:string;cookieName:string;allowedReturnPaths?:string[];allowLocalHttp?:boolean;maxBodyBytes?:number;onSessionRevoked?:(session:Session)=>Promise<unknown>}):{handle(req:IncomingMessage,res:ServerResponse):Promise<boolean>;readSession(req:IncomingMessage):Promise<Session|null>};
export function createHostIdentityAdapter(options:{verifyRequest:(req:IncomingMessage)=>Promise<unknown>;resolveSession:(verified:unknown)=>Promise<Session|null>;now?:()=>number}):(req:IncomingMessage)=>Promise<Session|null>;
export function createTelegramProvider(options:{enabled:()=>boolean;botToken:string;consumeEvidence:(key:string)=>boolean;allowDevEvidence?:boolean}):Provider;
export function createLineProvider(options:{enabled:()=>boolean;channelId:string;channelSecret:string;fetchImpl?:typeof fetch;apiBase?:string;allowDevEvidence?:boolean}):Provider;
export function createDiscordProvider(options:{enabled:()=>boolean;clientId:string;clientSecret:string;botToken?:string;apiBase?:string;fetchImpl?:typeof fetch;allowDevEvidence?:boolean}):Provider;
export function createWechatProvider(options:{enabled:()=>boolean;appId:string;appSecret:string;apiBase?:string;fetchImpl?:typeof fetch;allowDevEvidence?:boolean}):Provider;
export function createWebProviders(options?:{env?:Record<string,string|undefined>;fetchImpl?:typeof fetch;now?:()=>number}):Map<string,Provider>;
export function createConfiguredProviders(options?:{env?:Record<string,string|undefined>;fetchImpl?:typeof fetch;now?:()=>number}):Map<string,Provider>;
export interface PgPool {query(sql:string,values?:unknown[]):Promise<any>;connect():Promise<any>;end():Promise<void>}
export function migrateAccounts(pool:PgPool):Promise<void>;
export function openAccountStore(options:{pool:PgPool;closePool?:boolean}):Promise<AccountStore & {
  acquireControl(input:any):Promise<any>;transitionControl(input:any):Promise<any>;validateControl(input:any):Promise<any>;runWithControl(input:any,operation:any):Promise<any>;releaseControl(input:any):Promise<any>;accountIdForIdentityKey(key:string):Promise<string|null>;close():Promise<void>;
}>;
export function createControlConnections():{register(entry:any):void;unregister(id:string):boolean;revokeSession(sessionId:string):Promise<void>;[key:string]:any};
export function createWebLogin(options:Record<string,any>):{publicConfig():Record<string,string>;handle(req:IncomingMessage,res:ServerResponse,url:URL):Promise<boolean>};
