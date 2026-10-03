import type { MediaAuthorization } from '../../room/index.js';
export const LIVEKIT_CLIENT_VERSION:'2.22.3';
export const LIVEKIT_SERVER_VERSION:'2.19.0';
export const MEDIA_TOKEN_TTL_SECONDS:60;
export interface MediaContext {room:{id:string;[key:string]:unknown};member:{id:string;micRole?:boolean;mediaEpoch?:string;[key:string]:unknown}}
export interface MediaService { readonly available:boolean;readonly provider:string;issue(context:MediaContext):Promise<MediaAuthorization>;revoke(context:MediaContext):Promise<unknown> }
export function createUnavailableMediaService(reason?:string):MediaService;
export function createLiveKitMediaService(options:{serverUrl:string;apiKey:string;apiSecret:string;tokenTtlSeconds?:number;roomService?:{removeParticipant(...args:any[]):Promise<unknown>};clock?:{now():number}}):MediaService;
export function createMediaServiceFromEnv(env?:Record<string,string|undefined>,options?:Record<string,unknown>):MediaService;
