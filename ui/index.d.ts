export { mountLoginPicker } from '../auth/index.js';
export interface Member { id:string; name:string; avatar?:string|null; online?:boolean; micRole?:boolean; mediaState?:string; speaking?:boolean }
export interface RoomView { room?:{members:Member[]}; you?:{control?:{canManageMic?:boolean}} }
export interface PresentationOptions { container:HTMLElement; language?:string; layout?:{capacity?:number;preset?:'fit'|'roomy'|'compact'}; resolveAvatar?:(url:string,member:Member)=>string }
export class RoomSpeakerStrip { constructor(options:PresentationOptions); render(snapshot:RoomView):number; update(snapshot:RoomView):number; destroy():void }
export class RoomListenerRail { constructor(options:PresentationOptions & {label?:string;previousLabel?:string;moreLabel?:string}); render(snapshot:RoomView):number; destroy():void }
export class RoomChrome { constructor(options:PresentationOptions & {mode?:string;copy?:Record<string,unknown>;theme?:Record<string,string>;onVoiceAction?:(action:string)=>unknown;onChat?:(text:string)=>unknown;onMicRole?:(memberId:string,enabled:boolean)=>unknown;onError?:(error:Error)=>void}); update(snapshot:RoomView,voiceState?:Record<string,unknown>|null):void; appendMessage(message:{name?:string;text?:string}):void; destroy():void }
export function roomSpeakerVisualState(member:Member):string;
export function roomChromeLanguage(search?:string,fallback?:string):string;
export function roomChromeCopy(language?:string):Record<string,unknown>;
export function roomListeners(snapshot:RoomView):Member[];
export function roomVoicePresentation(state:unknown,mode?:string,language?:string):{label:string;detail:string;action:string;actionLabel:string};
