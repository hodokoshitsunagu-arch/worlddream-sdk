import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Session,PgPool,AccountStore } from '../auth/index.js';
import type { RoomSnapshot,MediaAuthorization } from '../../room/index.js';
import type { MediaService } from '../voice/index.js';
export const ROOM_PROTOCOL_VERSION:1;
export const ROOM_MEMBER_LIMIT:32;
export const ROOM_MIC_LIMIT:8;
export const ACTIVE_ROOM_LIMIT:25;
export const ACTIVE_ROOM_MEMBER_LIMIT:800;
export const ROOM_LIMITS:Readonly<{members:number;microphoneRoles:number}>;
export const SERVICE_LIMITS:Readonly<Record<string,number>>;
export interface RoomConnection {id:string;send(event:unknown):void;close():void;isActive?():boolean}
export interface RoomDirectory {
  create(input:{connection:RoomConnection;session:Session;name:string;visibility?:'private'|'public';takeover?:boolean}):Promise<{snapshot:RoomSnapshot;[key:string]:unknown}>;
  join(input:{connection:RoomConnection;session:Session|null;code:string;name?:string;resumeToken?:string;takeover?:boolean;requireAuth?:boolean}):Promise<{snapshot:RoomSnapshot;[key:string]:unknown}>;
  snapshot(connectionId:string):RoomSnapshot;
  setMicRole(connectionId:string,memberId:string,enabled:boolean):Promise<unknown>;
  setVisibility(connectionId:string,visibility:string):Promise<unknown>;
  authorizeMedia(connectionId:string):Promise<MediaAuthorization>;
  reportMediaState(connectionId:string,state:string):Promise<unknown>;
  reportSpeaking(connectionId:string,speaking:boolean):Promise<unknown>;
  leave(connectionId:string):Promise<unknown>;
  disconnect(connectionId:string):Promise<unknown>;
  revokeSession(sessionId:string):Promise<unknown>;
  issueHandoff(connectionId:string):Promise<unknown>;
  joinHandoff(input:{connection:RoomConnection;token:string;attemptId:string;takeover?:boolean}):Promise<unknown>;
  resumeHandoff(input:{connection:RoomConnection;token:string;attemptId:string}):Promise<unknown>;
  close():Promise<void>;
  [hostExtension:string]:any;
}
export function migrateRoomStore(pool:PgPool):Promise<void>;
export function openRoomStore(options:{connectionString?:string;pool?:PgPool;migrate?:boolean;queryTimeoutMs?:number;poolSize?:number}):Promise<Record<string,any>>;
export function openRoomDirectory(options:{store:Record<string,any>;accountStore:AccountStore;mediaService?:MediaService;controlConnections?:unknown;allowPublicRooms?:boolean;projectLobby?:(rooms:Iterable<unknown>)=>unknown[];[option:string]:unknown}):Promise<RoomDirectory>;
export function createRoomTransport(options:{directory:RoomDirectory;sessionForRequest:(req:IncomingMessage)=>Promise<Session|null>;requireAuthentication?:boolean;[hostExtension:string]:unknown}):{handleUpgrade(req:IncomingMessage,socket:Duplex):boolean;close():void};
export function createRoomHandoffService(options?:Record<string,unknown>):Record<string,any>;
export function createRoomServer(options:{pool:PgPool;accountStore:AccountStore;readSession:(req:IncomingMessage)=>Promise<Session|null>;origin:string;path?:string;mediaService?:MediaService;controlConnections?:unknown;directoryOptions?:Record<string,unknown>;transportOptions?:Record<string,unknown>;allowLocalHttp?:boolean}):Promise<{directory:RoomDirectory;handleUpgrade(req:IncomingMessage,socket:Duplex):boolean;close():Promise<void>}>;
