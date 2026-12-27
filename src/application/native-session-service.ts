import {FleetError} from './errors.js';

type ListQuery={state?:string;limit?:string;cursor?:string};
type ResumeInput={id:string;requestId:unknown;text?:unknown;confirmUnknownOwner:boolean;guard:()=>void};
type ResumeReceipt={
  id:string;requestId:string;settled:boolean;roleId?:string;error?:string;
  state:'starting'|'ready'|'failed'|'submitted'|'delivery_unknown';
};

export interface NativeSessionDriver {
  list(query:ListQuery):Promise<unknown>;
  resume(input:ResumeInput):Promise<ResumeReceipt>;
  receipt(id:string,requestId:string):ResumeReceipt;
  detail?(id:string):Promise<unknown>;
  transcript?(id:string,limit?:string):Promise<unknown>;
}

/** Exact driver selection for saved sessions, which have no current role.
 * A driver owns its identifiers, pagination and native protocol. */
export class NativeSessionService {
  private readonly drivers:ReadonlyMap<string,NativeSessionDriver>;
  constructor(drivers:Record<string,NativeSessionDriver>){
    this.drivers=new Map(Object.entries(drivers));
  }
  private driver(key:string){
    const driver=this.drivers.get(key);
    if(!driver)throw new FleetError('capability_unavailable','This session type is unavailable.');
    return driver;
  }
  routes(){
    return Array.from(this.drivers,([key,d])=>({key,detail:!!d.detail,transcript:!!d.transcript}));
  }
  list(key:string,query:ListQuery){return this.driver(key).list(query)}
  detail(key:string,id:string){
    const driver=this.driver(key);
    if(!driver.detail)throw new FleetError('capability_unavailable','Session details are unavailable.');
    return driver.detail(id);
  }
  transcript(key:string,id:string,limit?:string){
    const driver=this.driver(key);
    if(!driver.transcript)throw new FleetError('capability_unavailable','Transcript is unavailable.');
    return driver.transcript(id,limit);
  }
  async resume(key:string,id:string,requestId:unknown,text:unknown,guard:()=>void,confirmUnknownOwner=false){
    guard();
    return this.driver(key).resume({id,requestId,text,guard,confirmUnknownOwner:confirmUnknownOwner===true});
  }
  receipt(key:string,id:string,requestId:string){return this.driver(key).receipt(id,requestId)}
}
