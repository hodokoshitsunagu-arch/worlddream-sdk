import type { RoomClient,RoomSnapshot,MediaAuthorization } from '../room/index.js';
export const LIVEKIT_BROWSER_SDK_VERSION:'2.22.3';
export const VOICE_PROVIDER_CATALOG:Readonly<Record<string,Readonly<{available:boolean;implemented:boolean}>>>;
export interface VoiceState { connection:string;microphone:string;playback:string;receivingAudio:boolean;remoteAudioTracks:number;speaking:boolean;errorCode:string|null;canPublish?:boolean }
export interface VoiceProvider { readonly state:VoiceState;readonly canPublish:boolean;subscribe(listener:(state:VoiceState)=>void):()=>unknown;connect():Promise<VoiceState>;setMicrophoneIntent(enabled:boolean):Promise<VoiceState>;activatePlayback():Promise<VoiceState>;disconnect():Promise<void> }
export class LiveKitVoiceProvider implements VoiceProvider {
  constructor(options:{authorize:()=>Promise<MediaAuthorization>;loadSdk?:()=>Promise<any>;documentRef?:Document});
  readonly state:VoiceState; readonly canPublish:boolean;
  subscribe(listener:(state:VoiceState)=>void):()=>unknown;
  connect():Promise<VoiceState>;
  setMicrophoneIntent(enabled:boolean):Promise<VoiceState>;
  activatePlayback():Promise<VoiceState>;
  disconnect():Promise<void>;
}
export class VoiceSession {
  constructor(options:{client:Pick<RoomClient,'snapshot'|'requestMediaAuthorization'|'reportMediaState'|'reportSpeaking'>;onState?:(state:VoiceState)=>void;providerFactory?:(options:{authorize:()=>Promise<MediaAuthorization>})=>VoiceProvider;speakingOffDelayMs?:number;mediaReportDelayMs?:number});
  readonly state:VoiceState;
  sync(snapshot:RoomSnapshot|null,options?:{force?:boolean}):Promise<void>;
  retry():Promise<void>;
  setMicrophoneIntent(enabled:boolean):Promise<VoiceState>;
  activatePlayback():Promise<VoiceState>;
  suspend():Promise<void>;
  close():Promise<void>;
}
