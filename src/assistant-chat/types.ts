export type Scope = string;
export interface ChatFile { id:string; name:string; size:number; mime:string; sha256:string; aspectRatio?:number; removed?:boolean }
export interface Command { side:'owner'|'assistant'; key:string; text:string; files?:ChatFile[]; promptId?:string; agentId?:string; displayName?:string }
export interface Receipt { message_id:string; seq:number; status_id?:string; revision?:number }
export interface Entry {
 id:string; seq:number; side:Command['side']; text:string; files:ChatFile[]; at:number;
 seen:boolean; statusId?:string; delivery?:string; promptId?:string;
}
export interface PageQuery { before?:number; after?:number; around?:string; firstUnread?:boolean; unread?:boolean; limit?:number }
export interface Page { scopeToken:string; firstUnreadId:string|null; count:number; revision:number; items:Entry[]; cursor:string; nextBefore?:number; nextAfter?:number; unread:number }
export interface Delta extends Page { reset?:boolean }
export type JobKind = 'push'|'owner';
export interface Job { id:string; payload:Record<string,unknown>; attempts:number; due:number }
