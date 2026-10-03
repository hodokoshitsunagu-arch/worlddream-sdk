export interface RoomMember { id:string; name:string; avatar?:string|null; micRole:boolean; online:boolean; mediaState?:string; speaking?:boolean; [key:string]:unknown }
export interface RoomSnapshot { type:'room.snapshot'; room:{code:string;name:string;visibility:'private'|'public';members:RoomMember[];currentGame?:{gameSessionId:string}|null;[key:string]:unknown}; you:{memberId:string;control?:{canHost:boolean;[key:string]:unknown};[key:string]:unknown}; [key:string]:unknown }
export interface RoomEvent { type:string; [key:string]:unknown }
export interface MediaAuthorization { provider:'livekit';serverUrl:string;participantToken:string;canPublish:boolean;expiresAt:number }
export class RoomClient {
  constructor(options?:{onEvent?:(event:RoomEvent)=>void;onState?:(state:string)=>void;url?:string|(()=>string);WebSocket?:typeof WebSocket;storage?:Pick<Storage,'getItem'|'setItem'>;storagePrefix?:string;reauthenticateUrl?:(code:string)=>string});
  snapshot:RoomSnapshot|null;
  enter(intent:{type:string;[key:string]:unknown}):Promise<RoomEvent>;
  send(type:string,fields?:Record<string,unknown>):boolean;
  sendChat(text:string):boolean;
  setVisibility(visibility:'private'|'public'):boolean;
  setMicRole(memberId:string,enabled:boolean):boolean;
  requestSnapshot():boolean;
  requestMediaAuthorization():Promise<MediaAuthorization>;
  reportMediaState(state:string):boolean;
  reportSpeaking(speaking:boolean):boolean;
  issueBrowserHandoff():Promise<RoomEvent>;
  createPartyDestination():boolean;
  followPartyDestination(destinationId:string):boolean;
  createPlatformInvite(requestId?:string):boolean;
  acceptPlatformInvite(token:string):boolean;
  selectGame(gameId:string,config?:Record<string,unknown>):boolean;
  joinGame(gameSessionId?:string):boolean;
  leaveGame(gameSessionId?:string):boolean;
  startGame(gameSessionId?:string):boolean;
  sendGameAction(gameSessionId:string,action:unknown):boolean;
  startEndVote(gameSessionId?:string):boolean;
  castEndVote(approve:boolean,gameSessionId?:string):boolean;
  leave():void;
  close():void;
}
